/**
 * Side chats over ACP (`_xsec/session/side/*`): a question asked beside the main conversation is answered from
 * it, reads with its own read-only tools, and leaves the session as it was.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import type { Context, ImageContent, Message, SimpleStreamOptions, ToolCall } from "@oh-my-pi/pi-ai";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { createMockModel, type MockModel, type MockResponse, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { Snowflake } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import type { ExtensionFactory } from "../../src/extensibility/extensions/types";
import { createAgentSession } from "../../src/sdk";
import type { AgentSession } from "../../src/session/agent-session";
import type { AuthStorage } from "../../src/session/auth-storage";
import { SessionManager } from "../../src/session/session-manager";
import sideChannelNoTools from "../../src/prompts/system/side-channel-no-tools.md" with { type: "text" };
import { handleXsecExtMethod } from "../../src/xsec/acp";
import { RunningToolCalls, refusesSidePath } from "../../src/xsec/side-chat-tools";
import { usageRequestNotification } from "../../src/xsec/usage-request";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";

interface SideEvent {
	type: "text" | "step" | "end";
	delta?: string;
	id?: string;
	tool?: string;
	target?: string;
	status?: string;
	text?: string;
	error?: string;
}

interface Update {
	topicId: string;
	turnId: string;
	seq: number;
	event: SideEvent;
}

interface SideRequest {
	context: Context;
	options: SimpleStreamOptions | undefined;
}

type SideScript = (context: Context, options?: SimpleStreamOptions) => MockResponse | Promise<MockResponse>;

const SESSION_ID = "acp-session";

registerMockApi("test/side-chat");

let tempDir: string;
const authStorages: AuthStorage[] = [];
const sessions: AgentSession[] = [];

beforeEach(async () => {
	tempDir = path.join(os.tmpdir(), `pi-side-chat-${Snowflake.next()}`);
	await fs.mkdir(tempDir, { recursive: true });
});

afterEach(async () => {
	vi.restoreAllMocks();
	for (const session of sessions.splice(0)) await session.dispose();
	for (const authStorage of authStorages.splice(0)) authStorage.close();
	await fs.rm(tempDir, { recursive: true, force: true });
});

function toolCall(name: string, args: Record<string, unknown>, id = `call-${Snowflake.next()}`): ToolCall {
	return { type: "toolCall", id, name, arguments: args };
}

interface Harness {
	session: AgentSession;
	mock: MockModel;
	/** The side requests the model received, in order. */
	side: SideRequest[];
	/** The main conversation's requests. */
	main: SideRequest[];
	updates: Update[];
	notifications: Array<{ method: string; params: Record<string, unknown> }>;
	ask(question: string, extra?: Record<string, unknown>): Promise<Record<string, unknown>>;
	cancel(topicId?: string): Promise<Record<string, unknown>>;
	/** Resolves with the `end` event of a topic's turn. */
	ended(topicId?: string, turnId?: string): Promise<SideEvent>;
	events(topicId?: string): SideEvent[];
}

interface HarnessOptions {
	side?: SideScript[];
	main?: MockResponse[];
	extension?: ExtensionFactory;
	settings?: Record<string, unknown>;
	toolNames?: string[];
	/** The model reads images, so `read` loads them. */
	images?: boolean;
}

