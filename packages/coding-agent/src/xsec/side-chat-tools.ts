/**
 * What a side chat's tools may do, and what its snapshot says about the main turn's running tools.
 *
 * A side chat gets its own `read`, `grep` and `glob` (`sdk.ts` builds them, wrapped like every tool, so the
 * host's approval hook sees each call). This module refuses, before that hook, everything that is not reading
 * local files or the session's own records.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { markPerCallContextMessage } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { truncateTailBytes } from "@oh-my-pi/pi-tui/tools/streaming-output";
import { formatDuration, prompt } from "@oh-my-pi/pi-utils";
import type { ExtensionRunner } from "../extensibility/extensions/runner";
import { ExtensionToolWrapper } from "../extensibility/extensions/wrapper";
import { extractUriScheme } from "../internal-urls/parse";
import type { AgentSessionEvent } from "../session/agent-session";
import type { Tool, ToolSession } from "../tools";
import { wrapToolWithMetaNotice } from "../tools/output-meta";
import runningToolTemplate from "./side-chat-running-tool.md" with { type: "text" };

const SIDE_TOOL_NAMES = ["read", "grep", "glob"] as const;
type SideToolName = (typeof SIDE_TOOL_NAMES)[number];

/** Builds a side chat's tools; `onExecute` learns the id of each call that really runs. */
export type SideChatToolFactory = (onExecute: (toolCallId: string) => void) => Tool[];

export interface SideChatToolHost {
	/** A tool session of its own, with its own conversation state. It is changed here. */
	toolSession: ToolSession;
	build(name: SideToolName, toolSession: ToolSession): Tool | null;
	runner: ExtensionRunner;
	/** The session whose conversation the side chat is about. */
	agentId: string;
	sessionId(): string | null;
}

/**
 * The read-only tools of a side chat: `read`, `grep` and `glob` with their own conversation state, wrapped like
 * every tool so the host's `tool_call` hook (its approval gate) sees each call. They read as the session itself
 * does, and start no other program: no language server, video or image decoder, PDF renderer or IDA
 * (`ToolSession.sideChat`).
 */
export function createSideChatTools(host: SideChatToolHost, onExecute: (toolCallId: string) => void): Tool[] {
	const { toolSession } = host;
	toolSession.sideChat = true;
	toolSession.enableLsp = false;
	toolSession.getSessionId = host.sessionId;
	toolSession.getAgentId = () => host.agentId;
	toolSession.isToolActive = name => (SIDE_TOOL_NAMES as readonly string[]).includes(name);
	const identity = { kind: "sub", id: "side-chat", name: "side-chat", depth: 0, parentId: host.agentId } as const;
	return SIDE_TOOL_NAMES.flatMap(name => {
		const tool = host.build(name, toolSession);
		if (!tool) return [];
		return [
			new ExtensionToolWrapper(recordExecution(wrapToolWithMetaNotice(tool), onExecute), host.runner, identity),
		];
	});
}

/** The URL schemes a side chat reads: this session's files and records, and the bundled docs. */
const LOCAL_SCHEMES: Record<string, true> = {
	artifact: true,
	history: true,
	local: true,
	skill: true,
	omp: true,
	agent: true,
	rule: true,
};

/** Every `scheme:/` inside a string. Two or more letters, so a Windows drive (`C:/`) is a path. */
const SCHEME_RE = /([a-z][a-z0-9+.-]+):(?=[\\/])/gi;
/** Where a path list splits, read's `;` and `,` lists and its whitespace recovery alike. */
const PATH_SEPARATORS_RE = /[;,\s]+/;
/** The quotes, `@` and stray `:` the tools strip before they read a path. */
const PATH_PREFIX_RE = /^["'`<([{@:]+/;

function refusesToken(token: string): boolean {
	const bare = token.replace(PATH_PREFIX_RE, "");
	if (/^www\./i.test(bare)) return true;
	// A UNC path reaches another machine.
	if (bare.startsWith("\\\\") || (process.platform === "win32" && bare.startsWith("//"))) return true;
	const opaque = extractUriScheme(bare);
	return opaque !== undefined && !Object.hasOwn(LOCAL_SCHEMES, opaque);
}

/**
 * Whether any query string in the value has a `q` parameter, parsed as `read` parses it: `?q=` asks a vision
 * model (another request) or runs SQL on a database, which can create files.
 */
function hasQueryParameter(value: string): boolean {
	for (let at = value.indexOf("?"); at !== -1; at = value.indexOf("?", at + 1)) {
		if (new URLSearchParams(value.slice(at + 1)).has("q")) return true;
	}
	return false;
}

/** The value as an internal URL handler may decode it; the value itself when it is not validly encoded. */
function percentDecoded(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

/** Whether one `path` argument reaches anything but local files and the session's own records. */
export function refusesSidePath(value: string): boolean {
	if (hasQueryParameter(value) || hasQueryParameter(percentDecoded(value))) return true;
	for (const match of value.matchAll(SCHEME_RE)) {
		if (!Object.hasOwn(LOCAL_SCHEMES, match[1]!.toLowerCase())) return true;
	}
	return value.split(PATH_SEPARATORS_RE).some(refusesToken);
}

/** Whether any path argument of a side chat call is refused. A grep pattern is text, not a path. */
export function refusesSideArguments(args: Record<string, unknown>): boolean {
	return [args.path, args.paths].flat().some(value => typeof value === "string" && refusesSidePath(value));
}

/** `tool`, telling `onExecute` when it really runs: a call an approval hook blocks never gets here. */
function recordExecution(tool: Tool, onExecute: (toolCallId: string) => void): Tool {
	const execute = tool.execute.bind(tool);
	tool.execute = (toolCallId, params, signal, onUpdate, context) => {
		onExecute(toolCallId);
		return execute(toolCallId, params, signal, onUpdate, context);
	};
	return tool;
}

/** The most of a running call's output the snapshot carries. */
const RUNNING_OUTPUT_BYTES = 4096;

interface RunningCall {
	startedAt: number;
	/** The latest partial result, read only when a side chat asks. */
	partial?: unknown;
	/** Set once the call ends, until its result is written into the history. */
	result?: { content: ToolResultMessage["content"]; isError: boolean };
}

function textOf(result: unknown): string {
	const content = (result as { content?: unknown } | undefined)?.content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block: { type?: string; text?: unknown }) => (block.type === "text" ? String(block.text ?? "") : ""))
		.join("");
}

