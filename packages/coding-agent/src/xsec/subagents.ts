/**
 * Subagents for ACP hosts (xSec Desktop): the `_xsec/subagent/*` methods.
 *
 * A host opts in with `PI_ACP_SUBAGENTS=1`. One {@link SubagentHub} per ACP session then follows the
 * subagents of that session from the session's subagent bus and the agent registry, for as long as the
 * session is open, whether or not a parent turn is running:
 *
 * - `list` returns them, including those of earlier runs of a loaded session;
 * - `changed` notifications carry the ones that changed, at most every 250 ms;
 * - `watch` streams one subagent's transcript as ACP session updates, history first, then live;
 * - `message` continues the conversation with a subagent and `stop` aborts its run. Neither releases
 *   the agent, so a stopped one can be continued.
 *
 * The registry is shared by every session of the process, so each method acts only on agents of its
 * own session. Advisors are never listed or controlled.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core/types";
import type { AssistantMessage, AssistantMessageEvent } from "@oh-my-pi/pi-ai";
import { RequestError, type SessionNotification, type SessionUpdate } from "@oh-my-pi/pi-utils/acp";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { mapAgentSessionEventToAcpSessionUpdates } from "../modes/acp/acp-event-mapper";
import { AgentLifecycleManager, type PersistedSubagentReviverFactory } from "../registry/agent-lifecycle";
import { type AgentRef, AgentRegistry, type RegistryEvent } from "../registry/agent-registry";
import { ensurePersistedRoster, sessionFileBelongsToRoot } from "../registry/persisted-agents";
import { deobfuscateAgentMessages } from "../secrets/message-transform";
import type { SecretObfuscator } from "../secrets/obfuscator";
import type { AgentSession, AgentSessionEvent } from "../session/agent-session";
import { type AgentSessionHandle, isAgentViewSession, isLocalAgentSession } from "../session/agent-session-handle";
import type { PromptOptions } from "../session/agent-session-types";
import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import { type BlobStore, resolveImageDataSync } from "../session/blob-store";
import type { AuthStorage } from "../session/auth-storage";
import { loadSessionMessagesReadOnly } from "../session/session-loader";
import { createPersistedSubagentReviverFactory } from "../task/persisted-revive";
import { cfgTaskAgentIdleTtlMs } from "../task/settings";
import { SessionManager } from "../session/session-manager";
import {
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "../task/types";
import { EventBus } from "../utils/event-bus";
import { type AcpSecretOwner, restoreAcpSessionEvents, restoreAcpText } from "./acp-secret-stream";
import {
	QUEUED_SUBAGENT_CHANNEL,
	type QueuedSubagentFrame,
	stopSpawn,
	subagentsEnabled,
	XSEC_STOP_REASON,
} from "./subagent-control";

export const SUBAGENT_CHANGED_METHOD = "_xsec/subagent/changed";
export const SUBAGENT_UPDATE_METHOD = "_xsec/subagent/update";

/** `changed` notifications are sent at most this often. */
const CHANGED_INTERVAL_MS = 250;
/** Longest final report carried in an agent's `result`. */
const RESULT_MAX_CHARS = 16_000;

export type SubagentStatus = "queued" | "running" | "done" | "failed" | "stopped";

/**
 * Who wrote a `user_message_chunk` of a subagent's transcript: the task it was spawned with, the
 * host's user, another agent, or the harness (reminders and notices).
 */
export type SubagentMessageOrigin = "assignment" | "user" | "agent" | "system";

export interface SubagentInfo {
	id: string;
	name: string;
	agentType: string;
	parentToolCallId?: string;
	parentAgentId?: string;
	status: SubagentStatus;
	assignment?: string;
	/** Epoch milliseconds. */
	startedAt?: number;
	endedAt?: number;
	error?: string;
	/** What a running agent says it is doing; absent when it said nothing. */
	activity?: string;
	/** The tool a running agent is executing. */
	currentTool?: string;
	toolCount: number;
	contextTokens?: number;
	contextWindow?: number;
	model?: string;
	/** The agent's final report, cut when very long. */
	result?: string;
}

/** What a session hands the hub when it is created. */
export interface SubagentWiring {
	/** The bus the session was created with as `subagentEventBus`. */
	eventBus: EventBus;
	/** Revives agents restored from disk; without it they are read-only. */
	reviver?: PersistedSubagentReviverFactory;
	/** Idle time after which a revived agent is parked again; `<= 0` keeps it live. */
	idleTtlMs: number;
}