async function harness(options: HarnessOptions = {}): Promise<Harness> {
	const sideScript = [...(options.side ?? [])];
	const mainScript = [...(options.main ?? [])];
	const side: SideRequest[] = [];
	const main: SideRequest[] = [];
	const mock = createMockModel({
		handler: (context, streamOptions) => {
			const request = { context: wireContext(context), options: streamOptions };
			if (streamOptions?.sessionId?.includes(":side:")) {
				side.push(request);
				const next = sideScript.shift();
				if (!next) throw new Error("no side response scripted");
				return next(context, streamOptions);
			}
			main.push(request);
			const next = mainScript.shift();
			if (!next) throw new Error("no main response scripted");
			return next;
		},
	});
	if (options.images) Object.assign(mock, { input: ["text", "image"] });
	const authStorage = createInMemoryAuthStorage();
	authStorages.push(authStorage);
	authStorage.keys.setRuntime("mock", "test-key");
	const { session } = await createAgentSession({
		cwd: tempDir,
		agentDir: tempDir,
		authStorage,
		modelRegistry: new ModelRegistry(authStorage, path.join(tempDir, "models.yml")),
		model: mock,
		settings: Settings.isolated({ "compaction.enabled": false, ...options.settings }),
		sessionManager: SessionManager.create(tempDir, path.join(tempDir, "sessions")),
		disableExtensionDiscovery: true,
		extensions: options.extension ? [options.extension] : [],
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
		rules: [],
		preloadedCustomToolPaths: [],
		toolNames: options.toolNames ?? ["read", "grep", "glob", "bash", "write"],
	});
	sessions.push(session);

	const updates: Update[] = [];
	const notifications: Harness["notifications"] = [];
	let changed = Promise.withResolvers<void>();
	const notify = async (method: string, params: Record<string, unknown>) => {
		notifications.push({ method, params });
		if (method === "_xsec/session/side/update") updates.push(params as unknown as Update);
		changed.resolve();
		changed = Promise.withResolvers<void>();
	};
	const call = (method: string, params: Record<string, unknown>) =>
		handleXsecExtMethod(method, params, () => ({ session }), notify);
	let turns = 0;
	return {
		session,
		mock,
		side,
		main,
		updates,
		notifications,
		ask: (question, extra = {}) =>
			call("_xsec/session/side/ask", {
				sessionId: SESSION_ID,
				topicId: "topic",
				turnId: `turn-${++turns}`,
				question,
				history: [],
				...extra,
			}),
		cancel: (topicId = "topic") => call("_xsec/session/side/cancel", { sessionId: SESSION_ID, topicId }),
		ended: async (topicId = "topic", turnId) => {
			for (;;) {
				const end = updates.find(
					u => u.topicId === topicId && u.event.type === "end" && (!turnId || u.turnId === turnId),
				);
				if (end) return end.event;
				await changed.promise;
			}
		},
		events: (topicId = "topic") => updates.filter(u => u.topicId === topicId).map(u => u.event),
	};
}

const say =
	(...text: string[]): SideScript =>
	() => ({ content: text });

const use =
	(...calls: ToolCall[]): SideScript =>
	() => ({ content: calls });

/** A side response that waits until the request is aborted or `release` resolves. */
const hang =
	(release: Promise<void>): SideScript =>
	async () => {
		await release;
		return { content: ["late"] };
	};

/** What a provider would serialize of a context: its tool objects hold live state. */
function wireContext(context: Context): Context {
	return {
		systemPrompt: context.systemPrompt ? [...context.systemPrompt] : undefined,
		messages: structuredClone(context.messages),
		tools: context.tools?.map(tool => ({
			name: tool.name,
			description: tool.description,
			parameters: toolWireSchema(tool),
		})),
	};
}

function textOf(message: Message): string {
	if (typeof message.content === "string") return message.content;
	return message.content.map(block => (block.type === "text" ? block.text : "")).join("");
}

function toolResults(context: Context): Array<{ toolCallId: string; text: string; isError: boolean }> {
	return context.messages.flatMap(message =>
		message.role === "toolResult"
			? [{ toolCallId: message.toolCallId, text: textOf(message), isError: message.isError }]
			: [],
	);
}

function entryCount(session: AgentSession): number {
	return session.sessionManager.getEntries().length;
}

describe("side chat while the main turn runs a tool", () => {
	it("answers first, sees the running call's output, and leaves the session untouched", async () => {
		const release = Promise.withResolvers<void>();
		const updated = Promise.withResolvers<void>();
		const h = await harness({
			main: [{ content: [toolCall("slow", {}, "slow-call")] }, { content: ["main finished"] }],
			side: [say("side answer"), say("plain answer")],
			toolNames: ["read"],
			extension: pi => {
				pi.registerTool({
					name: "slow",
					label: "Slow",
					description: "A slow tool",
					parameters: pi.arktype({}),
					approval: "read",
					async execute(_id, _params, _signal, onUpdate) {
						onUpdate?.({ content: [{ type: "text", text: "halfway there" }], details: {} });
						await release.promise;
						return { content: [{ type: "text", text: "slow done" }], details: {} };
					},
				});
			},
		});
		h.session.subscribe(event => {
			if (event.type === "tool_execution_update") updated.resolve();
		});
		const prompting = h.session.prompt("run the slow tool");
		await updated.promise;
		const messages = JSON.stringify(h.session.messages);
		const entries = entryCount(h.session);

		await h.ask("what is it doing?");
		const end = await h.ended();

		// The answer arrived while the tool was still running.
		expect(end).toMatchObject({ status: "complete", text: "side answer" });
		expect(h.main).toHaveLength(1);
		const [result] = toolResults(h.side[0]!.context);
		expect(result!.text).toContain("still running");
		expect(result!.text).toContain("halfway there");
		expect(JSON.stringify(h.side[0]!.context)).not.toContain("No result provided");
		// Nothing of the side chat reached the main conversation or its session.
		expect(JSON.stringify(h.session.messages)).toBe(messages);
		expect(entryCount(h.session)).toBe(entries);

		// A side turn without the tool loop is built as before: the no-tools reminder, no running-call result.
		await h.session.runEphemeralTurn({ promptText: "btw" });
		const plain = JSON.stringify(h.side[1]!.context.messages);
		expect(plain).toContain(sideChannelNoTools.trim().split("\n")[1]!);
		expect(plain).not.toContain("still running");

		release.resolve();
		await prompting;
		expect(JSON.stringify(h.session.messages)).toContain("slow done");
		expect(JSON.stringify(h.session.messages)).not.toContain("side answer");
	});
});

