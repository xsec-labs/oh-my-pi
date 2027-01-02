/**
 * `_xsec/job/*`: an ACP host lists, reads and stops a session's background commands. Driven through the
 * ACP agent with real sessions, the real bash tool and job manager, and a mock model.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import type { Context } from "@oh-my-pi/pi-ai";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAcpSessionFactory } from "@oh-my-pi/pi-coding-agent/main";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { asyncJobTree, inspectAsyncJob } from "@oh-my-pi/pi-coding-agent/session/async-job-views";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { createJobsHub, type JobInfo, type JobOutput } from "@oh-my-pi/pi-coding-agent/xsec/jobs";
import type { AgentSideConnection } from "@oh-my-pi/pi-utils/acp";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const MOCK_SOURCE = "test/xsec-acp-jobs";
const ENV_KEYS = ["HOME", "PI_ACP_JOBS"] as const;

let savedEnv: Record<string, string | undefined>;
let root: string;
let cwd: string;
const cleanups: Array<() => Promise<void> | void> = [];

function setEnv(key: string, value: string | undefined): void {
	if (value === undefined) {
		delete process.env[key];
		delete Bun.env[key];
		return;
	}
	process.env[key] = value;
	Bun.env[key] = value;
}

beforeEach(async () => {
	savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-acp-jobs-"));
	const home = path.join(root, "home");
	cwd = path.join(home, "work");
	await fs.mkdir(cwd, { recursive: true });
	setEnv("HOME", home);
	setEnv("PI_ACP_JOBS", "1");
	vi.spyOn(os, "homedir").mockReturnValue(home);
	setAgentDir(path.join(home, ".omp", "agent"));
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	registerMockApi(MOCK_SOURCE);
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	await AgentLifecycleManager.global().dispose();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	await AsyncJobManager.instance()?.dispose({ timeoutMs: 1_000 });
	AsyncJobManager.setInstance(undefined);
	unregisterCustomApis(MOCK_SOURCE);
	vi.restoreAllMocks();
	for (const key of ENV_KEYS) setEnv(key, savedEnv[key]);
	__resetDirsFromEnvForTests();
	AgentStorage.close();
	closeModelCache();
	closeSessionIndex();
	await removeWithRetries(root);
});

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map(part => (part && typeof part === "object" && "text" in part ? String(part.text) : "")).join("");
}

interface ToolCall {
	name: string;
	arguments: Record<string, unknown>;
}

/**
 * A host over one ACP agent. The model answers a prompt with the tool calls `script` names for it, and
 * anything else (a tool result, a later prompt) with text. A prompt in `held` is answered once its promise resolves.
 */
async function createHost(script: Record<string, ToolCall>, held: Record<string, Promise<void>> = {}) {
	const requests: string[] = [];
	const waiters = new Set<() => void>();
	const recheck = () => {
		for (const check of waiters) check();
	};
	const mock = createMockModel({
		handler: async (context: Context) => {
			requests.push(context.messages.map(message => textOf(message.content)).join("\n"));
			queueMicrotask(recheck);
			const last = context.messages.at(-1);
			// The first prompt of a session carries a date reminder before its text.
			const asked = last?.role === "user" ? textOf(last.content) : undefined;
			const call = Object.entries(script).find(([prompt]) => asked?.endsWith(prompt))?.[1];
			await Object.entries(held).find(([prompt]) => asked?.endsWith(prompt))?.[1];
			return call ? { content: [{ type: "toolCall" as const, ...call }] } : { content: ["noted"] };
		},
	});
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	const catalog = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalog(kind)]);
	const factory = createAcpSessionFactory({
		baseOptions: {
			model: mock,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableLsp: false,
			skipPythonPreflight: true,
			toolNames: ["bash", "wait", "eval"],
		},
		settings: Settings.isolated({
			"async.enabled": true,
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"todo.reminders": false,
			"advisor.enabled": false,
			"tools.approvalMode": "yolo",
			modelRoles: { default: "mock/mock-model" },
		}),
		authStorage,
		modelRegistry,
		parsedArgs: { invalidFlagValues: [] },
		rawArgs: [],
		createSession: createAgentSession,
	});
	const changes: Array<{ sessionId: string; jobs: JobInfo[] }> = [];
	const connection = {
		sessionUpdate: async () => {},
		extNotification: async (method: string, params: Record<string, unknown>) => {
			if (method === "_xsec/job/changed") changes.push(params as unknown as (typeof changes)[number]);
			recheck();
		},
		signal: new AbortController().signal,
		closed: Promise.withResolvers<void>().promise,
	} as unknown as AgentSideConnection;
	const agent = new AcpAgent(connection, factory);
	cleanups.push(async () => {
		await agent.dispose();
		authStorage.close();
	});
	const until = (ready: () => boolean) => {
		const done = Promise.withResolvers<void>();
		const check = () => {
			if (!ready()) return;
			waiters.delete(check);
			done.resolve();
		};
		waiters.add(check);
		check();
		return done.promise;
	};
	const call = async <T>(method: string, params: Record<string, unknown>): Promise<T> =>
		(await agent.extMethod(method, params)) as T;
	const open = async () => {
		const { sessionId } = await agent.newSession({ cwd, mcpServers: [] });
		return {
			sessionId,
			prompt: (text: string) => agent.prompt({ sessionId, prompt: [{ type: "text", text }] }),
			list: async () => (await call<{ jobs: JobInfo[] }>("_xsec/job/list", { sessionId })).jobs,
			output: (jobId: string) => call<JobOutput>("_xsec/job/output", { sessionId, jobId }),
			stop: async (jobId: string) =>
				(await call<{ stopped: boolean }>("_xsec/job/stop", { sessionId, jobId })).stopped,
			/** The latest list this session was notified of. */
			notified: () => changes.findLast(change => change.sessionId === sessionId)?.jobs ?? [],
		};
	};
	return { open, call, until, requests, changes };
}

