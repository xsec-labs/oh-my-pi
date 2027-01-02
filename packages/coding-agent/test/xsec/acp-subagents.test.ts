/**
 * `_xsec/subagent/*`: an ACP host follows, continues and stops the subagents of a session. Driven
 * through the ACP agent with real sessions, the real task tool and executor, and a mock model.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import type { AssistantMessage, Context, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core/types";
import { createMockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { createAcpSessionFactory } from "@oh-my-pi/pi-coding-agent/main";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import { createSubagentHub, registerSubagentWiring, type SubagentInfo } from "@oh-my-pi/pi-coding-agent/xsec/subagents";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import type { AgentSideConnection, SessionUpdate } from "@oh-my-pi/pi-utils/acp";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const MOCK_SOURCE = "test/xsec-acp-subagents";
const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE", "PI_ACP_SUBAGENTS"] as const;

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
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-acp-subagents-"));
	const home = path.join(root, "home");
	cwd = path.join(home, "work");
	await fs.mkdir(cwd, { recursive: true });
	setEnv("HOME", home);
	setEnv("PI_ACP_SUBAGENTS", "1");
	vi.spyOn(os, "homedir").mockReturnValue(home);
	setAgentDir(path.join(home, ".omp", "agent"));
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
	registerMockApi(MOCK_SOURCE);
	vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
		agents: [{ name: "task", description: "Task worker", systemPrompt: "Worker", source: "bundled" }],
		projectAgentsDir: null,
	});
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	await AgentLifecycleManager.global().dispose();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
	await AsyncJobManager.instance()?.dispose({ timeoutMs: 1_000 });
	AsyncJobManager.setInstance(undefined);
	unregisterCustomApis(MOCK_SOURCE);
	vi.restoreAllMocks();
	for (const key of ENV_KEYS) setEnv(key, savedEnv[key]);
	__resetDirsFromEnvForTests();
	// Windows cannot delete open files.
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

/** Holds a child's model call until released or aborted. */
async function held(gate: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
	const aborted = Promise.withResolvers<void>();
	signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
	if (signal?.aborted) aborted.resolve();
	await Promise.race([gate, aborted.promise]);
}

interface WatchUpdate {
	agentId: string;
	watchId: string;
	seq: number;
	update: SessionUpdate | { historyDone: true };
	origin?: string;
}

interface Host {
	agent: AcpAgent;
	/** Latest state of each agent, from `changed` notifications. */
	agents: Map<string, SubagentInfo>;
	/** Every status each agent was reported in, in order. */
	statuses: Map<string, string[]>;
	updates: WatchUpdate[];
	/** Resolves once `ready` holds, checked after every notification and model call. */
	until(ready: () => boolean): Promise<void>;
	call<T>(method: string, params: Record<string, unknown>): Promise<T>;
}

interface Script {
	/** One call of a subagent's model; `task` is the assignment word it was spawned with. */
	child(task: string, context: Context, signal: AbortSignal | undefined): Promise<MockResponse>;
	/** Assignment words; the parent spawns one subagent per word in its first turn. */
	spawn: string[];
	maxConcurrency?: number;
}

const SPAWN_PROMPT = "delegate the work";