describe("side chat while the main turn waits for approval", () => {
	it("sees the whole command it is waiting on, which a plain side turn does not", async () => {
		const gate = Promise.withResolvers<void>();
		const waiting = Promise.withResolvers<void>();
		const h = await harness({
			main: [
				{ content: ["I will delete it. ", toolCall("bash", { command: "echo WAITING-CMD" }, "b1")] },
				{ content: ["fin"] },
			],
			side: [say("it wants to run echo"), say("plain")],
			extension: pi => {
				pi.on("tool_call", async () => {
					waiting.resolve();
					await gate.promise;
					return { block: true, reason: "denied" };
				});
			},
		});
		const prompting = h.session.prompt("go");
		await waiting.promise;

		await h.ask("what are you waiting for?");
		await h.ended();
		await h.session.runEphemeralTurn({ promptText: "btw" });

		const snapshot = JSON.stringify(h.side[0]!.context.messages);
		expect(snapshot).toContain("WAITING-CMD");
		expect(snapshot).toContain("I will delete it.");
		expect(toolResults(h.side[0]!.context)[0]!.text).toContain("waiting for the user's approval");
		expect(JSON.stringify(h.side[1]!.context.messages)).not.toContain("WAITING-CMD");

		gate.resolve();
		await prompting;
	});

	it("leaves out a call whose arguments are still being written", () => {
		const calls = new RunningToolCalls();
		const written = toolCall("bash", { command: "ls" }, "written");
		const writing = toolCall("bash", { command: "rm -" }, "writing");
		const reply = createAssistantMessage("");
		reply.content = [written, writing];
		expect(calls.streamingReply(reply)).toBeUndefined();

		calls.observe({
			type: "message_update",
			message: reply,
			assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall: written, partial: reply },
		});

		expect(calls.streamingReply(reply)!.content).toEqual([written]);
	});
});