const bash = (command: string): ToolCall => ({ name: "bash", arguments: { command, async: true } });

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

describe("_xsec/job", () => {
	it.skipIf(process.platform === "win32")(
		"lists a background command with its output and kills it and its children on stop",
		async () => {
			const pidFile = path.join(root, "pids");
			const host = await createHost({
				start: bash(`echo begun; sleep 300 & echo $! > ${pidFile}; sleep 300 & echo $! >> ${pidFile}; wait`),
			});
			const session = await host.open();
			await session.prompt("start");
			await host.until(() => session.notified().length === 1);
			const [job] = await session.list();
			expect(job).toMatchObject({ type: "bash", status: "running" });
			expect(job?.command).toContain("sleep 300");
			const id = job?.id ?? "";
			let pids: number[] = [];
			while (pids.length < 2 || !(await session.output(id)).output.includes("begun")) {
				await Bun.sleep(10);
				pids = (await Bun.file(pidFile).exists()) ? (await Bun.file(pidFile).text()).split("\n").map(Number) : [];
				pids = pids.filter(pid => pid > 0);
			}
			const calls = host.requests.length;

			expect(await session.stop(id)).toBe(true);
			expect(session.notified()[0]?.status).toBe("cancelled");
			expect(await session.stop(id)).toBe(false);
			await host.until(() => session.notified()[0]?.endedAt !== undefined);
			while (pids.some(alive)) await Bun.sleep(10);
			// Idle, the session was not woken; its next prompt tells the model what the user did.
			expect(host.requests).toHaveLength(calls);
			await session.prompt("next");
			expect(host.requests.at(-1)).toContain(`用户在界面上停止了后台命令 ${id}：`);
		},
		30_000,
	);

	it("keeps finished commands listed, and one session from seeing or stopping another's", async () => {
		const host = await createHost({ ok: bash("echo fine"), fail: bash("echo broken; exit 3") });
		const first = await host.open();
		const second = await host.open();
		await first.prompt("ok");
		await first.prompt("fail");
		await host.until(() => first.notified().filter(job => job.endedAt !== undefined).length === 2);
		const jobs = await first.list();
		expect(jobs.map(job => [job.status, job.exitCode])).toEqual([
			["completed", 0],
			["failed", 3],
		]);
		const failed = jobs[1]?.id ?? "";
		expect((await first.output(failed)).output).toContain("broken");
		expect(await first.stop(failed)).toBe(false);
		expect(await first.stop("bg_99")).toBe(false);
		await expect(first.output("bg_99")).rejects.toMatchObject({ code: -32602 });

		expect(await second.list()).toEqual([]);
		expect(await second.stop(jobs[0]?.id ?? "")).toBe(false);
		await expect(second.output(failed)).rejects.toMatchObject({ code: -32602 });
		expect(host.changes.every(change => change.sessionId === first.sessionId)).toBe(true);
	}, 30_000);

	it("ends the model's wait when the user stops the command it waits for", async () => {
		const host = await createHost({
			start: bash("sleep 300"),
			hold: { name: "wait", arguments: {} },
		});
		const session = await host.open();
		await session.prompt("start");
		await host.until(() => session.notified().length === 1);
		const id = session.notified()[0]?.id ?? "";
		const watched = Promise.withResolvers<void>();
		const watchJobs = AsyncJobManager.prototype.watchJobs;
		// `wait` watches the jobs it blocks on.
		vi.spyOn(AsyncJobManager.prototype, "watchJobs").mockImplementation(function (this: AsyncJobManager, ids) {
			watched.resolve();
			return watchJobs.call(this, ids);
		});
		const turn = session.prompt("hold");
		await watched.promise;
		expect(await session.stop(id)).toBe(true);
		expect((await turn).stopReason).toBe("end_turn");
		expect(host.requests.at(-1)).toContain("cancelled");
		expect(host.requests.at(-1)).toContain(`用户在界面上停止了后台命令 ${id}：`);
	}, 30_000);

	it("adds no reply when the user stops a command while the model writes its last words", async () => {
		const reply = Promise.withResolvers<void>();
		const host = await createHost({ start: bash("sleep 300") }, { talk: reply.promise });
		const session = await host.open();
		await session.prompt("start");
		await host.until(() => session.notified().length === 1);
		const id = session.notified()[0]?.id ?? "";
		const calls = host.requests.length;
		const turn = session.prompt("talk");
		await host.until(() => host.requests.length > calls);
		expect(await session.stop(id)).toBe(true);
		reply.resolve();
		expect((await turn).stopReason).toBe("end_turn");
		expect(host.requests).toHaveLength(calls + 1);
		await session.prompt("next");
		expect(host.requests).toHaveLength(calls + 2);
		expect(host.requests.at(-1)?.split(`用户在界面上停止了后台命令 ${id}：`)).toHaveLength(2);
	}, 30_000);

	it("notifies changes of the whole agent tree together, until the session is disposed", async () => {
		vi.useFakeTimers();
		const manager = new AsyncJobManager({});
		cleanups.push(async () => {
			vi.useRealTimers();
			await manager.dispose({ timeoutMs: 1_000 });
		});
		AgentRegistry.global().register({
			id: "Scout",
			displayName: "Scout",
			kind: "sub",
			parentId: "root",
			session: null,
		});
		const session = {
			asyncJobManager: manager,
			getAgentId: () => "root",
			getAsyncJobTree: (options: { recentLimit: number }) => asyncJobTree(manager, "root", options),
			inspectAsyncJob: (id: string) => inspectAsyncJob(manager, "root", id),
		} as unknown as AgentSession;
		const sent: JobInfo[][] = [];
		const hub = createJobsHub("s1", session, {
			extNotification: async (_method, params) => {
				sent.push(params.jobs as JobInfo[]);
			},
		});
		const running = Promise.withResolvers<string>();
		const run = () => running.promise;

		manager.register("bash", "make", run, { ownerId: "root" });
		manager.register("eval", "crawl", run, { ownerId: "Scout" });
		manager.register("task", "a subagent", run, { ownerId: "root" });
		const held = manager.register("bash", "serve", run, { ownerId: "root", foreground: true });
		manager.register("bash", "another session's", run, { ownerId: "elsewhere" });
		vi.advanceTimersByTime(249);
		expect(sent).toHaveLength(0);
		vi.advanceTimersByTime(1);
		expect(sent).toHaveLength(1);
		expect(sent[0]?.map(job => [job.command, job.ownerAgentId])).toEqual([
			["make", undefined],
			["crawl", "Scout"],
		]);

		// A call that moves to the background joins the list.
		manager.backgroundJob(held);
		vi.advanceTimersByTime(250);
		expect(sent.at(-1)?.map(job => job.command)).toContain("serve");

		hub?.dispose();
		manager.register("bash", "late", run, { ownerId: "root" });
		vi.advanceTimersByTime(1_000);
		expect(sent).toHaveLength(2);
		running.resolve("");
	});

	it("does not offer the methods to a host that did not ask for them", async () => {
		setEnv("PI_ACP_JOBS", undefined);
		const host = await createHost({});
		const session = await host.open();
		await expect(session.list()).rejects.toMatchObject({ code: -32601 });
	}, 30_000);
});
