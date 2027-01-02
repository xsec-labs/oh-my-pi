/**
 * The read-only tool loop of a side turn (`AgentSession.runEphemeralTurn({ toolLoop })`).
 *
 * The side turn's request is built once: the main conversation as it stood when the question was asked. Each
 * round that asks for tools appends the model's own message, as the provider sent it (thinking and signatures
 * included), and the results, then asks again. After `maxRounds` rounds the model is told to answer and gets no
 * more tools.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type {
	AssistantMessage,
	AssistantMessageEventStream,
	Context,
	Message,
	ToolCall,
	ToolResultMessage,
} from "@oh-my-pi/pi-ai";

export interface EphemeralToolLoop {
	/** Replaces the "tools are NOT available" reminder of a plain side turn. */
	reminder: string;
	/** The streaming reply as the snapshot keeps it when it holds tool calls, else undefined. */
	streamingReply(message: AgentMessage | undefined): AssistantMessage | undefined;
	/** Completes the main conversation's snapshot, such as its tool calls that have no result yet. */
	prepareMessages(messages: AgentMessage[]): AgentMessage[];
	/** Rounds of tool calls before the model must answer. */
	maxRounds: number;
	/** Added to the request after the last round. */
	finalReminder: string;
	/** Text as the model wrote it, placeholders and all. */
	onTextDelta(delta: string): void;
	/** The model's reply of one round has ended. */
	onRoundEnd(): void;
	/** Runs one tool call and returns its result for the next request. Throws only when the turn is cancelled. */
	runTool(call: ToolCall): Promise<ToolResultMessage>;
}

/** A provider error, with the message that carries it: the caller tells a context overflow from other failures. */
export class SideRequestError extends Error {
	constructor(readonly response: AssistantMessage) {
		super(response.errorMessage || "Side request failed");
		this.name = "SideRequestError";
	}
}

export interface ToolLoopRequests {
	/** Sends one request; `final` is the request after the last round, which may not call tools. */
	stream(context: Context, final: boolean): AssistantMessageEventStream | Promise<AssistantMessageEventStream>;
	/** Masks the context, whose appended tool results hold the real values. */
	mask(context: Context): Context;
	/** Reports what one request cost. */
	report(message: AssistantMessage): void;
	/** Throws when the turn was cancelled or the session changed under it. */
	assertReady(): void;
}

/** Runs the loop over `context` and returns the model's last message, as the provider sent it. */
export async function runEphemeralToolLoop(
	loop: EphemeralToolLoop,
	context: Context,
	requests: ToolLoopRequests,
): Promise<AssistantMessage> {
	let next = context;
	for (let round = 0; ; round++) {
		const final = round >= loop.maxRounds;
		requests.assertReady();
		const message = await runRound(loop, next, final, requests);
		const calls = message.content.filter((block): block is ToolCall => block.type === "toolCall");
		if (calls.length === 0 || final) return message;

		const results: Message[] = [];
		for (const call of calls) {
			results.push(await loop.runTool(call));
			requests.assertReady();
		}
		const messages = [...next.messages, message, ...results];
		if (round + 1 >= loop.maxRounds) {
			messages.push({ role: "developer", content: loop.finalReminder, attribution: "agent", timestamp: Date.now() });
		}
		next = requests.mask({ ...next, messages });
	}
}

async function runRound(
	loop: EphemeralToolLoop,
	context: Context,
	final: boolean,
	requests: ToolLoopRequests,
): Promise<AssistantMessage> {
	const stream = await requests.stream(context, final);
	let streamed = false;
	for await (const event of stream) {
		if (event.type === "text_delta") {
			streamed = true;
			loop.onTextDelta(event.delta);
			continue;
		}
		if (event.type === "error") {
			requests.report(event.error);
			throw new SideRequestError(event.error);
		}
		if (event.type === "done") {
			const message: AssistantMessage = {
				...event.message,
				content: Array.isArray(event.message.content) ? event.message.content : [],
			};
			requests.report(message);
			// A provider that does not stream sends its text only in the final message.
			if (!streamed) {
				for (const block of message.content) if (block.type === "text") loop.onTextDelta(block.text);
			}
			loop.onRoundEnd();
			return message;
		}
	}
	throw new Error("Side request ended without a final message");
}
