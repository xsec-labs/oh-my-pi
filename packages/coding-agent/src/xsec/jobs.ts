/**
 * `_xsec/job/*`: an ACP host lists, reads and stops the background commands of a session, those its
 * subagents started included, and hears about changes. Only when the host sets `PI_ACP_JOBS`.
 */
import { $flag, logger, prompt } from "@oh-my-pi/pi-utils";
import { type AsyncJob, AsyncJobManager } from "../async/job-manager";
import { AgentRegistry } from "../registry/agent-registry";
import type { AgentSession } from "../session/agent-session";
import { isLocalAgentSession } from "../session/agent-session-handle";
import type { AsyncJobSnapshotItem } from "../session/agent-session-types";
import { restoreAcpText } from "./acp-secret-stream";
import stoppedNotice from "./job-stopped-notice.md" with { type: "text" };

const JOB_CHANGED_METHOD = "_xsec/job/changed";
/** Changes within this long of each other go out as one notification. */
const CHANGE_WINDOW_MS = 250;
const OUTPUT_LIMIT = 16_000;

export interface JobInfo {
	id: string;
	/** A `task` job is a subagent, which `_xsec/subagent/*` covers. */
	type: "bash" | "eval";
	status: AsyncJob["status"];
	/** The command line, or the job's label when it runs no process. */
	command: string;
	intent?: string;
	/** The subagent that started the job; absent for the session's own. */
	ownerAgentId?: string;
	/** Milliseconds since the epoch. */
	startedAt: number;
	endedAt?: number;
	exitCode?: number;
}

export interface JobOutput {
	output: string;
	/** Whether only the end of the output is here. */
	truncated: boolean;
	exitCode?: number;
}

interface JobsConnection {
	extNotification(method: string, params: Record<string, unknown>): Promise<void>;
}

export function createJobsHub(
	sessionId: string,
	session: AgentSession,
	connection: JobsConnection,
): JobsHub | undefined {
	const manager = session.asyncJobManager;
	if (!$flag("PI_ACP_JOBS") || !(manager instanceof AsyncJobManager)) return undefined;
	return new JobsHub(sessionId, session, manager, connection);
}

/** The jobs of one ACP session: its root's manager holds those of the whole agent tree, and no other session's. */
export class JobsHub {
	readonly #sessionId: string;
	readonly #session: AgentSession;
	readonly #manager: AsyncJobManager;
	readonly #connection: JobsConnection;
	readonly #unsubscribe: Array<() => void>;
	#timer: NodeJS.Timeout | undefined;
	/** The list last notified, serialized; a session starts with none. */
	#notified = "[]";

	constructor(sessionId: string, session: AgentSession, manager: AsyncJobManager, connection: JobsConnection) {
		this.#sessionId = sessionId;
		this.#session = session;
		this.#manager = manager;
		this.#connection = connection;
		const schedule = () => {
			this.#timer ??= setTimeout(() => this.#notify(), CHANGE_WINDOW_MS);
		};
		this.#unsubscribe = [manager.onJobListed(schedule), manager.onJobSettled(schedule)];
	}

	/** Running jobs and the settled ones the engine still retains, oldest first. */
	list(): JobInfo[] {
		const tree = this.#session.getAsyncJobTree({ recentLimit: Number.POSITIVE_INFINITY });
		if (!tree) return [];
		const jobs: JobInfo[] = [];
		for (const item of [...tree.running, ...tree.recent]) {
			if (item.type !== "task") jobs.push(this.#info(item, item.type));
		}
		return jobs.sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
	}

	/** The end of a job's output; undefined when the session has no such job. */
	output(jobId: string): JobOutput | undefined {
		const found = this.#find(jobId);
		if (!found) return undefined;
		const { inspection } = found;
		const output = restoreAcpText(this.#session, inspection.output ?? "");
		let tail = output.slice(-OUTPUT_LIMIT);
		// Do not start on the second half of a surrogate pair.
		if (/^[\udc00-\udfff]/.test(tail)) tail = tail.slice(1);
		return {
			output: tail,
			truncated: tail.length < output.length || inspection.artifactId !== undefined,
			...(inspection.exitCode !== undefined && { exitCode: inspection.exitCode }),
		};
	}

	/** Cancels a running job and tells the model the user did. False when there is none by that id. */
	stop(jobId: string): boolean {
		const job = this.#find(jobId)?.job;
		if (!job || !this.#manager.cancel(jobId, { ownerId: job.ownerId })) return false;
		this.#tellModel(job);
		this.#notify();
		return true;
	}

	dispose(): void {
		for (const unsubscribe of this.#unsubscribe) unsubscribe();
		clearTimeout(this.#timer);
	}

	/** A command job in this session's agent tree. */
	#find(jobId: string) {
		const inspection = this.#session.inspectAsyncJob(jobId);
		const job = this.#manager.getJob(jobId);
		return inspection && job && job.type !== "task" ? { inspection, job } : undefined;
	}

	#info(item: AsyncJobSnapshotItem, type: JobInfo["type"]): JobInfo {
		const ended = item.status !== "running";
		const exitCode = ended ? this.#session.inspectAsyncJob(item.id)?.exitCode : undefined;
		return {
			id: item.id,
			type,
			status: item.status,
			command: restoreAcpText(this.#session, item.command ?? item.label),
			...(item.intent !== undefined && { intent: restoreAcpText(this.#session, item.intent) }),
			...(item.ownerId !== undefined &&
				item.ownerId !== this.#session.getAgentId() && { ownerAgentId: item.ownerId }),
			startedAt: item.startTime,
			...(item.endTime !== undefined && { endedAt: item.endTime }),
			...(exitCode !== undefined && { exitCode }),
		};
	}

	/**
	 * Puts a hidden note in the context of the agent that started the job. It adds no model request: a turn
	 * running a tool takes it at the step that follows, anything else reads it with its next prompt. A note
	 * queued while the model writes its last words would get a reply of its own.
	 */
	#tellModel(job: AsyncJob): void {
		const owner = job.ownerId === undefined ? undefined : AgentRegistry.global().get(job.ownerId)?.session;
		// A subagent homed on a worker thread takes no message from here; the session's own agent hears of it.
		const target =
			job.ownerId !== this.#session.getAgentId() && owner && isLocalAgentSession(owner) ? owner : this.#session;
		void target
			.sendCustomMessage(
				{
					customType: "xsec-job-stopped",
					content: prompt.render(stoppedNotice, { id: job.id, command: job.label }),
					display: false,
					attribution: "agent",
				},
				{ deliverAs: target.agent.state.pendingToolCalls.size > 0 ? "aside" : "nextTurn" },
			)
			.catch(error => logger.warn("Failed to report a stopped job", { jobId: job.id, error: String(error) }));
	}

	#notify(): void {
		clearTimeout(this.#timer);
		this.#timer = undefined;
		const jobs = this.list();
		const serialized = JSON.stringify(jobs);
		if (serialized === this.#notified) return;
		this.#notified = serialized;
		void this.#connection
			.extNotification(JOB_CHANGED_METHOD, { sessionId: this.#sessionId, jobs })
			.catch(error => logger.warn("Failed to send a job update", { error: String(error) }));
	}
}
