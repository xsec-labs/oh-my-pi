import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Api, AssistantMessage, Model, SimpleStreamOptions, TextContent, ThinkingContent } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { GEMINI_HEADER_RUNAWAY_THRESHOLD, withThinkingLoopGuard } from "@oh-my-pi/pi-ai/utils/thinking-loop";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgModelLoopGuardEnabled } from "@oh-my-pi/pi-coding-agent/session/settings";
import { createSettingsAwareStreamFn } from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { TempDir } from "@oh-my-pi/pi-utils";

const LOOP_PARAGRAPHS = [
	"I am now verifying the test module to guarantee there are no compile errors and the code is completely safe.",
	"I am now verifying the test module once more to ensure there are no compile errors and the code stays completely safe.",
	"I am now re-verifying the test module to confirm there are no compile errors and the code remains completely safe.",
];

const ZERO_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
} satisfies AssistantMessage["usage"];

function repeatingThinkingStream(
	model: Model<Api>,
	options: SimpleStreamOptions | undefined,
	chunks: readonly string[],
	answerText: string,
): AssistantMessageEventStream {
	const inner = new AssistantMessageEventStream();
	queueMicrotask(() => {
		const thinking: ThinkingContent = { type: "thinking", thinking: "" };
		const text: TextContent = { type: "text", text: answerText };
		const partial: AssistantMessage = {
			role: "assistant",
			content: [thinking],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: ZERO_USAGE,
			stopReason: "stop",
			timestamp: Date.now(),
		};
		inner.push({ type: "start", partial });
		inner.push({ type: "thinking_start", contentIndex: 0, partial });
		for (const delta of chunks) {
			thinking.thinking += delta;
			inner.push({ type: "thinking_delta", contentIndex: 0, delta, partial });
		}
		inner.push({ type: "thinking_end", contentIndex: 0, content: thinking.thinking, partial });
		partial.content.push(text);
		inner.push({ type: "text_start", contentIndex: 1, partial });
		inner.push({ type: "text_delta", contentIndex: 1, delta: answerText, partial });
		inner.push({ type: "text_end", contentIndex: 1, content: answerText, partial });
		inner.push({ type: "done", reason: "stop", message: partial });
	});
	return withThinkingLoopGuard(model, options, () => inner);
}

