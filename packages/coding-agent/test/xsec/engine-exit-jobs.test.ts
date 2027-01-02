/**
 * Commands that subagents started end with the engine, also the ones whose subagent runs on a
 * worker thread. A real `omp acp` process, so workers and exit cleanup are the shipped ones, and a
 * scripted OpenAI-compatible server for its model.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { SUBAGENT_WORKER_THRESHOLD } from "@oh-my-pi/pi-coding-agent/thread/subagent-worker";
import { readJsonl, removeWithRetries } from "@oh-my-pi/pi-utils";
import { isPidRunning } from "@oh-my-pi/pi-utils/procmgr";

const cliEntry = path.resolve(import.meta.dir, "..", "..", "src", "cli.ts");
const SPAWN_PROMPT = "delegate the work";
/** Enough runs in flight that the last one is placed on a worker. */
const AGENTS = SUBAGENT_WORKER_THRESHOLD + 1;

interface Message {
	role: string;
	content: string | { text?: string }[] | null;
}

interface Frame {
	id?: number;
	method?: string;
	params?: { options?: { kind: string; optionId: string }[] };
}

const cleanups: (() => unknown)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const textOf = (message: Message): string =>
	typeof message.content === "string"
		? message.content
		: (message.content ?? []).map(part => part.text ?? "").join("");

function reply(delta: object, finishReason: string): Response {
	const chunk = (choices: object[], extra?: object) =>
		`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", model: "fake-model", choices, ...extra })}\n\n`;
	return new Response(
		chunk([{ index: 0, delta }]) +
			chunk([{ index: 0, delta: {}, finish_reason: finishReason }]) +
			chunk([], { usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }) +
			"data: [DONE]\n\n",
		{ headers: { "content-type": "text/event-stream" } },
	);
}

function toolCall(name: string, args: object): Response {
	const call = { index: 0, id: `call_${name}`, type: "function", function: { name, arguments: JSON.stringify(args) } };
	return reply({ role: "assistant", tool_calls: [call] }, "tool_calls");
}

/** The parent spawns the subagents; each subagent starts one long background command. */
function fakeModel(pidDir: string) {
	return Bun.serve({
		port: 0,
		fetch: async request => {
			const { messages } = (await request.json()) as { messages: Message[] };
			const asked = messages.filter(message => message.role === "user").map(textOf);
			const last = messages.at(-1);
			if (last?.role === "user" && textOf(last).endsWith(SPAWN_PROMPT)) {
				const tasks = Array.from({ length: AGENTS }, (_, i) => ({
					name: `Scout${i}`,
					agent: "task",
					task: `SUBTASK-${i}.`,
				}));
				return toolCall("task", { context: "background", tasks });
			}
			const index = asked.some(text => text.includes(SPAWN_PROMPT))
				? undefined
				: asked.join("\n").match(/SUBTASK-(\d+)\./)?.[1];
			if (index !== undefined && !messages.some(message => message.role === "assistant")) {
				const command = `sh -c 'echo $$ > "${pidDir}/${index}"; exec sleep 300'`;
				return toolCall("bash", { command, async: true, i: "start a server" });
			}
			return reply({ role: "assistant", content: "done" }, "stop");
		},
	});
}

async function startedPids(pidDir: string): Promise<number[]> {
	const pids: number[] = [];
	for (const name of await fs.readdir(pidDir)) {
		const pid = Number((await Bun.file(path.join(pidDir, name)).text()).trim());
		if (pid > 0) pids.push(pid);
	}
	return pids;
}

async function until<T>(probe: () => T | Promise<T>, done: (value: T) => boolean, attempts: number): Promise<T> {
	let value = await probe();
	for (let i = 1; i < attempts && !done(value); i++) {
		await Bun.sleep(100);
		value = await probe();
	}
	return value;
}

async function startCommands() {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-engine-exit-"));
	cleanups.push(() => removeWithRetries(root));
	const home = path.join(root, "home");
	const agentDir = path.join(home, ".omp", "agent");
	const work = path.join(root, "work");
	const pidDir = path.join(root, "pids");
	for (const dir of [agentDir, work, pidDir]) await fs.mkdir(dir, { recursive: true });
	const server = fakeModel(pidDir);
	cleanups.push(() => server.stop(true));
	await Bun.write(
		path.join(agentDir, "models.yml"),
		`providers:
  fake:
    baseUrl: ${server.url}v1
    api: openai-completions
    apiKey: not-a-real-key
    models:
      - id: fake-model
        name: fake-model
        contextWindow: 128000
        maxTokens: 4096
`,
	);
	const config = path.join(root, "config.yml");
	await Bun.write(config, "models:\n  discovery: configured\nretry:\n  enabled: false\n");

	const engine = Bun.spawn([process.execPath, cliEntry, "acp", "--config", config, "--model", "fake/fake-model"], {
		cwd: work,
		env: {
			PATH: process.env.PATH,
			HOME: home,
			PI_CODING_AGENT_DIR: agentDir,
			PI_NO_TITLE: "1",
			NO_COLOR: "1",
		},
		stdin: "pipe",
		stdout: "pipe",
		stderr: "ignore",
	});
	cleanups.push(async () => {
		engine.kill("SIGKILL");
		await engine.exited;
		for (const pid of await startedPids(pidDir)) if (isPidRunning(pid)) process.kill(pid, "SIGKILL");
	});

	let nextId = 0;
	const waiting = new Map<number, (frame: Frame & { result?: { sessionId?: string } }) => void>();
	const send = (frame: object) => {
		engine.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
		engine.stdin.flush();
	};
	const call = (method: string, params: object) => {
		const id = ++nextId;
		const { promise, resolve } = Promise.withResolvers<Frame & { result?: { sessionId?: string } }>();
		waiting.set(id, resolve);
		send({ id, method, params });
		return promise;
	};
	void (async () => {
		for await (const frame of readJsonl<Frame>(engine.stdout)) {
			if (frame.id === undefined) continue;
			if (frame.method) {
				const allow = frame.params?.options?.find(option => option.kind.startsWith("allow"));
				send({ id: frame.id, result: { outcome: { outcome: "selected", optionId: allow?.optionId } } });
			} else {
				waiting.get(frame.id)?.(frame);
			}
		}
	})();

	await call("initialize", { protocolVersion: 1, clientCapabilities: {} });
	const session = await call("session/new", { cwd: work, mcpServers: [] });
	void call("session/prompt", {
		sessionId: session.result?.sessionId,
		prompt: [{ type: "text", text: SPAWN_PROMPT }],
	});
	const pids = await until(
		() => startedPids(pidDir),
		started => started.length === AGENTS,
		600,
	);
	expect(pids).toHaveLength(AGENTS);
	return { engine, pids };
}

describe.skipIf(process.platform === "win32")("commands of subagents when the engine exits", () => {
	it.each(["stdin closed", "SIGTERM"])(
		"leaves none running after %s",
		async how => {
			const { engine, pids } = await startCommands();
			if (how === "SIGTERM") engine.kill("SIGTERM");
			else engine.stdin.end();
			await engine.exited;

			const running = await until(
				() => pids.filter(isPidRunning),
				alive => alive.length === 0,
				50,
			);
			expect(running).toEqual([]);
		},
		90_000,
	);
});