async function createHost(script: Script): Promise<Host & { parentRequests: string[]; childCalls: string[] }> {
	const parentRequests: string[] = [];
	const childCalls: string[] = [];
	const waiters = new Set<() => void>();
	const recheck = () => {
		for (const check of waiters) check();
	};
	const mock = createMockModel({
		handler: async (context: Context, options?: SimpleStreamOptions) => {
			const names = (context.tools ?? []).map(tool => tool.name);
			const transcript = context.messages.map(message => textOf(message.content)).join("\n");
			if (transcript.includes("Complete assignment thoroughly")) {
				const task = script.spawn.find(word => transcript.includes(word)) ?? "unknown";
				childCalls.push(task);
				recheck();
				return await script.child(task, context, options?.signal);
			}
			if (!names.includes("task")) return { content: ["label"] };
			parentRequests.push(JSON.stringify(context.messages));
			const last = context.messages.at(-1);
			if (last?.role === "user" && textOf(last.content).includes(SPAWN_PROMPT)) {
				return {
					content: script.spawn.map(word => ({
						type: "toolCall" as const,
						name: "task",
						arguments: { name: word, task: word },
					})),
				};
			}
			return { content: ["noted"] };
		},
	});
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	const catalog = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalog(kind)]);
	// A loaded session looks its model up by id.
	const find = modelRegistry.find.bind(modelRegistry);
	vi.spyOn(modelRegistry, "find").mockImplementation((provider, id) =>
		provider === mock.provider && id === mock.id ? mock : find(provider, id),
	);
	const settings = Settings.isolated({
		"async.enabled": true,
		"task.batch": false,
		"task.maxConcurrency": script.maxConcurrency ?? 8,
		"task.workerThreads": 0,
		"task.agentIdleTtlMs": 0,
		"compaction.enabled": false,
		"compaction.keepRecentTokens": 1,
		"retry.enabled": false,
		"todo.enabled": false,
		"todo.reminders": false,
		"advisor.enabled": false,
		modelRoles: { default: "mock/mock-model" },
	});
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
			toolNames: ["task", "wait"],
		},
		settings,
		authStorage,
		modelRegistry,
		parsedArgs: { invalidFlagValues: [] },
		rawArgs: [],
		createSession: createAgentSession,
	});

	const agents = new Map<string, SubagentInfo>();
	const statuses = new Map<string, string[]>();
	const updates: WatchUpdate[] = [];
	const connection = {
		sessionUpdate: async () => {},
		extNotification: async (method: string, params: Record<string, unknown>) => {
			if (method === "_xsec/subagent/changed") {
				for (const info of params.agents as SubagentInfo[]) {
					agents.set(info.id, info);
					const seen = statuses.get(info.id) ?? [];
					if (seen.at(-1) !== info.status) statuses.set(info.id, [...seen, info.status]);
				}
			} else if (method === "_xsec/subagent/update") {
				updates.push(params as unknown as WatchUpdate);
			}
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

	return {
		agent,
		agents,
		statuses,
		updates,
		parentRequests,
		childCalls,
		until(ready) {
			const done = Promise.withResolvers<void>();
			const check = () => {
				if (!ready()) return;
				waiters.delete(check);
				done.resolve();
			};
			waiters.add(check);
			check();
			return done.promise;
		},
		async call<T>(method: string, params: Record<string, unknown>): Promise<T> {
			return (await agent.extMethod(method, params)) as T;
		},
	};
}

/** Opens a session and runs the parent turn that spawns `script.spawn`. */
async function spawnSubagents(script: Script) {
	const host = await createHost(script);
	const { sessionId } = await host.agent.newSession({ cwd, mcpServers: [] });
	await host.agent.prompt({ sessionId, prompt: [{ type: "text", text: SPAWN_PROMPT }] });
	const list = () => host.call<{ agents: SubagentInfo[] }>("_xsec/subagent/list", { sessionId });
	const stop = (agentId: string) => host.call<{ stopped: boolean }>("_xsec/subagent/stop", { sessionId, agentId });
	const message = (agentId: string, messageId: string, text: string) =>
		host.call<{ accepted: boolean }>("_xsec/subagent/message", { sessionId, agentId, messageId, text });
	const watch = (agentId: string) => host.call<{ watchId: string }>("_xsec/subagent/watch", { sessionId, agentId });
	return { ...host, sessionId, list, stop, message, watch };
}

/** Who wrote each user message a watch received, in order. */
function origins(updates: WatchUpdate[], watchId: string): Array<string | undefined> {
	return updates
		.filter(entry => entry.watchId === watchId && "sessionUpdate" in entry.update)
		.filter(entry => "sessionUpdate" in entry.update && entry.update.sessionUpdate === "user_message_chunk")
		.map(entry => entry.origin);
}

/** The transcript a watch received, one line per message chunk or tool call. */
function transcript(updates: WatchUpdate[], watchId: string): string[] {
	return updates
		.filter(entry => entry.watchId === watchId)
		.map(entry => {
			const update = entry.update;
			if ("historyDone" in update) return "historyDone";
			if (update.sessionUpdate === "user_message_chunk" || update.sessionUpdate === "agent_message_chunk") {
				return `${update.sessionUpdate}: ${update.content.type === "text" ? update.content.text : ""}`;
			}
			if (update.sessionUpdate === "tool_call") return `tool_call ${update.toolCallId}`;
			if (update.sessionUpdate === "tool_call_update") return `tool_call_update ${update.toolCallId}`;
			return update.sessionUpdate;
		});
}

describe("_xsec/subagent", () => {
	it("keeps reporting an agent after the parent turn ends, with its final result", async () => {
		const gate = Promise.withResolvers<void>();
		cleanups.push(() => gate.resolve());
		const host = await spawnSubagents({
			spawn: ["ALPHA"],
			child: async (_task, context, signal) => {
				await held(gate.promise, signal);
				return { content: ["ALPHA findings"] };
			},
		});

		// The parent turn is over; the agent reaches its model afterwards.
		await host.until(() => host.childCalls.length === 1);
		const { agents } = await host.list();
		expect(agents).toHaveLength(1);
		expect(agents[0]).toMatchObject({ id: "ALPHA", agentType: "task", status: "running" });
		expect(agents[0]?.assignment).toContain("ALPHA");
		expect(agents[0]?.parentToolCallId).toBeString();

		gate.resolve();
		await host.until(() => host.agents.get("ALPHA")?.status === "done");
		expect(host.agents.get("ALPHA")?.result).toContain("ALPHA findings");
		expect(host.agents.get("ALPHA")?.endedAt).toBeNumber();
	}, 30_000);

	it("stops a running agent, tells the parent, and continues it without waking the parent", async () => {
		const gate = Promise.withResolvers<void>();
		const followUp = Promise.withResolvers<void>();
		cleanups.push(() => {
			gate.resolve();
			followUp.resolve();
		});
		const host = await spawnSubagents({
			spawn: ["ALPHA"],
			child: async (_task, context, signal) => {
				const last = context.messages.at(-1);
				if (last?.role === "user" && textOf(last.content) === "carry on") {
					await held(followUp.promise, signal);
					return { content: ["carried on"] };
				}
				await held(gate.promise, signal);
				return { content: ["never finished"] };
			},
		});
		await host.until(() => host.childCalls.length === 1 && host.agents.get("ALPHA")?.status === "running");

		// Pressed twice before the run has wound down.
		expect(await Promise.all([host.stop("ALPHA"), host.stop("ALPHA")])).toEqual([
			{ stopped: true },
			{ stopped: true },
		]);
		await host.until(() => host.agents.get("ALPHA")?.status === "stopped");
		expect(host.agents.get("ALPHA")?.error).toBe("Stopped by the user");
		// The parent's wait ends with the reason.
		await AsyncJobManager.instance()?.waitForAll();
		await AsyncJobManager.instance()?.drainDeliveries();
		await host.agent.prompt({ sessionId: host.sessionId, prompt: [{ type: "text", text: "what happened?" }] });
		expect(host.parentRequests.at(-1)).toContain("Stopped by the user");
		// Nothing is left to stop.
		expect(await host.stop("ALPHA")).toEqual({ stopped: false });

		const parentRequests = host.parentRequests.length;
		const jobs = AsyncJobManager.instance()?.getAllJobs().length;
		expect(await host.message("ALPHA", "m-1", "carry on")).toEqual({ accepted: true });
		await host.until(() => host.agents.get("ALPHA")?.status === "running");
		// A retry of the same message while its turn runs.
		expect(await host.message("ALPHA", "m-1", "carry on")).toEqual({ accepted: true });
		followUp.resolve();
		await host.until(() => host.agents.get("ALPHA")?.status === "done");
		expect(await host.message("ALPHA", "m-1", "carry on")).toEqual({ accepted: true });
		await AgentRegistry.global().get("ALPHA")?.session?.waitForIrcReplies();
		expect(host.statuses.get("ALPHA")).toEqual(["running", "stopped", "running", "done"]);
		// Delivered once, and nothing of the reply reached the parent.
		expect(host.childCalls).toHaveLength(2);
		expect(AsyncJobManager.instance()?.getAllJobs()).toHaveLength(jobs ?? 0);
		expect(host.parentRequests).toHaveLength(parentRequests);

		const { watchId } = await host.watch("ALPHA");
		await host.until(() => transcript(host.updates, watchId).includes("historyDone"));
		const lines = transcript(host.updates, watchId);
		expect(lines.filter(line => line === "user_message_chunk: carry on")).toHaveLength(1);
		expect(lines.filter(line => line === "agent_message_chunk: carried on")).toHaveLength(1);
		const echo = host.updates.find(
			entry =>
				"sessionUpdate" in entry.update &&
				entry.update.sessionUpdate === "user_message_chunk" &&
				"messageId" in entry.update &&
				entry.update.messageId === "m-1",
		);
		expect(echo?.origin).toBe("user");
		expect(origins(host.updates, watchId)).toEqual(["assignment", "user"]);
	}, 30_000);

	// The run a message starts has no spawning job to cancel, and its model is between calls.
	it.skipIf(process.platform === "win32")(
		"stops a continued agent while its tool runs, keeping the reason",
		async () => {
			const fifo = path.join(cwd, "hold");
			Bun.spawnSync(["mkfifo", fifo]);
			const host = await spawnSubagents({
				spawn: ["ALPHA"],
				child: async (_task, context) => {
					const last = context.messages.at(-1);
					if (last?.role !== "user" || textOf(last.content) !== "carry on") return { content: ["ALPHA findings"] };
					return {
						content: [{ type: "toolCall", id: "hold-1", name: "bash", arguments: { command: `cat ${fifo}` } }],
					};
				},
			});
			await host.until(() => host.agents.get("ALPHA")?.status === "done");
			const firstEnd = host.agents.get("ALPHA")?.endedAt;
			const { watchId } = await host.watch("ALPHA");
			await host.message("ALPHA", "m-1", "carry on");
			await host.until(() => transcript(host.updates, watchId).includes("tool_call hold-1"));
			await host.until(() => host.agents.get("ALPHA")?.currentTool === "bash");
			// The model gave no intent, so there is no activity to show in its words.
			expect(host.agents.get("ALPHA")?.activity).toBeUndefined();
			const parentRequests = host.parentRequests.length;

			expect(await host.stop("ALPHA")).toEqual({ stopped: true });
			await host.until(() => {
				const agent = host.agents.get("ALPHA");
				return agent?.status !== "running" && agent?.endedAt !== firstEnd;
			});
			expect(host.agents.get("ALPHA")).toMatchObject({ status: "stopped", error: "Stopped by the user" });
			expect(host.parentRequests).toHaveLength(parentRequests);
		},
		30_000,
	);

	it("stops an agent that still waits for its turn to start", async () => {
		const gate = Promise.withResolvers<void>();
		cleanups.push(() => gate.resolve());
		const host = await spawnSubagents({
			spawn: ["ALPHA", "BETA"],
			maxConcurrency: 1,
			child: async (task, context, signal) => {
				await held(gate.promise, signal);
				return { content: [`${task} findings`] };
			},
		});
		await host.until(() => host.childCalls.length === 1);
		const queued = (await host.list()).agents.find(agent => agent.id === "BETA");
		expect(queued).toMatchObject({ status: "queued", agentType: "task", assignment: "BETA" });
		await expect(host.message("BETA", "m-1", "hurry")).rejects.toThrow("has not started");

		expect(await host.stop("BETA")).toEqual({ stopped: true });
		await host.until(() => host.agents.get("BETA")?.status === "stopped");
		expect(host.agents.get("BETA")?.error).toBe("Stopped by the user");
		const job = AsyncJobManager.instance()?.getJob("BETA");
		await job?.promise;
		expect(job?.errorText).toContain("Stopped by the user");

		gate.resolve();
		await host.until(() => host.agents.get("ALPHA")?.status === "done");
		expect(host.childCalls).not.toContain("BETA");
	}, 30_000);

	it("keeps one session from seeing or controlling another's agents", async () => {
		const gate = Promise.withResolvers<void>();
		cleanups.push(() => gate.resolve());
		const host = await spawnSubagents({
			spawn: ["ALPHA"],
			child: async (_task, _context, signal) => {
				await held(gate.promise, signal);
				return { content: ["done"] };
			},
		});
		await host.until(() => host.childCalls.length === 1);
		const other = await host.agent.newSession({ cwd, mcpServers: [] });
		const params = { sessionId: other.sessionId, agentId: "ALPHA" };

		expect(
			await host.call<{ agents: SubagentInfo[] }>("_xsec/subagent/list", { sessionId: other.sessionId }),
		).toEqual({
			agents: [],
		});
		await expect(host.call("_xsec/subagent/stop", params)).rejects.toThrow("ALPHA");
		await expect(host.call("_xsec/subagent/watch", params)).rejects.toThrow("ALPHA");
		await expect(
			host.call("_xsec/subagent/message", { ...params, messageId: "m-1", text: "mine now" }),
		).rejects.toThrow("ALPHA");
		expect(AgentRegistry.global().get("ALPHA")?.status).toBe("running");
	}, 30_000);

	it("sends history, then live updates, each once", async () => {
		const gate = Promise.withResolvers<void>();
		cleanups.push(() => gate.resolve());
		const host = await spawnSubagents({
			spawn: ["ALPHA"],
			child: async (_task, context, signal) => {
				const results = context.messages.filter(message => message.role === "toolResult").length;
				if (results === 0) {
					return {
						content: ["looking", { type: "toolCall", id: "wait-1", name: "no_such_tool", arguments: {} }],
					};
				}
				if (results === 1) {
					await held(gate.promise, signal);
					return {
						content: ["found it", { type: "toolCall", id: "wait-2", name: "no_such_tool", arguments: {} }],
					};
				}
				return { content: ["ALPHA findings"] };
			},
		});
		await host.until(() => host.childCalls.length === 2);

		const { watchId } = await host.watch("ALPHA");
		await host.until(() => transcript(host.updates, watchId).includes("historyDone"));
		const history = transcript(host.updates, watchId);
		expect(history).toContain("agent_message_chunk: looking");

		gate.resolve();
		await host.until(() => host.agents.get("ALPHA")?.status === "done");
		await host.until(() => transcript(host.updates, watchId).includes("agent_message_chunk: ALPHA findings"));
		const all = transcript(host.updates, watchId);
		expect(all.filter(line => line.startsWith("user_message_chunk") && line.includes("ALPHA"))).toHaveLength(1);
		expect(all.filter(line => line === "agent_message_chunk: looking")).toHaveLength(1);
		expect(all.filter(line => line === "agent_message_chunk: found it")).toHaveLength(1);
		expect(all.filter(line => line === "tool_call wait-1")).toHaveLength(1);
		expect(all.filter(line => line === "tool_call wait-2")).toHaveLength(1);
		expect(all.indexOf("agent_message_chunk: found it")).toBeGreaterThan(all.indexOf("historyDone"));
		expect(host.updates.map(entry => entry.seq)).toEqual(host.updates.map((_entry, index) => index + 1));

		await host.call("_xsec/subagent/unwatch", { sessionId: host.sessionId, watchId });
		const received = host.updates.length;
		expect(await host.message("ALPHA", "m-1", "one more")).toEqual({ accepted: true });
		const session = AgentRegistry.global().get("ALPHA")?.session;
		await session?.waitForIrcReplies();
		await host.until(() => host.childCalls.length === 4);
		expect(host.updates).toHaveLength(received);
	}, 30_000);

	it("lists, shows and continues the agents of a session loaded again", async () => {
		const child: Script["child"] = async (_task, context) => {
			const last = context.messages.at(-1);
			if (last?.role === "user" && textOf(last.content) === "and now?") return { content: ["still here"] };
			return { content: ["ALPHA findings"] };
		};
		const first = await spawnSubagents({ spawn: ["ALPHA"], child });
		await first.until(() => first.agents.get("ALPHA")?.status === "done");
		await AsyncJobManager.instance()?.waitForAll();
		await AsyncJobManager.instance()?.drainDeliveries();
		// A later turn, then a compaction: the model keeps a summary, the user keeps the conversation.
		await first.message("ALPHA", "m-0", "and now?");
		await AgentRegistry.global().get("ALPHA")?.session?.waitForIrcReplies();
		await (AgentRegistry.global().get("ALPHA")?.session as AgentSession | undefined)?.compact();
		const live = await first.watch("ALPHA");
		await first.until(() => transcript(first.updates, live.watchId).includes("historyDone"));
		expect(transcript(first.updates, live.watchId)).toContain("agent_message_chunk: ALPHA findings");
		await first.agent.dispose();
		await AgentLifecycleManager.global().dispose();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();

		const host = await createHost({ spawn: ["ALPHA"], child });
		const { sessionId } = first;
		await host.agent.loadSession({ sessionId, cwd, mcpServers: [] });
		const { agents } = await host.call<{ agents: SubagentInfo[] }>("_xsec/subagent/list", { sessionId });
		expect(agents).toHaveLength(1);
		expect(agents[0]).toMatchObject({ id: "ALPHA", status: "done", agentType: "task" });
		expect(agents[0]?.result).toContain("ALPHA findings");

		const { watchId } = await host.call<{ watchId: string }>("_xsec/subagent/watch", {
			sessionId,
			agentId: "ALPHA",
		});
		await host.until(() => transcript(host.updates, watchId).includes("historyDone"));
		// Read from disk: the agent has no session yet.
		expect(transcript(host.updates, watchId)).toContain("agent_message_chunk: ALPHA findings");
		await host.call("_xsec/subagent/message", { sessionId, agentId: "ALPHA", messageId: "m-1", text: "and now?" });
		await host.until(() => {
			const lines = transcript(host.updates, watchId);
			const asked = lines.filter(line => line === "user_message_chunk: and now?").length;
			return asked === 2 && lines.at(-1)?.startsWith("agent_message_chunk") === true;
		});
		const lines = transcript(host.updates, watchId);
		expect(lines.filter(line => line === "agent_message_chunk: ALPHA findings")).toHaveLength(1);
		expect(lines.filter(line => line === "user_message_chunk: and now?")).toHaveLength(2);
		expect(origins(host.updates, watchId)).toEqual(["assignment", "user", "user"]);
		expect(lines.filter(line => line.startsWith("user_message_chunk") && line.includes("ALPHA"))).toHaveLength(1);
	}, 30_000);

	it("does not offer the methods to a host that did not ask for them", async () => {
		setEnv("PI_ACP_SUBAGENTS", undefined);
		const host = await createHost({ spawn: [], child: async () => ({ content: ["unused"] }) });
		const { sessionId } = await host.agent.newSession({ cwd, mcpServers: [] });
		await expect(host.call("_xsec/subagent/list", { sessionId })).rejects.toMatchObject({ code: -32601 });
	}, 30_000);

	it("labels what other agents and the harness wrote", async () => {
		const message = (role: string, fields: Record<string, unknown>, timestamp: number) =>
			({ role, content: "x", timestamp, ...fields }) as unknown as AgentMessage;
		const held = [
			message("user", { attribution: "agent" }, 1),
			message("developer", { attribution: "agent" }, 2),
			message("custom", { customType: "irc:incoming", attribution: "agent" }, 3),
			message("user", { attribution: "agent" }, 4),
			message("custom", { customType: "async-result", attribution: "agent" }, 5),
			message("user", { attribution: "user" }, 6),
		];
		const updates: WatchUpdate[] = [];
		const done = Promise.withResolvers<void>();
		AgentRegistry.global().register({
			id: "Talker",
			displayName: "task",
			kind: "sub",
			parentId: "Parent",
			status: "idle",
			session: {
				messages: held,
				sessionManager: { getCwd: () => cwd },
				subscribe: () => () => {},
			} as never,
		});
		const parent = {
			getAgentId: () => "Parent",
			obfuscator: undefined,
			sessionManager: { getSessionFile: () => undefined, getCwd: () => cwd },
		} as never;
		registerSubagentWiring(parent, { eventBus: new EventBus(), idleTtlMs: 0 });
		const connection = {
			extNotification: async (method: string, params: Record<string, unknown>) => {
				if (method !== "_xsec/subagent/update") return;
				const entry = params as unknown as WatchUpdate;
				if ("historyDone" in entry.update) done.resolve();
				else updates.push(entry);
			},
		};
		const hub = createSubagentHub("s", parent, connection, new BlobStore(root), () => [
			{ sessionId: "s", update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "x" } } },
		]);
		if (!hub) throw new Error("expected a hub");
		cleanups.push(() => hub.dispose());
		const watchId = await hub.watch("Talker");
		await done.promise;

		expect(origins(updates, watchId)).toEqual(["assignment", "system", "agent", "agent", "system", "user"]);
	}, 30_000);

	it("sends what a message already holds when a watch starts while it streams", async () => {
		const listeners = new Set<(event: AgentSessionEvent) => void>();
		const partial = {
			role: "assistant",
			content: [{ type: "text", text: "Hel" }],
			timestamp: 1,
		} as unknown as AssistantMessage;
		const emit = (event: AgentSessionEvent) => {
			for (const listener of listeners) listener(event);
		};
		AgentRegistry.global().register({
			id: "Streaming",
			displayName: "task",
			kind: "sub",
			parentId: "Parent",
			status: "running",
			session: {
				messages: [],
				sessionManager: { getCwd: () => cwd },
				subscribe: (listener: (event: AgentSessionEvent) => void) => {
					listeners.add(listener);
					return () => listeners.delete(listener);
				},
			} as never,
		});
		const parent = {
			getAgentId: () => "Parent",
			obfuscator: undefined,
			sessionManager: { getSessionFile: () => undefined, getCwd: () => cwd },
		} as never;
		registerSubagentWiring(parent, { eventBus: new EventBus(), idleTtlMs: 0 });
		const sent: SessionUpdate[] = [];
		const done = Promise.withResolvers<void>();
		const historyDone = Promise.withResolvers<void>();
		const connection = {
			extNotification: async (_method: string, params: Record<string, unknown>) => {
				const update = params.update as SessionUpdate | { historyDone: true };
				if ("historyDone" in update) return historyDone.resolve();
				sent.push(update);
				if (sent.length === 2) done.resolve();
			},
		};
		const hub = createSubagentHub("s", parent, connection, new BlobStore(root), () => []);
		if (!hub) throw new Error("expected a hub");
		cleanups.push(() => hub.dispose());
		await hub.watch("Streaming");
		await historyDone.promise;

		// The message started before the watch: the first event seen is a later delta.
		partial.content = [{ type: "text", text: "Hello " }];
		emit({
			type: "message_update",
			message: partial,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "lo ", partial },
		});
		partial.content = [{ type: "text", text: "Hello world" }];
		emit({
			type: "message_update",
			message: partial,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "world", partial },
		});
		await done.promise;

		expect(
			sent.map(update =>
				update.sessionUpdate === "agent_message_chunk" && update.content.type === "text" ? update.content.text : "",
			),
		).toEqual(["Hello ", "world"]);
	}, 30_000);
});