describe("side chat requests", () => {
	it("send the main system prompt, tools and messages unchanged, then the topic's history and question", async () => {
		const h = await harness({ main: [{ content: ["hello from main"] }], side: [say("again")] });
		await h.session.prompt("first question of the main conversation");

		await h.ask("follow up", { history: [{ question: "earlier", answer: "earlier answer" }], quote: "quoted bit" });
		await h.ended();

		const main = h.main[0]!.context;
		const side = h.side[0]!.context;
		expect(side.systemPrompt).toEqual(main.systemPrompt!);
		expect(side.tools).toEqual(main.tools!);
		expect(JSON.stringify(side.messages.slice(0, main.messages.length))).toBe(JSON.stringify(main.messages));
		// The main request did not hold the reply yet: the side request adds it, then the side turn's own messages.
		const tail = side.messages.slice(main.messages.length + 1).map(message => `${message.role}: ${textOf(message)}`);
		expect(tail.find(line => line.startsWith("user:") && line.includes("earlier"))).toBeDefined();
		expect(tail.find(line => line.startsWith("assistant:"))).toBe("assistant: earlier answer");
		expect(tail.at(-1)).toContain("quoted bit");
		expect(tail.at(-1)).toContain("follow up");
	});

	it("run read for the model and hand it the result, and run nothing else", async () => {
		await Bun.write(path.join(tempDir, "probe.txt"), "needle-in-the-file\n");
		const seen: string[] = [];
		const h = await harness({
			main: [{ content: ["main reply"] }],
			side: [
				use(
					toolCall("read", { path: "probe.txt" }, "r"),
					toolCall("bash", { command: "touch made-by-bash" }, "b"),
					toolCall("write", { path: "made-by-write", content: "x" }, "w"),
					toolCall("mcp__server__act", {}, "m"),
				),
				say("done looking"),
			],
			extension: pi => {
				pi.on("tool_call", event => {
					seen.push(event.toolCallId);
				});
			},
		});

		await h.session.prompt("hello");
		const entries = entryCount(h.session);
		await h.ask("look around");
		expect(await h.ended()).toMatchObject({ status: "complete", text: "done looking" });
		// A side chat's tool calls are not part of the session.
		expect(entryCount(h.session)).toBe(entries);

		const results = new Map(toolResults(h.side[1]!.context).map(result => [result.toolCallId, result]));
		expect(results.get("r")!.text).toContain("needle-in-the-file");
		for (const id of ["b", "w", "m"]) expect(results.get(id)!.isError).toBe(true);
		expect(await Bun.file(path.join(tempDir, "made-by-bash")).exists()).toBe(false);
		expect(await Bun.file(path.join(tempDir, "made-by-write")).exists()).toBe(false);
		// The host's hook sees the read under the side chat's own id, and nothing of the refused calls.
		expect(seen).toEqual(["xsec-side:topic:1"]);
		const steps = h.events().filter(event => event.type === "step");
		expect(steps.filter(step => step.status === "running").map(step => step.tool)).toEqual([
			"read",
			"bash",
			"write",
			"mcp__server__act",
		]);
		expect(steps.filter(step => step.status !== "running").map(step => step.status)).toEqual([
			"done",
			"refused",
			"refused",
			"refused",
		]);
		expect(steps[0]).toMatchObject({ id: "xsec-side:topic:1", target: "probe.txt" });
		expect(h.updates.map(update => update.seq)).toEqual(h.updates.map((_, index) => index + 1));
	});

	it("refuse web, remote and mixed paths before any hook sees them", async () => {
		const seen: string[] = [];
		const h = await harness({
			side: [
				use(
					toolCall("read", { path: "http://example.invalid/x" }, "web"),
					toolCall("read", { path: "mcp://server/thing" }, "mcp"),
					toolCall("read", { path: "a.txt;http://example.invalid/x" }, "list"),
				),
				say("ok"),
			],
			extension: pi => {
				pi.on("tool_call", event => {
					seen.push(event.toolCallId);
				});
			},
		});

		await h.ask("fetch these");
		await h.ended();

		expect(h.events().filter(e => e.status === "refused")).toHaveLength(3);
		expect(seen).toEqual([]);
	});

	it("keep the main conversation's stream rules away from the side chat's calls", async () => {
		await Bun.write(path.join(tempDir, "a.txt"), "a\n");
		const h = await harness({ side: [use(toolCall("read", { path: "a.txt" })), say("ok")] });
		const before = spyOn(h.session.extensionRunner!, "runToolCallPreflightBefore");
		const after = spyOn(h.session.extensionRunner!, "runToolCallPreflightAfter");

		await h.ask("read a");
		await h.ended();

		expect(h.events().filter(e => e.status === "done")).toHaveLength(1);
		expect(before).not.toHaveBeenCalled();
		expect(after).not.toHaveBeenCalled();
	});

	it("start no PDF renderer and no image decoder", async () => {
		await Bun.write(path.join(tempDir, "doc.pdf"), "%PDF-1.4\n");
		// A HEIF `ftyp` box with the `heic` brand: decoding it takes ffmpeg.
		await Bun.write(path.join(tempDir, "photo.heic"), Buffer.from("\0\0\0\x18ftypheic\0\0\0\0mif1heic", "binary"));
		const h = await harness({
			images: true,
			side: [
				use(
					toolCall("read", { path: "doc.pdf:page1.png" }, "pdf"),
					toolCall("read", { path: "photo.heic" }, "heic"),
				),
				say("ok"),
			],
		});

		await h.ask("look at these");
		await h.ended();

		const results = new Map(toolResults(h.side[1]!.context).map(result => [result.toolCallId, result]));
		// Rendering a PDF page starts a browser: such a read asks for approval, which a side chat never does.
		expect(results.get("pdf")!.text).toContain("needs the user's approval");
		// The in-process codec's answer, not the ffmpeg decoder's.
		expect(results.get("heic")!.text).toContain("is not a decodable image/heic image");
	});

	it("refuse a read that would need approval instead of asking", async () => {
		await Bun.write(path.join(tempDir, "a.txt"), "needs-approval\n");
		const asked: string[] = [];
		const h = await harness({
			settings: { "tools.approval": { read: "prompt" } },
			side: [use(toolCall("read", { path: "a.txt" })), say("ok")],
			extension: pi => {
				pi.on("tool_approval_requested", event => {
					asked.push(event.toolName);
				});
			},
		});

		await h.ask("read it");
		await h.ended();

		expect(
			h
				.events()
				.filter(e => e.type === "step")
				.at(-1)!.status,
		).toBe("refused");
		// Nobody was asked to approve it.
		expect(asked).toEqual([]);
		expect(JSON.stringify(h.side[1]!.context.messages)).not.toContain("needs-approval");
	});

	it("report a call the host's hook blocks as refused", async () => {
		await Bun.write(path.join(tempDir, "a.txt"), "secret-content\n");
		const h = await harness({
			side: [use(toolCall("read", { path: "a.txt" })), say("blocked then")],
			extension: pi => {
				pi.on("tool_call", () => ({ block: true, reason: "not for the side chat" }));
			},
		});

		await h.ask("read a");
		await h.ended();

		expect(
			h
				.events()
				.filter(e => e.type === "step")
				.at(-1)!.status,
		).toBe("refused");
		const [result] = toolResults(h.side[1]!.context);
		expect(result!.text).toContain("not for the side chat");
		expect(result!.text).not.toContain("secret-content");
	});

	it("let history://current/full reach what compaction dropped, whatever the setting", async () => {
		const h = await harness({
			main: [{ content: ["the pre-compaction reply"] }],
			side: [use(toolCall("read", { path: "history://current/full" })), say("found")],
		});
		await h.session.prompt("the pre-compaction question");
		const manager = h.session.sessionManager;
		manager.appendCompaction("summary of it", "short", manager.getLeafId()!, 10);

		await h.ask("what did I ask first?");
		await h.ended();

		expect(toolResults(h.side[1]!.context)[0]!.text).toContain("the pre-compaction question");
		// The main conversation's own read still follows the setting.
		await expect(
			h.session.getToolByName("read")!.execute("main-read", { path: "history://current/full" }),
		).rejects.toThrow("experimentalContextManagement");
	});
});