/** What the ACP connection does for a hub. */
interface SubagentHubHost {
	notify(method: string, params: Record<string, unknown>): Promise<void>;
	/** The connection's history replay, so a subagent's transcript reads like a loaded session's. */
	replay(
		message: AgentMessage,
		cwd: string,
		replayedToolCallIds: Set<string>,
		replayedToolCallArgs: Map<string, unknown>,
	): SessionNotification[];
	resolveImageData(data: string): string;
}

interface TrackedAgent {
	info: SubagentInfo;
	sessionFile?: string;
	/** Tool calls of earlier runs; each run's progress counts from zero. */
	priorToolCount: number;
	resultRead?: Promise<void>;
	/** Messages the host sent, to give their echo the host's `messageId`. */
	sent: Array<{ text: string; messageId: string }>;
}

interface Watch {
	id: string;
	agentId: string;
	seq: number;
	delivery: Promise<void>;
	/** History was sent; live sessions may be attached from now on. */
	ready: boolean;
	session?: AgentSessionHandle;
	unsubscribe?: () => void;
	secrets: AcpSecretOwner;
	/** Messages already sent, by {@link messageKey}. */
	seen: Set<string>;
	toolCallIds: Set<string>;
	toolArgs: Map<string, unknown>;
	finishedTools: Set<string>;
	/** The spawn's task was sent; later messages are not it. */
	assignmentSent: boolean;
	/** Host messages whose `messageId` an echo already used. */
	echoed: Set<string>;
	/** The assistant message being streamed. */
	live?: { key: string; messageId: string; progress: { textEmitted: boolean; thoughtEmitted: boolean } };
	closed: boolean;
}

const wirings = new WeakMap<AgentSession, SubagentWiring>();

export function registerSubagentWiring(session: AgentSession, wiring: SubagentWiring): void {
	wirings.set(session, wiring);
}

/** The bus a new ACP session follows its subagents on; undefined when the host did not ask. */
export function subagentHostBus(): EventBus | undefined {
	return subagentsEnabled() ? new EventBus() : undefined;
}

/** Registers a session created with the {@link subagentHostBus} bus; a no-op without one. */
export function wireSubagentHost(
	session: AgentSession,
	subagentEventBus: EventBus | undefined,
	eventBus: EventBus,
	host: { authStorage: AuthStorage; modelRegistry: ModelRegistry; baseOptions: { enableLsp?: boolean } },
	settings: Settings,
): void {
	if (!subagentEventBus) return;
	registerSubagentWiring(session, {
		eventBus: subagentEventBus,
		// Per session: the process-global reviver would be replaced by the next session's.
		reviver: createPersistedSubagentReviverFactory({
			session,
			authStorage: host.authStorage,
			modelRegistry: host.modelRegistry,
			settings,
			enableLsp: host.baseOptions.enableLsp ?? true,
			eventBus,
			subagentEventBus,
		}),
		idleTtlMs: Math.trunc(Number(cfgTaskAgentIdleTtlMs.get(settings)) || 0),
	});
}

/** The hub of an ACP session, when its host asked for subagents and the session was wired for them. */
export function createSubagentHub(
	sessionId: string,
	session: AgentSession,
	connection: { extNotification(method: string, params: Record<string, unknown>): Promise<void> },
	blobs: BlobStore,
	replay: SubagentHubHost["replay"],
): SubagentHub | undefined {
	const wiring = wirings.get(session);
	if (!wiring || !subagentsEnabled()) return undefined;
	return new SubagentHub(sessionId, session, wiring, {
		notify: (method, params) => connection.extNotification(method, params),
		replay,
		resolveImageData: data => resolveImageDataSync(blobs, data),
	});
}

function messageKey(message: AgentMessage): string {
	return message.role === "toolResult" ? `tool:${message.toolCallId}` : `${message.role}:${message.timestamp}`;
}

function messageText(message: AgentMessage): string {
	if (!("content" in message)) return "";
	if (typeof message.content === "string") return message.content;
	return message.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("");
}

