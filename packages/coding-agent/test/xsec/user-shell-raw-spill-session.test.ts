import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as bashExecutor from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const bashResult = {
	output: "old-output",
	exitCode: 0,
	cancelled: false,
	truncated: false,
	totalLines: 1,
	totalBytes: 10,
	outputLines: 1,
	outputBytes: 10,
};

describe("user shell PTY raw spill and the session it started in", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = await TempDir.create("@pi-user-shell-raw-spill-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session?.dispose();
		authStorage.close();
		await tempDir.remove();
		resetSettingsForTest();
	});

	function createSession(
		sessionManager: SessionManager = SessionManager.inMemory(tempDir.path()),
		extensionRunner?: ExtensionRunner,
		responseContent: () => string[] = () => ["Done"],
		settings: Settings = Settings.isolated({ "compaction.enabled": false }),
	): AgentSession {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 model to exist");
		const mock = createMockModel({ handler: () => ({ content: responseContent() }) });
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [] },
			streamFn: mock.stream,
		});
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
		session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
			extensionRunner,
		});
		return session;
	}

	async function seedPersistedSession(): Promise<string> {
		await session.prompt("seed prompt");
		await session.waitForIdle();
		const sessionFile = session.sessionFile;
		if (!sessionFile) throw new Error("Expected persisted session file");
		return sessionFile;
	}

	it("spills a user shell PTY run into the session it started in when a transition ends its hook first", async () => {
		const sessionDir = path.join(tempDir.path(), "sessions");
		const hookGate = Promise.withResolvers<undefined>();
		const emitUserBash = vi.fn(() => hookGate.promise);
		const extensionRunner = {
			hasHandlers: vi.fn((eventType: string) => eventType === "user_bash"),
			emitUserBash,
			getRegisteredTool: vi.fn(() => undefined),
			emit: vi.fn().mockResolvedValue(undefined),
			emitBeforeAgentStart: vi.fn().mockResolvedValue(undefined),
		} as unknown as ExtensionRunner;
		createSession(SessionManager.create(tempDir.path(), sessionDir), extensionRunner);
		const oldSessionFile = await seedPersistedSession();
		const oldRawDir = path.join(oldSessionFile.slice(0, -6), "raw");
		const spillPaths: Array<string | undefined> = [];
		vi.spyOn(bashExecutor, "executeBash").mockImplementation(async (_command, options) => {
			spillPaths.push(options?.rawSpill?.path);
			return bashResult;
		});

		const bashPromise = session.executeBash("pty-command", undefined, {
			useUserShell: true,
			pty: { cols: 80, rows: 24, onChunk: () => {} },
		});
		expect(emitUserBash).toHaveBeenCalledTimes(1);
		await session.newSession();
		hookGate.resolve(undefined);
		await bashPromise;

		expect(spillPaths).toHaveLength(1);
		expect(spillPaths[0]).toBeDefined();
		expect(spillPaths[0]?.startsWith(oldRawDir + path.sep)).toBe(true);
	});

	it("gives a user shell PTY run's spill budget back when the run ends, so a later run can still spill", async () => {
		const sessionDir = path.join(tempDir.path(), "sessions");
		const extensionRunner = {
			hasHandlers: vi.fn((eventType: string) => eventType === "user_bash"),
			emitUserBash: vi.fn().mockResolvedValue(undefined),
			getRegisteredTool: vi.fn(() => undefined),
			emit: vi.fn().mockResolvedValue(undefined),
			emitBeforeAgentStart: vi.fn().mockResolvedValue(undefined),
		} as unknown as ExtensionRunner;
		createSession(
			SessionManager.create(tempDir.path(), sessionDir),
			extensionRunner,
			undefined,
			Settings.isolated({
				"compaction.enabled": false,
				"rawSpill.fileMaxBytes": 1000,
				"rawSpill.sessionMaxBytes": 1000,
			}),
		);
		await seedPersistedSession();
		const spillPaths: Array<string | undefined> = [];
		vi.spyOn(bashExecutor, "executeBash").mockImplementation(async (_command, options) => {
			spillPaths.push(options?.rawSpill?.path);
			return bashResult;
		});
		const pty = { cols: 80, rows: 24, onChunk: () => {} };

		await session.executeBash("pty-first", undefined, { useUserShell: true, pty });
		await session.executeBash("pty-second", undefined, { useUserShell: true, pty });

		expect(spillPaths).toHaveLength(2);
		expect(spillPaths[0]).toBeDefined();
		expect(spillPaths[1]).toBeDefined();
	});
});
