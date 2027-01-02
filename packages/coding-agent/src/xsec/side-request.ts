/**
 * The `side_request` extension event, emitted before a side chat sends its request, so an extension that
 * rewrites what the main conversation sends (a context compression component) can do the same for the side
 * chat without the engine knowing about it. With no handler the request is sent as it is.
 *
 * Handlers run in turn. One that fails or times out fails the question, so a request never goes out half
 * prepared.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Extension, ExtensionContext } from "../extensibility/extensions/types";

export interface SideRequestEvent {
	type: "side_request";
	/** The main conversation the side chat reads. */
	sessionId: string;
	/**
	 * What the request is about to carry: the main conversation, then the side chat's reminder, earlier turns
	 * and question. They are copies, so nothing a handler does to them reaches the main conversation.
	 */
	messages: AgentMessage[];
}

export interface SideRequestEventResult {
	/** Sent in place of `messages`. */
	messages?: AgentMessage[];
	/** Added to the headers of every provider request of this question. */
	headers?: Record<string, string>;
}

type SideRequestHandler = (event: SideRequestEvent, ctx: ExtensionContext) => Promise<unknown>;

/** Runs the handlers for `ExtensionRunner.emitSideRequest`; `run` is the runner's own timed, error-reporting call. */
export async function runSideRequestHandlers(
	event: SideRequestEvent,
	extensions: readonly Extension[],
	run: (
		handler: SideRequestHandler,
		event: SideRequestEvent,
		ext: Extension,
		onFailure: (kind: "timeout" | "error", message: string) => undefined,
	) => Promise<unknown>,
): Promise<Required<SideRequestEventResult>> {
	// The session's own objects, so handlers get copies. One that cannot be cloned is passed as it is.
	let messages = event.messages.map(message => {
		try {
			return structuredClone(message);
		} catch {
			return message;
		}
	});
	let headers: Record<string, string> = {};
	for (const ext of extensions) {
		for (const handler of ext.handlers.get(event.type) ?? []) {
			let failure: string | undefined;
			const change = (await run(handler, { ...event, messages }, ext, (_kind, message) => {
				failure = message;
				return undefined;
			})) as SideRequestEventResult | undefined;
			if (failure !== undefined) throw new Error(`Extension ${ext.path} failed on ${event.type}: ${failure}`);
			messages = change?.messages ?? messages;
			headers = { ...headers, ...change?.headers };
		}
	}
	return { messages, headers };
}
