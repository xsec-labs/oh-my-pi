/**
 * The seams through which an ACP host controls subagents (`xsec/subagents.ts`), kept apart from it
 * so the task tool, the executor and the session can use them without loading the host surface.
 *
 * - Stop: the host aborts a subagent's session with {@link XSEC_STOP_REASON}. The executor driving
 *   that session registers an {@link onHostStop} hook, so the run ends as stopped by the user
 *   instead of being prompted again for a result. The session stays alive and can be continued.
 * - Host messages: a message the host sends to a subagent is marked, so the turn it starts is a
 *   conversation with the user and its result is not delivered to the parent agent.
 * - Queued spawns: a spawn waiting for a permit has no registry ref and no session yet, so the
 *   task tool announces it on the session's subagent bus and keeps its stop handle here.
 */
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core/types";
import type { TaskToolDetails } from "@oh-my-pi/pi-tui/tools/task";
import { $flag } from "@oh-my-pi/pi-utils/env";
import type { EventBus } from "../utils/event-bus";

/** Abort reason of a stop the ACP host asked for; also what the parent agent is told. */
export const XSEC_STOP_REASON = "Stopped by the user";

/** Bus channel of {@link QueuedSubagentFrame}. */
export const QUEUED_SUBAGENT_CHANNEL = "xsec:subagent:queued";

/** Data only: the bus crosses worker threads. */
export type QueuedSubagentFrame =
	| {
			state: "queued";
			id: string;
			agent: string;
			assignment?: string;
			parentAgentId?: string;
			parentToolCallId?: string;
	  }
	| {
			/** The run settled. `outcome` matters only for a run that never reported that it started. */
			state: "ended";
			id: string;
			outcome: "completed" | "failed" | "stopped";
			error?: string;
	  };

/** The host's reason, when its stop is what aborted `signal`. */
export function hostAbortReason(signal: AbortSignal): string | undefined {
	return signal.reason instanceof Error && signal.reason.message === XSEC_STOP_REASON ? XSEC_STOP_REASON : undefined;
}

/** Whether the host asked to see and control subagents. */
export function subagentsEnabled(): boolean {
	return $flag("PI_ACP_SUBAGENTS");
}

const stopHooks = new WeakMap<object, Set<() => void>>();

/** Runs `hook` when the host stops `session`. Returns the removal. */
export function onHostStop(session: object, hook: () => void): () => void {
	let hooks = stopHooks.get(session);
	if (!hooks) {
		hooks = new Set();
		stopHooks.set(session, hooks);
	}
	hooks.add(hook);
	return () => hooks.delete(hook);
}

/** Called by the session on every abort; only the host's stop reaches the hooks. */
export function notifyHostStop(session: object, reason: unknown): void {
	if (reason !== XSEC_STOP_REASON) return;
	for (const hook of stopHooks.get(session) ?? []) hook();
}

/** Ties a run monitor to host stops of the session it currently drives. */
export class HostStopBinding {
	/** Whether a host stop ended this run. */
	stopped = false;
	#remove: (() => void) | undefined;
	readonly #live: () => boolean;
	readonly #stop: () => void;

	/** `live` says whether the run can still be stopped; `stop` ends it. */
	constructor(live: () => boolean, stop: () => void) {
		this.#live = live;
		this.#stop = stop;
	}

	/** Follows `session`, or none. */
	bind(session: object | null): void {
		this.#remove?.();
		this.#remove = session
			? onHostStop(session, () => {
					if (!this.#live()) return;
					this.stopped = true;
					this.#stop();
				})
			: undefined;
	}
}

const hostMessages = new WeakSet<AgentMessage>();

export function markHostMessage(message: AgentMessage): void {
	hostMessages.add(message);
}

type PromptQueued = (queued: readonly AgentMessage[]) => void;

/** A prompt's `onPromptQueued`, which also marks what a host message queued. */
export function hostPromptQueued(
	options: { hostConversation?: boolean; onPromptQueued?: PromptQueued } | undefined,
): PromptQueued | undefined {
	if (!options?.hostConversation) return options?.onPromptQueued;
	return queued => {
		for (const message of queued) markHostMessage(message);
		options.onPromptQueued?.(queued);
	};
}

/** Whether every message of a turn came from the host's `_xsec/subagent/message`. */
export function isHostConversation(records: readonly AgentMessage[]): boolean {
	return records.length > 0 && records.every(record => hostMessages.has(record));
}

/** The part of a `SpawnRun` that the host surface needs. */
export interface TrackedSpawn {
	readonly result: Promise<AgentToolResult<TaskToolDetails>>;
	stop(reason: string): void;
}

const spawnStops = new WeakMap<EventBus, Map<string, () => void>>();
const stoppedSpawns = new WeakSet<TrackedSpawn>();

/** The reason to tell the parent when the host stopped `run`. */
export function hostStopReason(run: TrackedSpawn): string | undefined {
	return stoppedSpawns.has(run) ? XSEC_STOP_REASON : undefined;
}

/** {@link trackSpawn} for one spawn of the task tool. */
export function trackTaskSpawn(
	session: { subagentEventBus?: EventBus; getAgentId?(): string | null },
	run: TrackedSpawn,
	spawn: {
		toolCallId: string;
		/** Absent for a spawn without a preassigned id, which is not tracked. */
		id: string | undefined;
		params: { agent?: string };
		defaultAgent: string;
		assignment: string;
	},
): void {
	if (!spawn.id) return;
	trackSpawn(
		session.subagentEventBus,
		{
			id: spawn.id,
			agent: spawn.params.agent?.trim() || spawn.defaultAgent,
			assignment: spawn.assignment,
			parentAgentId: session.getAgentId?.() ?? undefined,
			parentToolCallId: spawn.toolCallId,
		},
		run,
	);
}

/** Announces a spawn its owner adopted, which may still wait for a permit, and keeps its stop handle. */
export function trackSpawn(
	bus: EventBus | undefined,
	info: Omit<Extract<QueuedSubagentFrame, { state: "queued" }>, "state">,
	run: TrackedSpawn,
): void {
	if (!bus || !subagentsEnabled()) return;
	let stops = spawnStops.get(bus);
	if (!stops) {
		stops = new Map();
		spawnStops.set(bus, stops);
	}
	const stop = () => {
		stoppedSpawns.add(run);
		run.stop(XSEC_STOP_REASON);
	};
	stops.set(info.id, stop);
	bus.emit(QUEUED_SUBAGENT_CHANNEL, { ...info, state: "queued" } satisfies QueuedSubagentFrame);

	const end = (outcome: "completed" | "failed" | "stopped", error?: string) => {
		if (stops.get(info.id) === stop) stops.delete(info.id);
		bus.emit(QUEUED_SUBAGENT_CHANNEL, {
			state: "ended",
			id: info.id,
			outcome,
			error,
		} satisfies QueuedSubagentFrame);
	};
	void run.result.then(
		result => {
			const single = result.details?.results[0];
			if (single?.aborted) end("stopped", single.abortReason);
			else if (result.isError || !single || single.exitCode !== 0) {
				const text = result.content.find(part => part.type === "text")?.text;
				end("failed", single?.error ?? text);
			} else end("completed");
		},
		// `result` rejects only when the permit was never granted.
		() => end("stopped", hostStopReason(run)),
	);
}

/** Stops the unsettled spawn `id` of this thread's `bus`. False when there is none. */
export function stopSpawn(bus: EventBus, id: string): boolean {
	const stop = spawnStops.get(bus)?.get(id);
	stop?.();
	return stop !== undefined;
}