/** A second model the session can offer, which records what it is sent. */
function otherModel(h: Harness, options: { release?: Promise<void> } = {}): MockModel {
	const other = createMockModel({
		id: "other-model",
		reasoning: true,
		handler: async () => {
			await options.release;
			return { content: ["from the other model"] };
		},
	});
	Object.assign(other, { thinking: { mode: "effort", efforts: [Effort.Low, Effort.Medium, Effort.High] } });
	spyOn(h.session, "getAvailableModels").mockReturnValue([h.mock, other]);
	return other;
}

const RED_PIXEL: ImageContent = {
	type: "image",
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
};
const BLUE_PIXEL: ImageContent = {
	type: "image",
	mimeType: "image/png",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYPj/HwADAgH/eL9GtQAAAABJRU5ErkJggg==",
};

function imageData(context: Context): string[] {
	return context.messages.flatMap(message =>
		Array.isArray(message.content)
			? message.content.flatMap(block => (block.type === "image" ? [block.data] : []))
			: [],
	);
}

describe("side chat model and images", () => {
	it("answer with their own model and level, leaving the main conversation's alone", async () => {
		const h = await harness({ main: [{ content: ["main reply"] }, { content: ["main again"] }] });
		const other = otherModel(h);
		await h.session.prompt("hello");
		const level = h.session.thinkingLevel;

		await h.ask("q", { model: "mock/other-model", thinking: "high" });

		expect(await h.ended()).toMatchObject({
			status: "complete",
			text: "from the other model",
			model: "mock/other-model",
		});
		expect(other.calls.map(call => call.options?.reasoning)).toEqual([Effort.High]);
		expect(h.side).toHaveLength(0);
		expect(h.session.model).toBe(h.mock);
		expect(h.session.thinkingLevel).toBe(level);
		await h.session.prompt("and again");
		expect(h.main).toHaveLength(2);
		expect(other.calls).toHaveLength(1);
	});

	it("keep their own model when the main conversation switches during the answer", async () => {
		const release = Promise.withResolvers<void>();
		const h = await harness({ main: [{ content: ["main reply"] }], side: [hang(release.promise)] });
		const other = otherModel(h);
		await h.session.prompt("hello");

		await h.ask("q", { model: "mock/mock-model" });
		await h.session.setModelTemporary(other);
		release.resolve();

		expect(await h.ended()).toMatchObject({ status: "complete", text: "late", model: "mock/mock-model" });
		expect(other.calls).toHaveLength(0);
	});

	it("refuse an unknown model, a level the model lacks and too many images, sending nothing", async () => {
		const h = await harness();
		otherModel(h);

		await expect(h.ask("q", { model: "mock/none" })).rejects.toThrow("unknown model: mock/none");
		await expect(h.ask("q", { model: "mock/other-model", thinking: "xhigh" })).rejects.toThrow(
			'no thinking level "xhigh"',
		);
		await expect(h.ask("q", { images: new Array(9).fill(RED_PIXEL) })).rejects.toThrow("at most 8 images");
		const full = { question: "q", answer: "a", images: new Array(8).fill(RED_PIXEL) };
		await expect(h.ask("q", { history: [full, full], images: new Array(5).fill(RED_PIXEL) })).rejects.toThrow(
			"at most 20 images",
		);
		await expect(h.ask("q", { images: [{ data: "aGk=", mimeType: "text/plain" }] })).rejects.toThrow(
			"mimeType must be an image type",
		);
		expect(h.side).toHaveLength(0);
		expect(h.updates).toHaveLength(0);
	});

	it("send a model that reads images those of the question and of the earlier turns", async () => {
		const h = await harness({ side: [say("two pixels")], images: true });

		await h.ask("and this one?", {
			history: [{ question: "what is this?", answer: "a pixel", images: [RED_PIXEL] }],
			images: [BLUE_PIXEL],
		});

		expect(await h.ended()).toMatchObject({ status: "complete" });
		// Resized as a prompt's attachments are, so compare them with each other, not with what was sent.
		const [earlier, asked, ...rest] = imageData(h.side[0]!.context);
		expect(rest).toEqual([]);
		expect(asked).toBeString();
		expect(earlier).not.toBe(asked);
	});

	it("add the headers and messages of a side_request handler to the side request only", async () => {
		const h = await harness({
			main: [{ content: ["main reply"] }],
			side: [say("ok")],
			extension: pi => {
				pi.on("side_request", event => ({
					messages: event.messages.filter(
						message => !(message.role === "user" && JSON.stringify(message.content).includes("drop me")),
					),
					headers: { "x-side": event.sessionId },
				}));
			},
		});
		await h.session.prompt("drop me");

		await h.ask("q");

		expect(await h.ended()).toMatchObject({ status: "complete" });
		expect(JSON.stringify(h.side[0]!.context.messages)).not.toContain("drop me");
		expect(textOf(h.side[0]!.context.messages.at(-1)!)).toContain("q");
		expect(h.side[0]!.options?.headers?.["x-side"]).toBeString();
		expect(JSON.stringify(h.main[0]!.context.messages)).toContain("drop me");
		expect(h.main[0]!.options?.headers?.["x-side"]).toBeUndefined();
	});

	it("hand side_request handlers copies, so editing one in place leaves the main conversation alone", async () => {
		const h = await harness({
			main: [{ content: ["main reply"] }, { content: ["main again"] }],
			side: [say("ok")],
			extension: pi => {
				pi.on("side_request", event => {
					for (const message of event.messages) {
						if (message.role === "user") message.content = "edited in place";
					}
				});
			},
		});
		await h.session.prompt("keep me");

		await h.ask("q");
		await h.ended();
		await h.session.prompt("and again");

		expect(JSON.stringify(h.session.messages)).not.toContain("edited in place");
		expect(JSON.stringify(h.main[1]!.context.messages)).not.toContain("edited in place");
		expect(JSON.stringify(h.main[1]!.context.messages)).toContain("keep me");
	});

	it("fail the question, sending nothing, when images can neither be read nor described", async () => {
		const h = await harness();
		spyOn(h.session.modelRegistry, "getAvailable").mockReturnValue([]);

		await h.ask("q", { images: [RED_PIXEL] });

		const end = await h.ended();
		expect(end.status).toBe("error");
		expect(end.error).toContain("no vision model is available");
		expect(h.side).toHaveLength(0);
	});

	it("fail the question, sending nothing, when a side_request handler throws", async () => {
		const h = await harness({
			extension: pi => {
				pi.on("side_request", () => {
					throw new Error("the fold record is unreadable");
				});
			},
		});

		await h.ask("q");

		const end = await h.ended();
		expect(end.status).toBe("error");
		expect(end.error).toContain("the fold record is unreadable");
		expect(h.side).toHaveLength(0);
	});
});