/** The origin of a message replayed as a user message. The spawn's task is the caller's to tell apart. */
function originOf(message: AgentMessage): Exclude<SubagentMessageOrigin, "assignment"> {
	if (message.role === "user") return message.attribution === "agent" ? "agent" : "user";
	if (message.role === "custom" || message.role === "hookMessage") {
		// `irc:*` are the messages agents send each other.
		if (message.customType.startsWith("irc:")) return "agent";
		return message.attribution === "user" ? "user" : "system";
	}
	return "system";
}

/** How a run that left only its transcript ended. */
function statusFromTranscript(messages: AgentMessage[]): SubagentStatus {
	const last = messages.findLast((message): message is AssistantMessage => message.role === "assistant");
	if (!last) return "stopped";
	if (last.stopReason === "error") return "failed";
	if (last.stopReason === "stop") return "done";
	if (last.stopReason === "aborted") return "stopped";
	// A run that ends on a tool call finished if that call was its `yield`.
	const yielded = last.content.some(block => block.type === "toolCall" && block.name === "yield");
	return yielded ? "done" : "stopped";
}

export class SubagentHub {
	readonly #sessionId: string;
	readonly #session: AgentSession;
	readonly #wiring: SubagentWiring;
	readonly #host: SubagentHubHost;
	readonly #registry = AgentRegistry.global();
	readonly #agents = new Map<string, TrackedAgent>();
	readonly #watches = new Map<string, Watch>();
	/** In-flight and delivered `message` calls, by agent and message id. */
	readonly #messages = new Map<string, Promise<void>>();
	readonly #dirty = new Set<string>();
	readonly #lastSent = new Map<string, string>();
	readonly #unsubscribe: Array<() => void>;
	#flushTimer: NodeJS.Timeout | undefined;
	#flushing: Promise<void> = Promise.resolve();

	constructor(sessionId: string, session: AgentSession, wiring: SubagentWiring, host: SubagentHubHost) {
		this.#sessionId = sessionId;
		this.#session = session;
		this.#wiring = wiring;
		this.#host = host;
		this.#unsubscribe = [
			wiring.eventBus.on(QUEUED_SUBAGENT_CHANNEL, data => this.#onQueued(data as QueuedSubagentFrame)),
			wiring.eventBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, data =>
				this.#onLifecycle(data as SubagentLifecyclePayload & { error?: string }),
			),
			wiring.eventBus.on(TASK_SUBAGENT_PROGRESS_CHANNEL, data => this.#onProgress(data as SubagentProgressPayload)),
			this.#registry.onChange(event => this.#onRegistry(event)),
		];
	}

