import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentTool } from "@oh-my-pi/pi-agent-core";
import { type AssistantMessage, type Context, streamSimple } from "@oh-my-pi/pi-ai";
import { clearCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import type { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { THINKING_LOOP_ERROR_MARKER } from "@oh-my-pi/pi-ai/utils/thinking-loop";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm, type CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgModelLoopGuardEnabled, cfgModelToolCallLoopGuardEnabled } from "@oh-my-pi/pi-coding-agent/session/settings";
import { createSettingsAwareStreamFn } from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { TempDir } from "@oh-my-pi/pi-utils";

/** A near-duplicate reasoning loop (the gemini-3.5-flash shape): same paragraph intent, drifting wording. */
function nearDuplicateLoop(paragraphs: number): string {
	const variants = [
		"I am now verifying the test module to guarantee there are no compile errors and the code is completely safe.",
		"I am now verifying the test module once more to ensure there are no compile errors and the code stays completely safe.",
		"I am now re-verifying the test module to confirm there are no compile errors and the code remains completely safe.",
	];
	const out: string[] = [];
	for (let i = 0; i < paragraphs; i++) {
		out.push(`**Confirming Safety ${i}**\n\n${variants[i % variants.length]}`);
	}
	return out.join("\n\n\n");
}

/** Settings-aware stream functions may return the stream or a promise of it. */
async function settle(
	stream: AssistantMessageEventStream | Promise<AssistantMessageEventStream>,
): Promise<AssistantMessage> {
	return (await stream).result();
}

const context: Context = { systemPrompt: [], messages: [{ role: "user", content: "go", timestamp: 0 }] };

describe("thinking loop detection is off by default", () => {
	afterEach(() => {
		clearCustomApis();
	});

	it("defaults the thinking/prose loop guard off and the tool-call loop guard on", () => {
		const settings = Settings.isolated();
		expect(cfgModelLoopGuardEnabled.get(settings)).toBe(false);
		expect(cfgModelToolCallLoopGuardEnabled.get(settings)).toBe(true);
	});

	it("forwards loopGuard.enabled=false to the provider stream under default settings", async () => {
		const seen: Array<boolean | undefined> = [];
		const wrapped = createSettingsAwareStreamFn(Settings.isolated(), (model, ctx, options) => {
			seen.push(options?.loopGuard?.enabled);
			return streamSimple(model, ctx, options);
		});
		registerMockApi();
		const mock = createMockModel({ provider: "openrouter", id: "google/gemini-3.5-flash" });
		mock.push({ content: ["ok"] });
		await settle(wrapped(mock.model, context, { apiKey: "k" }));
		expect(seen).toEqual([false]);
	});

	for (const { label, provider, id } of [
		{ label: "Gemini", provider: "openrouter", id: "google/gemini-3.5-flash" },
		{ label: "Grok 4.6", provider: "xai", id: "grok-4-6" },
	]) {
		it(`lets a long repeating ${label} thinking block finish without "Thinking loop detected"`, async () => {
			registerMockApi();
			const mock = createMockModel({ provider, id });
			mock.push({ content: [{ type: "thinking", thinking: nearDuplicateLoop(12) }, "done"] });
			const wrapped = createSettingsAwareStreamFn(Settings.isolated(), streamSimple);

			const result = await settle(wrapped(mock.model, context, { apiKey: "k" }));

			expect(result.stopReason).toBe("stop");
			expect(result.errorMessage ?? "").not.toContain(THINKING_LOOP_ERROR_MARKER);
			expect(result.content.some(block => block.type === "thinking")).toBe(true);
		});
	}

	it("lets a repeating assistant prose reply finish", async () => {
		registerMockApi();
		const mock = createMockModel({ provider: "openrouter", id: "google/gemini-3.5-flash" });
		mock.push({ content: [nearDuplicateLoop(12)] });
		const wrapped = createSettingsAwareStreamFn(Settings.isolated(), streamSimple);

		const result = await settle(wrapped(mock.model, context, { apiKey: "k" }));

		expect(result.stopReason).toBe("stop");
		expect(result.errorMessage ?? "").not.toContain(THINKING_LOOP_ERROR_MARKER);
	});

	it("still detects the loop when the user opts back in with model.loopGuard.enabled", async () => {
		registerMockApi();
		const mock = createMockModel({ provider: "openrouter", id: "google/gemini-3.5-flash" });
		mock.push({ content: [{ type: "thinking", thinking: nearDuplicateLoop(12) }] });
		const wrapped = createSettingsAwareStreamFn(Settings.isolated({ "model.loopGuard.enabled": true }), streamSimple);

		const result = await settle(wrapped(mock.model, context, { apiKey: "k" }));

		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain(THINKING_LOOP_ERROR_MARKER);
	});
});

describe("tool-call loop guard under the default settings", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-thinking-loop-off-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.keys.setRuntime("openai", "openai-test-key");
	});

	afterEach(async () => {
		await session?.dispose();
		authStorage.close();
		tempDir.removeSync();
	});

	it("still injects the redirect for repeated identical tool calls", async () => {
		const bashTool: AgentTool = {
			name: "bash",
			label: "Bash",
			description: "Mock bash tool",
			parameters: type({ "command?": "string" }),
			execute: async () => ({ content: [{ type: "text" as const, text: "1263 passed, 4 skipped" }] }),
		};
		const call = { content: [{ type: "toolCall" as const, name: "bash", arguments: { command: "pytest -q" } }] };
		const mock = createMockModel({
			provider: "openai",
			responses: [call, call, { content: ["Stopped repeating."] }, { content: ["unexpected extra model call"] }],
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock, systemPrompt: ["Test"], tools: [bashTool], messages: [] },
			convertToLlm,
			streamFn: mock.stream,
		});
		// Neither guard setting is overridden: the redirect comes from the defaults.
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"todo.enabled": false,
			"model.toolCallLoopGuard.threshold": 2,
		});
		settings.setModelRole("default", `${mock.provider}/${mock.id}`);
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry: new ModelRegistry(authStorage),
			toolRegistry: new Map([[bashTool.name, bashTool]]),
		});

		await session.prompt("run checks");
		await session.waitForIdle();

		const redirects = session.agent.state.messages.filter(
			(message): message is CustomMessage =>
				message.role === "custom" && message.customType === "tool-call-loop-redirect",
		);
		expect(redirects).toHaveLength(1);
	});
});
