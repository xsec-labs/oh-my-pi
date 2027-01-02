/**
 * Side chats over ACP: questions asked beside the main conversation, answered in the same process while the
 * main turn runs, without touching it.
 *
 * - `_xsec/session/side/ask` `{ sessionId, topicId, turnId, question, quote?, history, model?, thinking?,
 *   images? }` returns `{}` once the question is taken. `model` and `thinking` are the side chat's own
 *   (side-chat-model.ts); without them it follows the main conversation. `images` is `{ data, mimeType }[]`,
 *   which `history` entries may carry too. The answer comes as `_xsec/session/side/update` notifications:
 *   `{ sessionId, topicId, turnId, seq, event }` with `seq` from 1 and `event` one of
 *   `{ type: "text", delta }`, `{ type: "step", id, tool, target, status }` and
 *   `{ type: "end", status, text, model, error?, errorKind? }`, `model` being the one that answered. Every
 *   accepted question gets exactly one `end`, and nothing after it.
 * - `_xsec/session/side/cancel` `{ sessionId, topicId }` returns `{ cancelled }`.
 *
 * The engine keeps nothing: the client stores a topic's earlier turns and sends them as `history` each time.
 * Closing or switching the session cancels its side chats.
 */
import { type AgentTool, validateAgentToolArguments } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ImageContent, Message, Model, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { schemaDefinesProperty, toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { prompt, truncate } from "@oh-my-pi/pi-utils";
import { RequestError } from "@oh-my-pi/pi-utils/acp";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import { deobfuscateToolArguments } from "../secrets/message-transform";
import type { AgentSession } from "../session/agent-session";
import { approvalRestrictions, resolveApproval, resolveApprovalFromContext } from "../tools/approval";
import { createAcpTextRestorer, restoreAcpText } from "./acp-secret-stream";
import finalRoundReminder from "./side-chat-final-round.md" with { type: "text" };
import pathRefused from "./side-chat-path-refused.md" with { type: "text" };
import approvalRefused from "./side-chat-approval-refused.md" with { type: "text" };
import questionTemplate from "./side-chat-question.md" with { type: "text" };
import sideReminder from "./side-chat-reminder.md" with { type: "text" };
import toolUnavailableTemplate from "./side-chat-tool-unavailable.md" with { type: "text" };
import { type EphemeralToolLoop, SideRequestError } from "./side-chat-loop";
import { SIDE_CALL_PREFIX } from "./side-chat-ids";
import { prepareSideImages, type SideImages } from "./side-chat-images";
import { modelValue, resolveSideModel, type SideModelChoice } from "./side-chat-model";
import { refusesSideArguments } from "./side-chat-tools";
import { sideUsageNotification } from "./usage-request";

export const SIDE_ASK_METHOD = "_xsec/session/side/ask";
export const SIDE_CANCEL_METHOD = "_xsec/session/side/cancel";
export const SIDE_UPDATE_METHOD = "_xsec/session/side/update";

const MAX_ROUNDS = 8;
const MAX_ASKS_PER_SESSION = 3;
const STEP_TARGET_CHARS = 300;

/** Sends an ACP extension notification to the client. */
export type SideNotify = (method: string, params: { [key: string]: unknown }) => Promise<void>;

type EndStatus = "complete" | "cancelled" | "error";
type StepStatus = "running" | "done" | "refused" | "error";

type SideEvent =
	| { type: "text"; delta: string }
	| { type: "step"; id: string; tool: string; target: string; status: StepStatus }
	| { type: "end"; status: EndStatus; text: string; model: string; error?: string; errorKind?: "context_overflow" };

interface SideQuestion {
	question: string;
	quote?: string;
}

interface SideExchange extends SideQuestion {
	answer: string;
	images?: ImageContent[];
}

export interface SideAskRequest extends SideQuestion {
	sessionId: string;
	topicId: string;
	turnId: string;
	history: SideExchange[];
	model?: string;
	thinking?: string;
	images?: ImageContent[];
}

interface SideState {
	/** The question being answered, by topic. */
	asks: Map<string, SideTurn>;
	/** Tool calls made, by topic, for their ids. */
	calls: Map<string, number>;
}

const states = new WeakMap<AgentSession, SideState>();

function stateOf(session: AgentSession): SideState {
	let state = states.get(session);
	if (!state) {
		state = { asks: new Map(), calls: new Map() };
		states.set(session, state);
	}
	return state;
}

/** One question being answered: its events, in order, and the text sent so far. */
class SideTurn {
	readonly abort = new AbortController();
	#seq = 0;
	#text = "";
	#paragraph = false;
	#ended = false;
	#sent: Promise<void> = Promise.resolve();
	#restorer: ReturnType<typeof createAcpTextRestorer>;

	constructor(
		readonly session: AgentSession,
		readonly request: SideAskRequest,
		readonly notify: SideNotify,
		/** The model that answers, as ACP writes it. */
		readonly model: string,
	) {
		this.#restorer = createAcpTextRestorer(session);
	}

	/** Queues a notification behind the ones already sent; a failed delivery is logged. */
	send(method: string, params: { [key: string]: unknown }): void {
		this.#sent = this.#sent
			.then(() => this.notify(method, params))
			.catch(error => logger.warn("Side chat notification failed", { method, error: String(error) }));
	}

	#event(event: SideEvent): void {
		const { sessionId, topicId, turnId } = this.request;
		this.send(SIDE_UPDATE_METHOD, { sessionId, topicId, turnId, seq: ++this.#seq, event });
	}

	#emitText(restored: string): void {
		if (!restored) return;
		const delta = this.#paragraph ? `\n\n${restored}` : restored;
		this.#paragraph = false;
		this.#text += delta;
		this.#event({ type: "text", delta });
	}

	textDelta(delta: string): void {
		if (!this.#ended) this.#emitText(this.#restorer.push(delta));
	}

	roundEnd(): void {
		if (this.#ended) return;
		this.#emitText(this.#restorer.close());
		// Text of the next round starts its own paragraph.
		this.#paragraph = this.#text.length > 0;
	}

	step(id: string, tool: string, target: string, status: StepStatus): void {
		if (!this.#ended) this.#event({ type: "step", id, tool, target, status });
	}

	end(status: EndStatus, error?: string, errorKind?: "context_overflow"): void {
		if (this.#ended) return;
		this.#ended = true;
		this.#event({
			type: "end",
			status,
			text: this.#text,
			model: this.model,
			...(error === undefined ? {} : { error }),
			...(errorKind ? { errorKind } : {}),
		});
		const asks = stateOf(this.session).asks;
		if (asks.get(this.request.topicId) === this) asks.delete(this.request.topicId);
	}

	cancel(): void {
		this.abort.abort();
		this.end("cancelled");
	}
}

/** Takes a question and answers it in the background. */
export function askSide(session: AgentSession, request: SideAskRequest, notify: SideNotify): void {
	const { asks } = stateOf(session);
	const context = { method: SIDE_ASK_METHOD };
	if (session.isDisposed) throw RequestError.invalidParams(context, "the session is closed");
	if (!session.model) throw RequestError.invalidParams(context, "the session has no model");
	if (asks.has(request.topicId)) {
		throw RequestError.invalidParams(context, "this side chat is still answering its previous question");
	}
	if (asks.size >= MAX_ASKS_PER_SESSION) {
		throw RequestError.invalidParams(context, `at most ${MAX_ASKS_PER_SESSION} side chats can answer at once`);
	}
	// Without a model, a level or images of its own the question follows the main conversation, and fails if
	// that changes model before the answer ends. Otherwise it keeps the model it was prepared for.
	const ownModel =
		request.model !== undefined ||
		request.thinking !== undefined ||
		!!request.images?.length ||
		request.history.some(exchange => exchange.images?.length);
	let choice: SideModelChoice | undefined;
	try {
		if (ownModel) choice = resolveSideModel(session, request);
	} catch (error) {
		throw RequestError.invalidParams(context, errorText(error));
	}
	const model = choice?.model ?? session.model;
	const turn = new SideTurn(session, request, notify, modelValue(model));
	asks.set(request.topicId, turn);
	void answer(turn, model, choice);
}

/** Cancels the topic's question. False when it has none. */
export function cancelSide(session: AgentSession, topicId: string): boolean {
	const turn = states.get(session)?.asks.get(topicId);
	turn?.cancel();
	return turn !== undefined;
}

/** Cancels every question of the session, as it closes or moves to another conversation. */
export function cancelSideChats(session: AgentSession): void {
	// A cancelled turn leaves the map, which a Map's iteration allows.
	for (const turn of states.get(session)?.asks.values() ?? []) turn.cancel();
}

async function answer(turn: SideTurn, model: Model, choice: SideModelChoice | undefined): Promise<void> {
	const { session, request, abort } = turn;
	const report = (message: AssistantMessage, contextWindow: number | null | undefined) => {
		const notification = sideUsageNotification(request.sessionId, session, message, contextWindow);
		if (notification) turn.send(notification.method, notification.params);
	};
	const prepare = (images: ImageContent[] | undefined) =>
		prepareSideImages(session, model, images, abort.signal, reply => {
			const vision = session
				.getAvailableModels()
				.find(candidate => candidate.provider === reply.provider && candidate.id === reply.model);
			report(reply, vision?.contextWindow);
		});
	try {
		const asked = await prepare(request.images);
		const history: Message[] = [];
		for (const exchange of request.history) {
			history.push(...historyMessages(exchange, await prepare(exchange.images), model));
		}
		await session.runEphemeralTurn({
			promptText: renderQuestion(request, asked.descriptions),
			promptImages: asked.images.length > 0 ? asked.images : undefined,
			history,
			model: choice?.model,
			thinkingLevel: choice?.thinkingLevel,
			signal: abort.signal,
			toolLoop: sideToolLoop(turn),
			onUsage: message => report(message, model.contextWindow),
		});
		turn.end(abort.signal.aborted ? "cancelled" : "complete");
	} catch (error) {
		if (abort.signal.aborted) {
			turn.end("cancelled");
			return;
		}
		const overflow =
			error instanceof SideRequestError && AIError.isContextOverflow(error.response, model.contextWindow ?? 0);
		turn.end("error", restoreAcpText(session, errorText(error)), overflow ? "context_overflow" : undefined);
	}
}

function renderQuestion({ question, quote }: SideQuestion, imageDescriptions?: string[]): string {
	return prompt.render(questionTemplate, {
		question,
		quote,
		imageDescriptions: imageDescriptions?.length ? imageDescriptions : undefined,
	});
}

/** One of the topic's earlier turns as messages. Its answer carries no usage: it is not billed again. */
function historyMessages(exchange: SideExchange, images: SideImages, model: Model): Message[] {
	const question: Message = {
		role: "user",
		content: [{ type: "text", text: renderQuestion(exchange, images.descriptions) }, ...images.images],
		attribution: "agent",
		timestamp: Date.now(),
	};
	if (!exchange.answer) return [question];
	const answer: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text: exchange.answer }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
	return [question, answer];
}

function sideToolLoop(turn: SideTurn): EphemeralToolLoop {
	const { session } = turn;
	let tools: AgentTool[] | undefined;
	const executed = new Set<string>();
	const runTool = (call: ToolCall): Promise<ToolResultMessage> => {
		tools ??= session.sideChatTools?.(id => executed.add(id)) ?? [];
		return runSideTool(turn, tools, executed, call);
	};
	return {
		reminder: prompt.render(sideReminder, {}),
		streamingReply: message => session.runningToolCalls.streamingReply(message),
		prepareMessages: messages => session.runningToolCalls.complete(messages),
		maxRounds: MAX_ROUNDS,
		finalReminder: prompt.render(finalRoundReminder, {}),
		onTextDelta: delta => turn.textDelta(delta),
		onRoundEnd: () => turn.roundEnd(),
		runTool,
	};
}

/** What a step shows the user: the path read or searched, or the pattern searched for. */
function stepTarget(tool: string, args: Record<string, unknown>): string {
	const path = [args.path, args.paths]
		.flat()
		.filter(value => typeof value === "string")
		.join(" ");
	const pattern = typeof args.pattern === "string" ? args.pattern : "";
	const target = tool === "grep" && pattern ? [pattern, path].filter(Boolean).join(" ") : path || pattern;
	return truncate(target, STEP_TARGET_CHARS);
}

async function runSideTool(
	turn: SideTurn,
	tools: AgentTool[],
	executed: Set<string>,
	call: ToolCall,
): Promise<ToolResultMessage> {
	const { session, request, abort } = turn;
	const { calls } = stateOf(session);
	const count = (calls.get(request.topicId) ?? 0) + 1;
	calls.set(request.topicId, count);
	const id = `${SIDE_CALL_PREFIX}${request.topicId}:${count}`;
	const tool = tools.find(candidate => candidate.name === call.name || candidate.customWireName === call.name);
	const obfuscator = session.obfuscator;
	let args = obfuscator?.hasSecrets() ? deobfuscateToolArguments(obfuscator, call.arguments) : call.arguments;
	// The intent the harness asks every tool call for is not an argument, unless the tool declares it.
	if (tool && !schemaDefinesProperty(toolWireSchema(tool), INTENT_FIELD)) {
		const { [INTENT_FIELD]: _intent, ...rest } = args;
		args = rest;
	}
	const name = tool?.name ?? call.name;
	const target = stepTarget(name, args);
	const result = (content: ToolResultMessage["content"], isError: boolean): ToolResultMessage => ({
		role: "toolResult",
		// The model pairs results with the ids it chose.
		toolCallId: call.id,
		toolName: call.name,
		content,
		isError,
		timestamp: Date.now(),
	});
	const finish = (status: StepStatus, content: ToolResultMessage["content"]): ToolResultMessage => {
		turn.step(id, name, target, status);
		return result(content, status !== "done");
	};
	const refuse = (text: string) => finish("refused", [{ type: "text", text }]);

	turn.step(id, name, target, "running");
	if (!tool) return refuse(prompt.render(toolUnavailableTemplate, { tool: call.name }));
	let validated: Record<string, unknown>;
	try {
		validated = validateAgentToolArguments(tool, { ...call, id, arguments: args });
	} catch (error) {
		return finish("error", [{ type: "text", text: errorText(error) }]);
	}
	if (refusesSideArguments(validated)) return refuse(prompt.render(pathRefused, {}));
	// A side chat never asks for approval: a call that would is refused.
	const { approvalMode, userPolicies } = resolveApprovalFromContext({ settings: session.settings });
	const restrictions = approvalRestrictions(session.settings, session.sessionManager.getCwd());
	const approval = resolveApproval(tool, validated, approvalMode, userPolicies, undefined, restrictions);
	if (approval.policy !== "allow" || approval.tier !== "read") return refuse(prompt.render(approvalRefused, {}));
	try {
		const output = await tool.execute(id, validated, abort.signal);
		return finish(output.isError ? "error" : "done", output.content);
	} catch (error) {
		abort.signal.throwIfAborted();
		// A call that never reached the tool was blocked by the approval hook or another gate.
		return finish(executed.has(id) ? "error" : "refused", [{ type: "text", text: errorText(error) }]);
	} finally {
		executed.delete(id);
	}
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