	dispose(): void {
		for (const unsubscribe of this.#unsubscribe) unsubscribe();
		clearTimeout(this.#flushTimer);
		this.#flushTimer = undefined;
		this.#dirty.clear();
		for (const watchId of this.#watches.keys()) this.unwatch(watchId);
	}

	async list(): Promise<SubagentInfo[]> {
		await this.#restore();
		for (const ref of this.#registry.list()) {
			if (!this.#agents.has(ref.id) && this.#owns(ref)) await this.#trackRef(ref);
		}
		const agents = [...this.#agents.values()];
		await Promise.all(agents.map(agent => agent.resultRead));
		return agents.map(agent => this.#snapshot(agent));
	}

	/** Starts streaming an agent's transcript. The updates follow the response that carries the id. */
	async watch(agentId: string): Promise<string> {
		const agent = await this.#resolve(agentId);
		const watch: Watch = {
			id: crypto.randomUUID(),
			agentId,
			seq: 0,
			delivery: Promise.resolve(),
			ready: false,
			secrets: { obfuscator: undefined },
			seen: new Set(),
			toolCallIds: new Set(),
			toolArgs: new Map(),
			finishedTools: new Set(),
			assignmentSent: false,
			echoed: new Set(),
			closed: false,
		};
		this.#watches.set(watch.id, watch);
		// After the response is written, so the host knows the watch id of the first update.
		setImmediate(() => {
			this.#startWatch(watch, agent).catch(error => {
				logger.warn("Subagent watch failed", { agentId, error: String(error) });
			});
		});
		return watch.id;
	}

	unwatch(watchId: string): void {
		const watch = this.#watches.get(watchId);
		if (!watch) return;
		watch.closed = true;
		watch.unsubscribe?.();
		this.#watches.delete(watchId);
	}

	/** Prompts the agent, reviving a parked one. A repeated `messageId` is delivered once. */
	async message(agentId: string, messageId: string, text: string): Promise<void> {
		const agent = await this.#resolve(agentId);
		const key = JSON.stringify([agentId, messageId]);
		let delivery = this.#messages.get(key);
		if (!delivery) {
			delivery = this.#send(agent, messageId, text);
			this.#messages.set(key, delivery);
			delivery.catch(() => this.#messages.delete(key));
		}
		await delivery;
	}

	/** Aborts the agent's run, queued or running. False when it has none. */
	async stop(agentId: string): Promise<boolean> {
		await this.#resolve(agentId);
		const spawned = stopSpawn(this.#wiring.eventBus, agentId);
		const ref = this.#ref(agentId);
		if (!ref?.session || ref.status !== "running") return spawned;
		await ref.session.abort({ reason: XSEC_STOP_REASON });
		return true;
	}

	/** Whether `ref` is a subagent of this session. */
	#owns(ref: AgentRef): boolean {
		if (ref.kind !== "sub") return false;
		const root = this.#session.sessionManager.getSessionFile();
		if (root && ref.sessionFile && ref.sessionFile !== root && sessionFileBelongsToRoot(ref.sessionFile, root)) {
			return true;
		}
		const mainId = this.#session.getAgentId();
		const visited = new Set<string>();
		for (let parent = ref.parentId; parent && !visited.has(parent); parent = this.#registry.get(parent)?.parentId) {
			if (parent === mainId) return true;
			visited.add(parent);
		}
		return false;
	}

	/** The registry ref of an agent, only when it is this session's: ids are unique per session only. */
	#ref(agentId: string): AgentRef | undefined {
		const ref = this.#registry.get(agentId);
		return ref && this.#owns(ref) ? ref : undefined;
	}

	async #restore(): Promise<void> {
		await ensurePersistedRoster(this.#registry, this.#session.sessionManager.getSessionFile());
	}

	async #resolve(agentId: string): Promise<TrackedAgent> {
		if (!this.#agents.has(agentId)) {
			await this.#restore();
			const ref = this.#ref(agentId);
			if (ref) await this.#trackRef(ref);
		}
		const agent = this.#agents.get(agentId);
		if (!agent) throw RequestError.resourceNotFound(`subagent ${agentId}`);
		return agent;
	}

	/** Tracks an agent the bus did not report: one restored from an earlier run of the session. */
	async #trackRef(ref: AgentRef): Promise<void> {
		let messages: AgentMessage[] = [];
		let task: string | undefined;
		let agentType: string | undefined;
		if (ref.sessionFile) {
			try {
				messages = await loadSessionMessagesReadOnly(ref.sessionFile);
				const init = (await SessionManager.peekSessionInit(ref.sessionFile))?.init;
				task = init?.task;
				agentType = init?.agent;
			} catch (error) {
				logger.warn("Failed to read a subagent transcript", { agentId: ref.id, error: String(error) });
			}
		}
		if (this.#agents.has(ref.id)) return;
		let status: SubagentStatus;
		if (ref.status === "running") status = "running";
		else if (ref.status === "aborted") status = "stopped";
		else status = statusFromTranscript(messages);
		const metrics = ref.history?.metrics;
		const agent: TrackedAgent = {
			info: {
				id: ref.id,
				name: ref.id,
				agentType: agentType ?? ref.displayName,
				parentAgentId: ref.parentId,
				status,
				assignment: this.#restoreText(task ?? ref.activity),
				startedAt: ref.createdAt,
				endedAt: status === "running" ? undefined : ref.lastActivity,
				toolCount: metrics?.tools ?? 0,
				contextTokens: metrics?.contextTokens,
				model: ref.history?.resolvedModel,
			},
			sessionFile: ref.sessionFile ?? undefined,
			priorToolCount: 0,
			sent: [],
		};
		this.#agents.set(ref.id, agent);
		if (status === "done" || status === "stopped") this.#readResult(agent);
	}

	#restoreText(text: string | undefined): string | undefined {
		return restoreAcpText(this.#session, text);
	}

	/** Reads `<id>.md`, the report the executor writes beside the transcript. */
	#readResult(agent: TrackedAgent): void {
		const sessionFile = agent.sessionFile;
		if (!sessionFile?.endsWith(".jsonl")) return;
		agent.resultRead = Bun.file(`${sessionFile.slice(0, -".jsonl".length)}.md`)
			.text()
			.then(
				text => {
					if (!text.trim()) return;
					const report = text.length > RESULT_MAX_CHARS ? `${text.slice(0, RESULT_MAX_CHARS)}…` : text;
					agent.info.result = this.#restoreText(report);
				},
				// No report: the run ended before writing one.
				() => {},
			);
	}

	#snapshot(agent: TrackedAgent): SubagentInfo {
		return { ...agent.info };
	}

	#track(id: string, agentType: string, status: SubagentStatus): TrackedAgent {
		let agent = this.#agents.get(id);
		if (!agent) {
			agent = {
				info: { id, name: id, agentType, status, toolCount: 0 },
				priorToolCount: 0,
				sent: [],
			};
			this.#agents.set(id, agent);
		}
		return agent;
	}