describe("side chat limits", () => {
	it("end once on cancel, and ask the model nothing more", async () => {
		const release = Promise.withResolvers<void>();
		const h = await harness({ side: [hang(release.promise)] });
		await h.ask("q");

		expect(await h.cancel()).toEqual({ cancelled: true });
		release.resolve();

		expect(await h.ended()).toMatchObject({ status: "cancelled" });
		expect(await h.cancel()).toEqual({ cancelled: false });
		expect(h.events().filter(e => e.type === "end")).toHaveLength(1);
		expect(h.events().at(-1)!.type).toBe("end");
		expect(h.side.length).toBeLessThanOrEqual(1);
	});

	it("end every question once when the session starts a new conversation or closes", async () => {
		const release = Promise.withResolvers<void>();
		const h = await harness({ side: [hang(release.promise), hang(release.promise)] });
		await h.ask("q", { topicId: "one" });
		await h.session.newSession();
		expect(await h.ended("one")).toMatchObject({ status: "cancelled" });

		await h.ask("q", { topicId: "two" });
		await h.session.dispose();
		expect(await h.ended("two")).toMatchObject({ status: "cancelled" });
		release.resolve();
		expect(h.updates.filter(u => u.event.type === "end")).toHaveLength(2);
	});

	it("stop tool rounds after eight and require an answer", async () => {
		await Bun.write(path.join(tempDir, "a.txt"), "a\n");
		const again = use(toolCall("read", { path: "a.txt" }));
		const h = await harness({ side: [...Array.from({ length: 8 }, () => again), say("enough")] });

		await h.ask("keep reading");
		expect(await h.ended()).toMatchObject({ status: "complete", text: "enough" });

		expect(h.side).toHaveLength(9);
		expect(h.side.slice(0, 8).map(request => request.options?.toolChoice)).not.toContain("none");
		expect(h.side[8]!.options?.toolChoice).toBe("none");
		expect(h.side[8]!.context.messages.at(-1)!.role).toBe("developer");
	});

	it("answer one question per topic and three topics at a time", async () => {
		const release = Promise.withResolvers<void>();
		const h = await harness({ side: [hang(release.promise), hang(release.promise), hang(release.promise)] });
		await h.ask("q", { topicId: "one" });
		await expect(h.ask("again", { topicId: "one" })).rejects.toThrow("previous question");
		await h.ask("q", { topicId: "two" });
		await h.ask("q", { topicId: "three" });
		await expect(h.ask("q", { topicId: "four" })).rejects.toThrow("at most 3");

		release.resolve();
		for (const topic of ["one", "two", "three"]) {
			expect(await h.ended(topic)).toMatchObject({ status: "complete", text: "late" });
		}
	});

	it("end with the provider's error", async () => {
		const h = await harness({ side: [() => ({ throw: "the provider is down" })] });
		await h.ask("q");
		expect(await h.ended()).toMatchObject({ status: "error", error: "the provider is down" });
	});
});

