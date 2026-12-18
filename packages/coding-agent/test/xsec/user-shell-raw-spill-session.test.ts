import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgShellPath } from "@oh-my-pi/pi-coding-agent/exec/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { __resetShellConfigCacheForTests } from "@oh-my-pi/pi-utils/procmgr";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { makeAssistantMessage } from "../session-manager/helpers";

const zshPath = process.platform === "win32" ? "/usr/bin/zsh" : Bun.which("zsh");
const SHELL_ENV_KEYS = [
	"HOME",
	"ZDOTDIR",
	"SHELL_SESSIONS_DISABLE",
	"PI_SHELL_PREFIX",
	"CLAUDE_CODE_SHELL_PREFIX",
] as const;

async function listRawSpillFiles(rawDir: string): Promise<string[]> {
	try {
		const names = await fs.promises.readdir(rawDir);
		return names.filter(name => name.endsWith(".bin")).sort();
	} catch {
		return [];
	}
}

describe("user shell PTY raw spill and the session it started in", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;
	let savedEnv: Record<string, string | undefined>;

	beforeEach(async () => {
		if (!zshPath && process.platform !== "win32" && Bun.env.PI_NO_PTY !== "1") {
			throw new Error("the user-shell PTY tests need zsh on PATH; CI installs it on the test jobs");
		}
		tempDir = await TempDir.create("@pi-user-shell-raw-spill-");
		savedEnv = {};
		for (const key of SHELL_ENV_KEYS) savedEnv[key] = process.env[key];
		process.env.HOME = tempDir.path();
		process.env.ZDOTDIR = tempDir.path();
		process.env.SHELL_SESSIONS_DISABLE = "1";
		delete process.env.PI_SHELL_PREFIX;
		delete process.env.CLAUDE_CODE_SHELL_PREFIX;
		__resetShellConfigCacheForTests();
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		await Bun.write(path.join(tempDir.path(), ".zshrc"), "");
		cfgShellPath.set(Settings.instance, zshPath ?? "/bin/sh");
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		session = undefined;
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		authStorage.close();
		for (const key of SHELL_ENV_KEYS) {
			if (savedEnv[key] === undefined) delete process.env[key];
			else process.env[key] = savedEnv[key];
		}
		__resetShellConfigCacheForTests();
		resetSettingsForTest();
		await tempDir.remove();
	});

	function createSession(options: {
		sessionManager: SessionManager;
		modelRegistry: ModelRegistry;
		extensionRunner?: ExtensionRunner;
		settings?: Settings;
	}): AgentSession {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
		const settings = options.settings ?? Settings.isolated({ "compaction.enabled": false });
		cfgShellPath.set(settings, zshPath ?? "/bin/sh");
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [] },
		});
		session = new AgentSession({
			agent,
			sessionManager: options.sessionManager,
			settings,
			modelRegistry: options.modelRegistry,
			extensionRunner: options.extensionRunner,
		});
		return session;
	}

	async function seedPersistedSession(sessionManager: SessionManager): Promise<string> {
		sessionManager.appendMessage({ role: "user", content: "seed prompt", timestamp: 1 });
		sessionManager.appendMessage(makeAssistantMessage());
		await sessionManager.flush();
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected persisted session file");
		return sessionFile;
	}

	it("spills a user shell PTY run into the session it started in when a transition ends its hook first", async () => {
		if (process.platform === "win32" || Bun.env.PI_NO_PTY === "1") return;
		const sessionDir = path.join(tempDir.path(), "sessions");
		const sessionManager = SessionManager.create(tempDir.path(), sessionDir);
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		const hookEntered = Promise.withResolvers<void>();
		const hookGate = Promise.withResolvers<void>();
		let userBashCalls = 0;

		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			pi => {
				pi.on("user_bash", async () => {
					userBashCalls++;
					hookEntered.resolve();
					await hookGate.promise;
					return undefined;
				});
			},
			tempDir.path(),
			new EventBus(),
			runtime,
			"user-bash-transition-gate",
		);
		const extensionRunner = new ExtensionRunner([extension], runtime, tempDir.path(), sessionManager, modelRegistry);
		const active = createSession({ sessionManager, modelRegistry, extensionRunner });
		const oldSessionFile = await seedPersistedSession(sessionManager);
		const oldRawDir = path.join(oldSessionFile.slice(0, -".jsonl".length), "raw");

		const bashPromise = active.executeBash("printf 'pty-old-session\\n'", undefined, {
			useUserShell: true,
			pty: { cols: 80, rows: 24, onChunk: () => {} },
		});
		await hookEntered.promise;
		expect(userBashCalls).toBe(1);
		await active.newSession();
		hookGate.resolve();
		const result = await bashPromise;

		expect(result.exitCode).toBe(0);
		const oldFiles = await listRawSpillFiles(oldRawDir);
		expect(oldFiles).toHaveLength(1);
		const oldBytes = await fs.promises.readFile(path.join(oldRawDir, oldFiles[0]!), "utf8");
		expect(oldBytes).toContain("pty-old-session");

		const newSessionFile = active.sessionFile;
		if (newSessionFile && newSessionFile !== oldSessionFile) {
			const newRawDir = path.join(newSessionFile.slice(0, -".jsonl".length), "raw");
			expect(await listRawSpillFiles(newRawDir)).toEqual([]);
		}
	}, 30_000);

	it("gives a user shell PTY run's spill budget back when the run ends, so a later run can still spill", async () => {
		if (process.platform === "win32" || Bun.env.PI_NO_PTY === "1") return;
		const sessionDir = path.join(tempDir.path(), "sessions");
		const sessionManager = SessionManager.create(tempDir.path(), sessionDir);
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		const active = createSession({
			sessionManager,
			modelRegistry,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"rawSpill.fileMaxBytes": 1000,
				"rawSpill.sessionMaxBytes": 1000,
			}),
		});
		const sessionFile = await seedPersistedSession(sessionManager);
		const rawDir = path.join(sessionFile.slice(0, -".jsonl".length), "raw");
		const pty = { cols: 80, rows: 24, onChunk: () => {} };

		const first = await active.executeBash("printf 'pty-first\\n'", undefined, { useUserShell: true, pty });
		const second = await active.executeBash("printf 'pty-second\\n'", undefined, { useUserShell: true, pty });

		expect(first.exitCode).toBe(0);
		expect(second.exitCode).toBe(0);
		const files = await listRawSpillFiles(rawDir);
		expect(files).toHaveLength(2);
		const contents = await Promise.all(files.map(name => fs.promises.readFile(path.join(rawDir, name), "utf8")));
		expect(contents.some(text => text.includes("pty-first"))).toBe(true);
		expect(contents.some(text => text.includes("pty-second"))).toBe(true);
	}, 30_000);
});