/**
 * The main turn's tool calls that have no result in the history yet: those its streaming reply has finished
 * writing, and those that have started. The history gets results in call order, so a finished call can wait
 * there behind a running one.
 */
export class RunningToolCalls {
	#calls = new Map<string, RunningCall>();
	/** Calls of the streaming reply whose arguments are complete. */
	#written = new Set<string>();

	observe(event: AgentSessionEvent): void {
		switch (event.type) {
			case "message_update":
				if (event.assistantMessageEvent.type === "toolcall_end") {
					this.#written.add(event.assistantMessageEvent.toolCall.id);
				}
				break;
			case "tool_execution_start":
				this.#calls.set(event.toolCallId, { startedAt: Date.now() });
				break;
			case "tool_execution_update": {
				const call = this.#calls.get(event.toolCallId);
				if (call) call.partial = event.partialResult;
				break;
			}
			case "tool_execution_end": {
				const call = this.#calls.get(event.toolCallId);
				const content = (event.result as { content?: unknown } | undefined)?.content;
				if (call && Array.isArray(content)) {
					call.result = { content: content as ToolResultMessage["content"], isError: event.isError === true };
				}
				break;
			}
			case "message_end":
				if (event.message.role === "toolResult") this.#calls.delete(event.message.toolCallId);
				else if (event.message.role === "assistant") this.#written.clear();
				break;
			case "agent_end":
				this.#calls.clear();
				this.#written.clear();
				break;
		}
	}

	/**
	 * The streaming reply as a snapshot keeps it once it holds finished tool calls, else undefined. The approval
	 * gate waits before the reply ends, so the call the user is asked about is only here. Its blocks keep their
	 * order, as a provider requires of thinking beside tool calls; a call still being written is left out.
	 */
	streamingReply(message: AgentMessage | undefined): AssistantMessage | undefined {
		if (message?.role !== "assistant" || !Array.isArray(message.content)) return undefined;
		const finished = (block: AssistantMessage["content"][number]) =>
			block.type === "toolCall" && this.#written.has(block.id);
		if (!message.content.some(finished)) return undefined;
		const reply = {
			...message,
			content: message.content.filter(block => block.type !== "toolCall" || finished(block)),
		};
		markPerCallContextMessage(reply);
		return reply;
	}

	/**
	 * `messages` with a result for each tool call of the last assistant message that has none: the real one of a
	 * call that ended, else how long it has run and its output so far. Without it the model reads "No result
	 * provided". The given messages are not changed.
	 */
	complete(messages: AgentMessage[]): AgentMessage[] {
		const index = messages.findLastIndex(message => message.role === "assistant");
		const assistant = messages[index] as AssistantMessage | undefined;
		if (!assistant || assistant.stopReason === "aborted" || assistant.stopReason === "error") return messages;
		const calls = assistant.content.filter((block): block is ToolCall => block.type === "toolCall");
		const answered = new Set<string>();
		let end = index + 1;
		while (messages[end]?.role === "toolResult") end++;
		for (const message of messages.slice(index + 1)) {
			if (message.role === "toolResult") answered.add(message.toolCallId);
		}
		const missing = calls.filter(call => !answered.has(call.id)).map(call => this.#resultFor(call));
		if (missing.length === 0) return messages;
		return messages.toSpliced(end, 0, ...missing);
	}

	#resultFor(call: ToolCall): ToolResultMessage {
		const known = this.#calls.get(call.id);
		const content = known?.result?.content ?? [
			{
				type: "text" as const,
				text: prompt.render(runningToolTemplate, {
					running: known !== undefined,
					elapsed: known ? formatDuration(Date.now() - known.startedAt) : "",
					output: truncateTailBytes(textOf(known?.partial), RUNNING_OUTPUT_BYTES).text,
				}),
			},
		];
		const message: ToolResultMessage = {
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content,
			isError: known?.result?.isError ?? false,
			timestamp: Date.now(),
		};
		markPerCallContextMessage(message);
		return message;
	}
}