describe("side chat usage", () => {
	const previous = Bun.env.PI_ACP_USAGE_REQUESTS;
	beforeEach(() => {
		Bun.env.PI_ACP_USAGE_REQUESTS = "1";
	});
	afterEach(() => {
		if (previous === undefined) delete Bun.env.PI_ACP_USAGE_REQUESTS;
		else Bun.env.PI_ACP_USAGE_REQUESTS = previous;
	});

	it("reports each request as side usage that adds nothing to the main context", async () => {
		await Bun.write(path.join(tempDir, "a.txt"), "a\n");
		const billed = (response: MockResponse): MockResponse => ({ ...response, usage: { input: 10, output: 5 } });
		const h = await harness({
			main: [billed({ content: ["main reply"] })],
			side: [() => billed({ content: [toolCall("read", { path: "a.txt" })] }), () => billed({ content: ["ok"] })],
		});
		await h.session.prompt("hello");

		await h.ask("q");
		await h.ended();

		const usage = h.notifications.filter(n => n.method === "_xsec/usage/request").map(n => n.params);
		expect(usage.map(params => [params.kind, params.seq, params.added])).toEqual([
			["side", 1, []],
			["side", 2, []],
		]);
		// The main conversation's next report follows them in the same sequence.
		const next = usageRequestNotification(SESSION_ID, h.session, h.session.messages.at(-1)!);
		expect(next?.params).toMatchObject({ kind: "main", seq: 3 });
	});

	it("describes images for a model that cannot see them, once each, and reports that request", async () => {
		const vision = createMockModel({
			id: "vision-model",
			handler: () => ({ content: ["a red pixel"], usage: { input: 20, output: 4 } }),
		});
		Object.assign(vision, { input: ["text", "image"] });
		const answers =
			(text: string): SideScript =>
			() => ({ content: [text], usage: { input: 10, output: 5 } });
		const h = await harness({ side: [answers("red"), answers("still red")] });
		spyOn(h.session.modelRegistry, "getAvailable").mockReturnValue([vision]);
		const scratch = spyOn(fs, "mkdtemp");

		await h.ask("what colour?", { images: [RED_PIXEL] });
		await h.ended("topic", "turn-1");
		await h.ask("sure?", { history: [{ question: "what colour?", answer: "red", images: [RED_PIXEL] }] });
		await h.ended("topic", "turn-2");

		expect(vision.calls).toHaveLength(1);
		expect(scratch).toHaveBeenCalledTimes(1);
		await expect(fs.stat((await scratch.mock.results[0]!.value) as string)).rejects.toThrow("ENOENT");
		expect(imageData(h.side[0]!.context)).toEqual([]);
		expect(textOf(h.side[0]!.context.messages.at(-1)!)).toContain("<image>\na red pixel\n</image>");
		expect(JSON.stringify(h.side[1]!.context.messages)).toContain("a red pixel");
		const usage = h.notifications.filter(n => n.method === "_xsec/usage/request").map(n => n.params);
		// The description, then the two answers.
		expect(usage.map(params => [params.kind, params.model])).toEqual([
			["side", "vision-model"],
			["side", "mock-model"],
			["side", "mock-model"],
		]);
	});
});