	#onQueued(frame: QueuedSubagentFrame): void {
		if (frame.state === "queued") {
			const agent = this.#track(frame.id, frame.agent, "queued");
			agent.info.parentToolCallId ??= frame.parentToolCallId;
			agent.info.parentAgentId ??= frame.parentAgentId;
			agent.info.assignment ??= this.#restoreText(frame.assignment);
		} else {
			// A run that started reports its own end.
			const agent = this.#agents.get(frame.id);
			if (agent?.info.status !== "queued") return;
			agent.info.status = frame.outcome === "completed" ? "done" : frame.outcome;
			agent.info.endedAt = Date.now();
			agent.info.error = this.#restoreText(frame.error);
		}
		this.#markDirty(frame.id);
	}

	#onLifecycle(payload: SubagentLifecyclePayload & { error?: string }): void {
		const agent = this.#track(payload.id, payload.agent, "running");
		const { info } = agent;
		agent.sessionFile = payload.sessionFile ?? agent.sessionFile;
		info.agentType = payload.agent;
		info.parentToolCallId ??= payload.parentToolCallId;
		info.parentAgentId ??= this.#ref(payload.id)?.parentId;
		if (payload.status === "started") {
			info.status = "running";
			info.startedAt ??= Date.now();
			info.endedAt = undefined;
			info.error = undefined;
			agent.priorToolCount = info.toolCount;
		} else {
			info.status = payload.status === "completed" ? "done" : payload.status === "failed" ? "failed" : "stopped";
			info.endedAt = Date.now();
			info.activity = undefined;
			info.currentTool = undefined;
			info.error = this.#restoreText(payload.error);
			if (info.status !== "failed") this.#readResult(agent);
		}
		this.#markDirty(payload.id);
		this.#syncWatches(payload.id);
	}

	#onProgress(payload: SubagentProgressPayload): void {
		const { progress } = payload;
		const agent = this.#track(progress.id, payload.agent, "running");
		const { info } = agent;
		info.toolCount = agent.priorToolCount + progress.toolCount;
		info.contextTokens = progress.contextTokens ?? info.contextTokens;
		info.contextWindow = progress.contextWindow ?? info.contextWindow;
		info.model = progress.resolvedModel ?? info.model;
		info.assignment ??= this.#restoreText(payload.assignment);
		if (info.status === "running") {
			info.activity = this.#restoreText(progress.lastIntent);
			info.currentTool = progress.currentTool;
		}
		this.#markDirty(progress.id);
		this.#syncWatches(progress.id);
	}

	#onRegistry(event: RegistryEvent): void {
		if (event.type === "removed") return;
		const { ref } = event;
		const agent = this.#agents.get(ref.id);
		if (!agent || !this.#owns(ref)) return;
		if (ref.status === "aborted" && agent.info.status !== "stopped") {
			agent.info.status = "stopped";
			agent.info.endedAt ??= Date.now();
			this.#markDirty(ref.id);
		}
		this.#syncWatches(ref.id);
	}

	#markDirty(agentId: string): void {
		this.#dirty.add(agentId);
		this.#flushTimer ??= setTimeout(() => {
			this.#flushTimer = undefined;
			this.#flushing = this.#flushing
				.then(() => this.#flush())
				.catch(error => logger.warn("Failed to send subagent changes", { error: String(error) }));
		}, CHANGED_INTERVAL_MS);
	}

	async #flush(): Promise<void> {
		const agents = [...this.#dirty].flatMap(id => this.#agents.get(id) ?? []);
		this.#dirty.clear();
		await Promise.all(agents.map(agent => agent.resultRead));
		const changed: SubagentInfo[] = [];
		for (const agent of agents) {
			const info = this.#snapshot(agent);
			const encoded = JSON.stringify(info);
			if (this.#lastSent.get(info.id) === encoded) continue;
			this.#lastSent.set(info.id, encoded);
			changed.push(info);
		}
		if (changed.length === 0) return;
		await this.#host.notify(SUBAGENT_CHANGED_METHOD, { sessionId: this.#sessionId, agents: changed });
	}

	async #liveSession(agentId: string): Promise<AgentSessionHandle> {
		const ref = this.#ref(agentId);
		if (!ref) throw RequestError.invalidRequest({ agentId }, "this subagent can no longer be continued");
		if (ref.session) return ref.session;
		if (ref.status !== "parked") {
			const reason = ref.status === "aborted" ? "this subagent was terminated" : "this subagent is not ready yet";
			throw RequestError.invalidRequest({ agentId }, reason);
		}
		const lifecycle = AgentLifecycleManager.global();
		if (!lifecycle.has(agentId, ref)) {
			const revive = await this.#wiring.reviver?.(ref);
			if (!revive) throw RequestError.invalidRequest({ agentId }, "this subagent's transcript is read-only");
			if (!lifecycle.has(agentId, ref)) {
				lifecycle.adopt(agentId, { idleTtlMs: this.#wiring.idleTtlMs, revive }, ref);
			}
		}
		return await lifecycle.ensureLive(agentId);
	}

	async #send(agent: TrackedAgent, messageId: string, text: string): Promise<void> {
		const agentId = agent.info.id;
		if (agent.info.status === "queued") {
			throw RequestError.invalidRequest({ agentId }, "this subagent has not started yet");
		}
		const session = await this.#liveSession(agentId);
		const sent = { text, messageId };
		agent.sent.push(sent);
		const options: PromptOptions = {
			streamingBehavior: "steer",
			expandPromptTemplates: false,
			runCommands: false,
			hostConversation: true,
		};
		const failed = (error: unknown) => {
			logger.warn("Subagent message failed", { agentId, error: String(error) });
		};
		// A prompt settles when its whole turn does; the call answers once the session admitted it.
		// A worker-homed session cannot call back, so its prompt is only sent.
		if (!isLocalAgentSession(session)) {
			void session.prompt(text, options).catch(failed);
			return;
		}
		const admitted = Promise.withResolvers<void>();
		const turn = session.prompt(text, { ...options, onPromptAdmitted: () => admitted.resolve() });
		turn.then(
			() => admitted.resolve(),
			error => {
				failed(error);
				admitted.reject(error);
			},
		);
		try {
			await admitted.promise;
		} catch (error) {
			agent.sent.splice(agent.sent.indexOf(sent), 1);
			throw error;
		}
	}

	async #startWatch(watch: Watch, agent: TrackedAgent): Promise<void> {
		if (watch.closed) return;
		const ref = this.#ref(watch.agentId);
		if (!ref?.session || !(await this.#attach(watch, ref.session))) {
			const sessionFile = ref?.sessionFile ?? agent.sessionFile;
			if (sessionFile) {
				try {
					const messages = await loadSessionMessagesReadOnly(sessionFile, true);
					if (watch.closed) return;
					this.#useSecrets(watch, undefined);
					const cwd = this.#session.sessionManager.getCwd();
					for (const message of messages) this.#sendMessage(watch, message, cwd);
				} catch (error) {
					logger.warn("Failed to read a subagent transcript", {
						agentId: watch.agentId,
						error: String(error),
					});
				}
			}
		}
		this.#push(watch, { historyDone: true });
		watch.ready = true;
		// A session may have started while the transcript was read.
		this.#syncWatch(watch);
	}

	#syncWatches(agentId: string): void {
		for (const watch of this.#watches.values()) {
			if (watch.agentId === agentId) this.#syncWatch(watch);
		}
	}

	/** Attaches the watch to the agent's current session: the first one, or a revived one. */
	#syncWatch(watch: Watch): void {
		if (!watch.ready) return;
		const session = this.#ref(watch.agentId)?.session;
		if (!session || session === watch.session) return;
		void this.#attach(watch, session).catch(error =>
			logger.warn("Failed to follow a subagent's session", { agentId: watch.agentId, error: String(error) }),
		);
	}

	#useSecrets(watch: Watch, session: AgentSessionHandle | undefined): void {
		const parent = this.#session;
		const own = session && isLocalAgentSession(session) ? session : undefined;
		// One owner per watch: the restorer holds the state of the block being streamed by owner.
		watch.secrets = {
			get obfuscator(): SecretObfuscator | undefined {
				return own?.obfuscator ?? parent.obfuscator;
			},
		};
	}

	/**
	 * Subscribes and sends what the session already holds, in one step, so nothing is lost or repeated.
	 * False when the session went away first, so nothing was sent.
	 */
	async #attach(watch: Watch, session: AgentSessionHandle): Promise<boolean> {
		watch.unsubscribe?.();
		watch.unsubscribe = undefined;
		watch.session = session;
		// A worker-homed session is a mirror that gets its transcript only while watched, some time
		// after the watch starts: watch it first, and read once the transcript is here.
		let release: (() => void) | undefined;
		if (!isLocalAgentSession(session) && isAgentViewSession(session)) {
			release = session.subscribe(() => {});
			try {
				// Answered by the worker after it has sent what the watch asked for.
				await session.settleInFlightMessagePersistence();
			} catch (error) {
				release();
				if (watch.session === session) watch.session = undefined;
				logger.warn("Failed to watch a subagent's session", { agentId: watch.agentId, error: String(error) });
				return false;
			}
			// Unwatched, or revived as another session, meanwhile.
			if (watch.closed || watch.session !== session) {
				release();
				return true;
			}
		}
		watch.live = undefined;
		this.#useSecrets(watch, session);
		const cwd = session.sessionManager.getCwd();
		watch.unsubscribe = session.subscribe(event => this.#onEvent(watch, event, cwd));
		// The whole transcript: what a compaction took from the model's context is still the user's to read.
		// A worker's peer handle has no transcript; the hub runs where the handle is a local or mirrored session.
		const written = isAgentViewSession(session)
			? session.buildTranscriptSessionContext({ collapseCompactedHistory: false, keepInFlightToolCalls: true })
					.messages
			: [];
		for (const message of written) this.#sendMessage(watch, message, cwd);
		// A message that has ended but is not written yet is only in the context's tail.
		const held = session.messages;
		let unwritten = held.length;
		while (unwritten > 0 && !watch.seen.has(messageKey(held[unwritten - 1]))) unwritten--;
		for (const message of held.slice(unwritten)) this.#sendMessage(watch, message, cwd);
		release?.();
		return true;
	}

	/** Sends a whole message, through the same conversion as a loaded session's history. */
	#sendMessage(watch: Watch, message: AgentMessage, cwd: string): void {
		const key = messageKey(message);
		if (watch.seen.has(key)) return;
		watch.seen.add(key);
		if (message.role === "toolResult") watch.finishedTools.add(message.toolCallId);
		const obfuscator = watch.secrets.obfuscator;
		let restored = message;
		if (obfuscator?.hasSecrets()) {
			restored = deobfuscateAgentMessages(obfuscator, [message])[0] ?? message;
			if (restored.role === "assistant") {
				const content = restored.content.map(block =>
					block.type === "thinking" ? { ...block, thinking: obfuscator.deobfuscate(block.thinking) } : block,
				);
				restored = { ...restored, content };
			}
		}
		const messageId = message.role === "user" ? this.#echoId(watch, messageText(restored)) : undefined;
		let origin: SubagentMessageOrigin = originOf(message);
		// The first prompt a parent agent gave is the task it spawned this agent with.
		if (message.role === "user" && origin === "agent" && !watch.assignmentSent) {
			watch.assignmentSent = true;
			origin = "assignment";
		}
		for (const { update } of this.#host.replay(restored, cwd, watch.toolCallIds, watch.toolArgs)) {
			if (update.sessionUpdate !== "user_message_chunk") this.#push(watch, update);
			else this.#push(watch, messageId ? { ...update, messageId } : update, origin);
		}
	}

	#echoId(watch: Watch, text: string): string | undefined {
		const sent = this.#agents
			.get(watch.agentId)
			?.sent.find(entry => entry.text === text && !watch.echoed.has(entry.messageId));
		if (sent) watch.echoed.add(sent.messageId);
		return sent?.messageId;
	}

	#startMessage(watch: Watch, key: string): void {
		watch.live = { key, messageId: crypto.randomUUID(), progress: { textEmitted: false, thoughtEmitted: false } };
	}

	#onEvent(watch: Watch, event: AgentSessionEvent, cwd: string): void {
		if (watch.closed) return;
		switch (event.type) {
			case "message_start": {
				if (event.message.role !== "assistant" || watch.seen.has(messageKey(event.message))) return;
				this.#startMessage(watch, messageKey(event.message));
				this.#map(watch, event, cwd);
				return;
			}
			case "message_update": {
				if (event.message.role !== "assistant") return;
				const key = messageKey(event.message);
				if (watch.seen.has(key)) return;
				if (watch.live?.key === key) {
					this.#map(watch, event, cwd);
					return;
				}
				// Attached in the middle of this message.
				this.#startMessage(watch, key);
				this.#catchUp(watch, event.message, event.assistantMessageEvent, cwd);
				return;
			}
			case "message_end": {
				const key = messageKey(event.message);
				if (watch.seen.has(key)) return;
				if (event.message.role === "assistant" && watch.live?.key === key) {
					this.#map(watch, event, cwd);
					watch.seen.add(key);
					watch.live = undefined;
				} else if (event.message.role === "toolResult" && watch.finishedTools.has(event.message.toolCallId)) {
					watch.seen.add(key);
				} else {
					this.#sendMessage(watch, event.message, cwd);
				}
				return;
			}
			case "tool_execution_start": {
				if (watch.toolCallIds.has(event.toolCallId)) return;
				watch.toolCallIds.add(event.toolCallId);
				watch.toolArgs.set(event.toolCallId, event.args);
				this.#map(watch, event, cwd);
				return;
			}
			case "tool_execution_update":
			case "tool_execution_end": {
				if (watch.finishedTools.has(event.toolCallId)) return;
				this.#map(watch, event, cwd);
				if (event.type === "tool_execution_end") watch.finishedTools.add(event.toolCallId);
				return;
			}
			case "todo_reminder":
			case "todo_auto_clear":
				this.#map(watch, event, cwd);
		}
	}

	/** Streams what a partly received message already holds, as the deltas that would have built it. */
	#catchUp(watch: Watch, partial: AssistantMessage, current: AssistantMessageEvent, cwd: string): void {
		const open = "contentIndex" in current && !current.type.endsWith("_end") ? current.contentIndex : -1;
		const emit = (assistantMessageEvent: AssistantMessageEvent) => {
			this.#map(watch, { type: "message_update", message: partial, assistantMessageEvent }, cwd);
		};
		for (const [contentIndex, block] of partial.content.entries()) {
			if (block.type === "text") {
				emit({ type: "text_start", contentIndex, partial });
				emit({ type: "text_delta", contentIndex, delta: block.text, partial });
				if (contentIndex !== open) emit({ type: "text_end", contentIndex, content: block.text, partial });
			} else if (block.type === "thinking") {
				emit({ type: "thinking_start", contentIndex, partial });
				emit({ type: "thinking_delta", contentIndex, delta: block.thinking, partial });
				if (contentIndex !== open) emit({ type: "thinking_end", contentIndex, content: block.thinking, partial });
			}
		}
	}

	#map(watch: Watch, event: AgentSessionEvent, cwd: string): void {
		for (const restored of restoreAcpSessionEvents(watch.secrets, event)) {
			const notifications = mapAgentSessionEventToAcpSessionUpdates(restored, this.#sessionId, {
				getMessageId: () => watch.live?.messageId,
				getMessageProgress: () => watch.live?.progress,
				getToolArgs: toolCallId => watch.toolArgs.get(toolCallId),
				cwd,
				resolveImageData: data => this.#host.resolveImageData(data),
			});
			for (const { update } of notifications) this.#push(watch, update);
		}
	}

	/** `origin` goes with every user message, and only those. */
	#push(watch: Watch, update: SessionUpdate | { historyDone: true }, origin?: SubagentMessageOrigin): void {
		const params = {
			sessionId: this.#sessionId,
			agentId: watch.agentId,
			watchId: watch.id,
			seq: ++watch.seq,
			update,
			...(origin && { origin }),
		};
		watch.delivery = watch.delivery
			.then(() => (watch.closed ? undefined : this.#host.notify(SUBAGENT_UPDATE_METHOD, params)))
			.catch(error => logger.warn("Failed to send a subagent update", { error: String(error) }));
	}
}