describe("xsec thinking-loop disabled (tool-call loop guard preserved)", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let session: AgentSession | undefined;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-xsec-thinking-loop-disabled-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.keys.setRuntime("openrouter", "openrouter-test-key");
		authStorage.keys.setRuntime("openai", "openai-test-key");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		authStorage.close();
		tempDir.removeSync();
	});

	it("defaults model.loopGuard.enabled to false", () => {
		const settings = Settings.isolated({});
		expect(cfgModelLoopGuardEnabled.get(settings)).toBe(false);
	});

	it("does not abort or retry on repeating thinking segments even when model.loopGuard.enabled is true", async () => {
		const model = createMockModel({ provider: "openrouter", id: "google/gemini-3.5-flash" }).model;
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": true,
			"retry.baseDelayMs": 0,
			"retry.maxRetries": 2,
			"todo.enabled": false,
			"model.loopGuard.enabled": true,
		});
		settings.setModelRole("default", `${model.provider}/${model.id}`);

		const chunks = Array.from(
			{ length: 16 },
			(_, index) => `**Confirming Safety ${index}**\n\n${LOOP_PARAGRAPHS[index % LOOP_PARAGRAPHS.length]}\n\n\n`,
		);
		let calls = 0;
		const agent = new Agent({
			getApiKey: () => "openrouter-test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm,
			streamFn: createSettingsAwareStreamFn(settings, (requestedModel, _context, options) => {
				calls++;
				return repeatingThinkingStream(requestedModel, options, chunks, "Final answer after long thinking.");
			}),
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry,
		});

		const retryStarts: Array<Extract<AgentSessionEvent, { type: "auto_retry_start" }>> = [];
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retryStarts.push(event);
		});

		await session.prompt("Reason carefully and answer");
		await session.waitForIdle();

		expect(calls).toBe(1);
		expect(retryStarts).toHaveLength(0);
		const assistants = session.agent.state.messages.filter(
			(message): message is AssistantMessage => message.role === "assistant",
		);
		expect(assistants).toHaveLength(1);
		expect(assistants[0]!.stopReason).toBe("stop");
		expect(assistants[0]!.errorMessage).toBeUndefined();
		expect(AIError.is(assistants[0]!.errorId, AIError.Flag.ThinkingLoop)).toBe(false);
		expect(assistants[0]!.content.at(-1)).toEqual({
			type: "text",
			text: "Final answer after long thinking.",
		});
	});

	it("does not interrupt Gemini thinking header runs under default settings", async () => {
		const model = createMockModel({ provider: "openrouter", id: "google/gemini-3.5-flash" }).model;
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"advisor.enabled": false,
		});
		settings.setModelRole("default", `${model.provider}/${model.id}`);

		const chunks = Array.from(
			{ length: GEMINI_HEADER_RUNAWAY_THRESHOLD + 4 },
			(_, index) => `**Planning Step ${index}**\n\nInspecting step ${index} carefully.\n\n`,
		);
		let calls = 0;
		const agent = new Agent({
			getApiKey: () => "openrouter-test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			convertToLlm,
			streamFn: createSettingsAwareStreamFn(settings, (requestedModel, _context, options) => {
				calls++;
				return repeatingThinkingStream(requestedModel, options, chunks, "Done without interruption.");
			}),
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry,
		});

		const notices: Array<Extract<AgentSessionEvent, { type: "notice" }>> = [];
		session.subscribe(event => {
			if (event.type === "notice") notices.push(event);
		});

		await session.prompt("Analyze without tools");
		await session.waitForIdle();

		expect(calls).toBe(1);
		expect(notices.some(notice => notice.source === "loop-guard")).toBe(false);
		const assistants = session.agent.state.messages.filter(
			(message): message is AssistantMessage => message.role === "assistant",
		);
		expect(assistants).toHaveLength(1);
		expect(assistants[0]!.content.at(-1)).toEqual({ type: "text", text: "Done without interruption." });
	});

	it("still detects repeated tool calls and enforces the loop-breaker hard stop", async () => {
		const bashTool: AgentTool = {
			name: "bash",
			label: "Bash",
			description: "Mock bash tool",
			parameters: type({ "command?": "string" }),
			execute: async () => ({ content: [{ type: "text" as const, text: "same output" }] }),
		};
		const mock = createMockModel({
			provider: "openai",
			responses: [
				{ content: [{ type: "toolCall", name: "bash", arguments: { command: "ls" } }] },
				{ content: [{ type: "toolCall", name: "bash", arguments: { command: "ls" } }] },
				{ content: [{ type: "toolCall", name: "bash", arguments: { command: "ls" } }] },
				{ content: [{ type: "toolCall", name: "bash", arguments: { command: "ls" } }] },
				{ content: ["unexpected extra model call"] },
			],
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"todo.enabled": false,
			"model.toolCallLoopGuard.enabled": true,
			"model.toolCallLoopGuard.threshold": 2,
			"model.toolCallLoopGuard.hardLimit": 2,
			"model.toolCallLoopGuard.exemptTools": [],
		});
		settings.setModelRole("default", `${mock.provider}/${mock.id}`);
		session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "openai-test-key",
				initialState: { model: mock, systemPrompt: ["Test"], tools: [bashTool], messages: [] },
				convertToLlm,
				streamFn: createSettingsAwareStreamFn(settings, mock.stream),
			}),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry,
			toolRegistry: new Map([[bashTool.name, bashTool]]),
		});

		await session.prompt("Run repeated tool calls");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(4);
		expect(
			session.agent.state.messages.filter(
				message => message.role === "custom" && message.customType === "tool-call-loop-redirect",
			),
		).toHaveLength(2);
		const last = session.agent.state.messages.at(-1) as AssistantMessage | undefined;
		expect(last?.role).toBe("assistant");
		expect(last?.stopReason).toBe("stop");
		expect(last?.content.map(part => (part.type === "text" ? part.text : "")).join("")).toContain("重复");
	});
});