describe("side chat secrets", () => {
	const SECRET = "SIDE-CHAT-KEY-7731";
	const PLACEHOLDER = /\$\$(?:[A-Z0-9]+_)?[A-Z0-9]{4,}(?::[ULCM])?\$\$/;

	it("mask what the model gets and restore what the user sees, with no part of a placeholder", async () => {
		await Bun.write(path.join(tempDir, "secrets.yml"), `- type: plain\n  content: ${SECRET}\n`);
		await Bun.write(path.join(tempDir, "key.txt"), `key=${SECRET}\n`);
		let placeholder = "";
		const h = await harness({
			settings: { "secrets.enabled": true },
			side: [
				use(toolCall("read", { path: "key.txt" })),
				context => {
					placeholder = PLACEHOLDER.exec(JSON.stringify(context.messages))?.[0] ?? "";
					// The placeholder arrives split across deltas.
					return { content: ["the key is ", placeholder.slice(0, 3), placeholder.slice(3), " ok"] };
				},
			],
		});

		await h.ask(`is ${SECRET} in key.txt?`);
		const end = await h.ended();

		expect(JSON.stringify(h.side.map(request => request.context))).not.toContain(SECRET);
		expect(placeholder).not.toBe("");
		expect(end.text).toBe(`the key is ${SECRET} ok`);
		const deltas = h.events().flatMap(e => (e.type === "text" ? [e.delta!] : []));
		expect(deltas.join("")).toBe(end.text!);
		for (const delta of deltas) expect(delta).not.toContain("$");
	});
});

describe("side chat tool arguments with secrets", () => {
	it("restores a placeholder the model wrote into a path", async () => {
		const secret = "SIDE-PATH-KEY-9042";
		await Bun.write(path.join(tempDir, "secrets.yml"), `- type: plain\n  content: ${secret}\n`);
		await Bun.write(path.join(tempDir, `${secret}.txt`), "found-by-restored-path\n");
		const h = await harness({
			settings: { "secrets.enabled": true },
			side: [
				context => {
					const placeholder = /\$\$(?:[A-Z0-9]+_)?[A-Z0-9]{4,}(?::[ULCM])?\$\$/.exec(
						JSON.stringify(context.messages),
					)![0];
					return { content: [toolCall("read", { path: `${placeholder}.txt` })] };
				},
				say("ok"),
			],
		});

		await h.ask(`read the file named ${secret}`);
		await h.ended();

		expect(
			h
				.events()
				.filter(e => e.type === "step")
				.at(-1),
		).toMatchObject({
			target: `${secret}.txt`,
			status: "done",
		});
		const [result] = toolResults(h.side[1]!.context);
		expect(result!.text).toContain("found-by-restored-path");
		expect(result!.text).not.toContain(secret);
	});
});

describe("side chat path gate", () => {
	it("allows local files and session records, and refuses everything that leaves the machine", () => {
		for (const path of [
			"src/a.ts",
			"/etc/hosts",
			"C:\\Users\\a\\x.txt",
			"C:/x",
			"a.txt:10-20",
			"artifact://12",
			"history://current/full",
			"local://notes.md",
			"skill://x/SKILL.md",
			"a.ts;b.ts",
		]) {
			expect([path, refusesSidePath(path)]).toEqual([path, false]);
		}
		for (const path of [
			"http://x",
			"https:/x",
			"www.example.com",
			"mcp://s/r",
			"issue://1",
			"pr://1",
			"xd://d",
			"unknown://x",
			"a.txt;http://x",
			"a.txt, mcp://s",
			"photo.png?q=what",
			"shot.png?x=/&q=hi",
			"shot.png?%71=hi",
			"a.db?%71=VACUUM INTO '/tmp/x'",
			"local://a.db%3Fq=select 1",
		]) {
			expect([path, refusesSidePath(path)]).toEqual([path, true]);
		}
	});
});
