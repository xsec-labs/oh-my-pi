/**
 * `_xsec/subagent/watch` on a subagent homed on a worker thread: main holds only a mirror, whose
 * transcript arrives once somebody watches it. A real worker, real child sessions and a scripted
 * OpenAI-compatible server the worker's model registry finds through `models.yml`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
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
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import { RemoteAgentSession } from "@oh-my-pi/pi-coding-agent/thread/remote-agent-session";
import { SubagentWorkerPool, setSubagentWorkerPoolForTests } from "@oh-my-pi/pi-coding-agent/thread/subagent-worker";
import type { SubagentInfo } from "@oh-my-pi/pi-coding-agent/xsec/subagents";
import type { AgentSideConnection, SessionUpdate } from "@oh-my-pi/pi-utils/acp";
import { __resetDirsFromEnvForTests, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const ENV_KEYS = ["HOME", "PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE", "PI_ACP_SUBAGENTS"] as const;
const SPAWN_PROMPT = "delegate the work";
/** In the subagent's system prompt only. */
const WORKER_MARKER = "xsec-worker-subagent-marker";

let savedEnv: Record<string, string | undefined>;
let root: string;
const cleanups: Array<() => Promise<unknown> | unknown> = [];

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
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-acp-subagents-worker-"));
	const home = path.join(root, "home");
	const agentDir = path.join(home, ".omp", "agent");
	await fs.mkdir(agentDir, { recursive: true });
	await fs.mkdir(path.join(home, "work"), { recursive: true });
	// The worker reads these when it starts.
	setEnv("HOME", home);
	setEnv("PI_CODING_AGENT_DIR", agentDir);
	setEnv("OMP_PROFILE", undefined);
	setEnv("PI_PROFILE", undefined);
	setEnv("PI_ACP_SUBAGENTS", "1");
	vi.spyOn(os, "homedir").mockReturnValue(home);
	setAgentDir(agentDir);
	AgentRegistry.resetGlobalForTests();
	AgentLifecycleManager.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
	vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
		agents: [{ name: "task", description: "Task worker", systemPrompt: WORKER_MARKER, source: "bundled" }],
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

/** One assistant reply as an OpenAI completions stream; `promptTokens` is the context size it reports. */
function completion(delta: object, finishReason: string, promptTokens: number): Response {
	const base = { id: "chatcmpl-fake", object: "chat.completion.chunk", created: 0, model: "fake-model" };
	const frames = [
		{ ...base, choices: [{ index: 0, delta, finish_reason: null }] },
		{ ...base, choices: [{ index: 0, delta: {}, finish_reason: finishReason }] },
		{
			...base,
			choices: [],
			usage: { prompt_tokens: promptTokens, completion_tokens: 5, total_tokens: promptTokens },
		},
	];
	return new Response(`${frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("")}data: [DONE]\n\n`, {
		headers: { "content-type": "text/event-stream" },
	});
}

/**
 * The parent spawns ALPHA; ALPHA reports findings, and answers a later question reporting a
 * context so large that its session compacts. Everything else, summaries included, is "noted".
 */
function startModel(): Bun.Server<undefined> {
	return Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			if (!request.url.endsWith("/chat/completions")) {
				return Response.json({ object: "list", data: [{ id: "fake-model", object: "model" }] });
			}
			const body = (await request.json()) as { messages: Array<{ role: string; content?: unknown }> };
			const last = body.messages.at(-1);
			const asked = last?.role === "user" ? textOf(last.content) : "";
			const isChild = body.messages.some(message => textOf(message.content).includes(WORKER_MARKER));
			if (asked.includes(SPAWN_PROMPT)) {
				const call = { name: "task", arguments: JSON.stringify({ name: "ALPHA", task: "ALPHA" }) };
				return completion(
					{ role: "assistant", tool_calls: [{ index: 0, id: "call_task", type: "function", function: call }] },
					"tool_calls",
					10,
				);
			}
			if (isChild && asked.includes("and now?"))
				return completion({ role: "assistant", content: "still here" }, "stop", 190_000);
			const content = isChild ? "ALPHA findings" : "noted";
			return completion({ role: "assistant", content }, "stop", 10);
		},
	});
}

describe("_xsec/subagent on a worker thread", () => {
	it("sends the whole history on the first watch of a compacted agent", async () => {
		const server = startModel();
		cleanups.push(() => server.stop(true));
		const modelsPath = path.join(root, "home", ".omp", "agent", "models.yml");
		await Bun.write(
			modelsPath,
			`providers:
  fake:
    baseUrl: http://127.0.0.1:${server.port}/v1
    auth: none
    api: openai-completions
    models:
      - id: fake-model
        name: Fake Model
        reasoning: false
        contextWindow: 200000
        maxTokens: 8000
`,
		);
		const authStorage = createInMemoryAuthStorage();
		const modelRegistry = new ModelRegistry(authStorage, modelsPath);
		await modelRegistry.refresh();
		const model = modelRegistry.find("fake", "fake-model");
		if (!model) throw new Error("fake model missing");
		const pool = new SubagentWorkerPool({
			maxWorkers: () => 1,
			idleMs: 600_000,
			hostsOnMain: false,
			worker: { initTimeoutMs: 60_000 },
		});
		setSubagentWorkerPoolForTests(pool);
		cleanups.push(() => {
			setSubagentWorkerPoolForTests(undefined);
			pool.dispose();
		});
		const factory = createAcpSessionFactory({
			baseOptions: {
				model,
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				slashCommands: [],
				enableLsp: false,
				skipPythonPreflight: true,
				toolNames: ["task", "wait"],
			},
			settings: Settings.isolated({
				"async.enabled": true,
				"task.batch": false,
				"task.agentIdleTtlMs": 0,
				"task.completionProbe": false,
				"compaction.enabled": true,
				"compaction.keepRecentTokens": 1,
				"compaction.methodOrder": ["soft"],
				// Compact when the turn ends, not in the background.
				"compaction.asyncEnabled": false,
				"retry.enabled": false,
				"todo.enabled": false,
				"todo.reminders": false,
				"advisor.enabled": false,
				modelRoles: { default: "fake/fake-model" },
			}),
			authStorage,
			modelRegistry,
			parsedArgs: { invalidFlagValues: [] },
			rawArgs: [],
			createSession: createAgentSession,
		});

		let status: SubagentInfo["status"] | undefined;
		const updates: Array<{ watchId: string; update: SessionUpdate | { historyDone: true } }> = [];
		const connection = {
			sessionUpdate: async () => {},
			extNotification: async (method: string, params: Record<string, unknown>) => {
				if (method === "_xsec/subagent/update") updates.push(params as unknown as (typeof updates)[number]);
				if (method === "_xsec/subagent/changed") {
					for (const info of params.agents as SubagentInfo[]) status = info.status;
				}
			},
			signal: new AbortController().signal,
			closed: Promise.withResolvers<void>().promise,
		} as unknown as AgentSideConnection;
		const agent = new AcpAgent(connection, factory);
		cleanups.push(async () => {
			await agent.dispose();
			authStorage.close();
		});
		const until = async (ready: () => boolean) => {
			while (!ready()) await Bun.sleep(10);
		};
		const call = async <T>(method: string, params: Record<string, unknown>): Promise<T> =>
			(await agent.extMethod(method, params)) as T;

		const { sessionId } = await agent.newSession({ cwd: path.join(root, "home", "work"), mcpServers: [] });
		await agent.prompt({ sessionId, prompt: [{ type: "text", text: SPAWN_PROMPT }] });
		await until(() => status === "done");
		const child = AgentRegistry.global().get("ALPHA")?.session;
		if (!(child instanceof RemoteAgentSession)) throw new Error("expected ALPHA to be homed on a worker");

		await call("_xsec/subagent/message", { sessionId, agentId: "ALPHA", messageId: "m-1", text: "and now?" });
		await until(() => child.messages.some(message => message.role === "compactionSummary"));

		for (const attempt of ["first", "second"]) {
			const { watchId } = await call<{ watchId: string }>("_xsec/subagent/watch", { sessionId, agentId: "ALPHA" });
			const lines = () =>
				updates
					.filter(entry => entry.watchId === watchId)
					.map(({ update }) => {
						if ("historyDone" in update) return "historyDone";
						if (update.sessionUpdate !== "user_message_chunk" && update.sessionUpdate !== "agent_message_chunk") {
							return update.sessionUpdate;
						}
						return update.content.type === "text" ? update.content.text : "";
					});
			await until(() => lines().includes("historyDone"));
			expect({ attempt, lines: lines() }).toMatchObject({
				lines: expect.arrayContaining(["ALPHA findings", "and now?", "still here"]),
			});
			await call("_xsec/subagent/unwatch", { sessionId, watchId });
		}
	}, 60_000);
});
