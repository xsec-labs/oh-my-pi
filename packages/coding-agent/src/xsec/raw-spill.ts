/**
 * Raw output spill: the bytes a command wrote are kept in a file before any decoding or sanitizing, so
 * Desktop can later show the original text and check that it is unchanged (sha256).
 *
 * Layout: `<artifacts dir of the session>/raw/<artifact id>.bin`, the directory created with mode 0700 and the
 * file with 0600. Quotas are decided here, when a spill starts: per file, per session and across every
 * session under `rawSpill.totalRoot`. A spill that would exceed them is not written and the tool result says
 * `skipped: "quota"`; the command still runs.
 *
 * The native run writes the file itself (see {@link BashRawSpillOptions}). The PTY path writes through
 * {@link RawSpillWriter}, which receives the decoded PTY stream: its bytes are UTF-8 of that stream, not the raw
 * byte stream of the terminal.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { isEexist, isEnoent, logger } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import type { BashSessionTarget } from "../session/bash-runner";
import {
	cfgRawSpillEnabled,
	cfgRawSpillFileMaxBytes,
	cfgRawSpillSessionMaxBytes,
	cfgRawSpillTotalMaxBytes,
	cfgRawSpillTotalRoot,
} from "./settings";

/** Name of the directory, inside a session's artifacts directory, that holds the raw files. */
export const RAW_DIR_NAME = "raw";

/** Artifact ids are decimal sequence numbers; anything else is refused before a path is built from it. */
const RAW_ID_PATTERN = /^\d{1,12}$/u;

/** How long a total-usage scan of `rawSpill.totalRoot` is reused in this process. */
const TOTAL_SCAN_CACHE_MS = 10_000;

/** How deep under `rawSpill.totalRoot` a raw directory is looked for (session and subagent nesting). */
const TOTAL_SCAN_DEPTH = 8;

/**
 * How many times a plan reads its usage (its raw dir, and the total under `rawSpill.totalRoot`) while spills finish
 * during the reads. Usage that still moves after this many reads is not trusted, and the run does not spill.
 */
const TOTAL_SCAN_ATTEMPTS = 3;

/**
 * How long a timed-out or aborted native run may take to settle before its raw file is left unreported. A run
 * that settles within the bound reports its file together with the result.
 */
const RAW_SPILL_SETTLE_WAIT_MS = 2_000;

/** Where the command's raw output bytes go: a new file, created with mode 0600. */
export interface BashRawSpillOptions {
	path: string;
	/** Bytes kept; output past this is dropped and the report says so. */
	maxBytes: number;
}

/** What the raw output file holds once the run has ended. */
export interface BashRawSpillReport {
	path: string;
	bytes: number;
	sha256: string;
	truncated: boolean;
	complete: boolean;
	error?: string | null;
}

/** The artifact the spill belongs to: the path and sequence id `allocateOutputArtifact` returned. */
export interface RawSpillArtifact {
	path?: string;
	id?: string;
}

/** What a run should do about its raw bytes. */
export type RawSpillPlan =
	| { kind: "off" }
	| { kind: "quota" }
	| { kind: "error"; error: string }
	| { kind: "spill"; options: BashRawSpillOptions; root: string };

/**
 * The raw-file part of a tool result's `details`. `skipped` means no file was written; `path` and `sha256`
 * are set only when a file was written.
 */
export interface RawSpillDetails {
	path?: string;
	bytes?: number;
	sha256?: string;
	complete?: boolean;
	truncated?: boolean;
	skipped?: "quota" | "error";
	error?: string;
}

interface TotalScan {
	at: number;
	bytes: number;
	/** The size each spilled file had when this scan read it, by resolved path. */
	sizes: Map<string, number>;
}

const totalScans = new Map<string, TotalScan>();

/**
 * Counts the spills that finished under each root (noted or released). A total read that overlaps one may have seen a
 * file partly written: it is not cached (see {@link cachedTotalScan}), and the plan that uses it reads again.
 */
const totalEpochs = new Map<string, number>();

/**
 * Counts the session copies (see {@link forgetRawSpillTotals}). A total scan that overlaps a copy is not cached: the copy
 * adds raw files the scan may have missed.
 */
let rawCopyEpoch = 0;

/**
 * Counts the holds released in each session raw dir. A release moves a spill's bytes from its hold to the disk scan,
 * so a session read that overlaps one is repeated by {@link planRawSpill}.
 */
const sessionEpochs = new Map<string, number>();

function bumpEpoch(epochs: Map<string, number>, key: string): void {
	epochs.set(key, (epochs.get(key) ?? 0) + 1);
}

/**
 * Bytes that running spills may still write, by session raw dir and by total root (or raw dir when
 * no root is set). A plan takes its full budget here until {@link releaseRawSpill}, so runs planned
 * in parallel cannot overshoot the caps together. A running file's bytes are covered by its full hold,
 * so the disk scans leave them out ({@link runningBytesIn}); counting them as well would count them twice.
 */
const heldBySession = new Map<string, number>();
const heldByTotal = new Map<string, number>();
/** The raw files of running spills, by resolved path, with how many holds each has. */
const runningFiles = new Map<string, number>();
type RawSpillHold = {
	sessionKey: string;
	totalKey: string;
	root: string;
	bytes: number;
	file: string;
	options: BashRawSpillOptions;
};
const holds = new WeakMap<RawSpillPlan, RawSpillHold>();
/** The holds not yet dropped; a session move rekeys them (see beginRawSpillMove). */
const liveHolds = new Set<RawSpillHold>();
/**
 * Native runs that had not settled when their caller stopped waiting, by their spill options. Their hold is released
 * only once the run settles (see {@link releaseRawSpill}): the native writer can still write until then.
 */
const unsettledRuns = new WeakMap<BashRawSpillOptions, Promise<unknown>>();

function addHold(held: Map<string, number>, key: string, bytes: number): void {
	held.set(key, (held.get(key) ?? 0) + bytes);
}

function dropHold(held: Map<string, number>, key: string, bytes: number): void {
	const left = (held.get(key) ?? 0) - bytes;
	if (left > 0) held.set(key, left);
	else held.delete(key);
}

/**
 * Gives back a plan's budget hold. Call it once the run has ended; repeated calls do nothing. A native run that has
 * not settled yet keeps its hold until it settles, because its writer can still write to the file until then.
 */
export function releaseRawSpill(plan: RawSpillPlan): void {
	const hold = holds.get(plan);
	if (!hold) return;
	holds.delete(plan);
	const run = plan.kind === "spill" ? unsettledRuns.get(plan.options) : undefined;
	if (!run) {
		dropRawSpillHold(hold);
		return;
	}
	void run.then(
		() => dropRawSpillHold(hold),
		() => dropRawSpillHold(hold),
	);
}

function dropRawSpillHold(hold: RawSpillHold): void {
	liveHolds.delete(hold);
	dropHold(heldBySession, hold.sessionKey, hold.bytes);
	dropHold(heldByTotal, hold.totalKey, hold.bytes);
	dropHold(runningFiles, hold.file, 1);
	// The bytes move from the hold to the disk scan now: a usage read that began before this may have seen the
	// file partly written.
	bumpEpoch(sessionEpochs, hold.sessionKey);
	if (hold.root) bumpEpoch(totalEpochs, hold.root);
}

/**
 * Moves a hold to `file`, the new place of its spill: the budget follows the directory the spill is now in, and the path
 * and the running file follow the file. A session move or a merge that renamed a raw file calls it (see rekeyRawSpillMove).
 */
function moveHold(hold: RawSpillHold, file: string): void {
	const oldKey = hold.sessionKey;
	const newKey = path.dirname(file);
	const oldFile = hold.file;
	dropHold(heldBySession, oldKey, hold.bytes);
	addHold(heldBySession, newKey, hold.bytes);
	if (hold.totalKey === oldKey) {
		dropHold(heldByTotal, oldKey, hold.bytes);
		addHold(heldByTotal, newKey, hold.bytes);
		hold.totalKey = newKey;
	}
	dropHold(runningFiles, oldFile, 1);
	addHold(runningFiles, file, 1);
	hold.sessionKey = newKey;
	hold.file = file;
	hold.options.path = file;
	bumpEpoch(sessionEpochs, oldKey);
	bumpEpoch(sessionEpochs, newKey);
	if (hold.root) bumpEpoch(totalEpochs, hold.root);
}

/**
 * Follows a move of a file or a directory from `from` to `to`: each live hold whose file is `from`, or lies under it,
 * moves to the same place under `to`, but only once that file is there. A hold whose file did not move stays where it was.
 * A merge calls it after each move, so a running spill that the merge renames keeps its path and its budget.
 */
export function rekeyRawSpillMove(from: string, to: string): void {
	const fromPath = path.resolve(from);
	const toPath = path.resolve(to);
	let moved = false;
	for (const hold of liveHolds) {
		let file: string;
		if (hold.file === fromPath) file = toPath;
		else if (hold.file.startsWith(fromPath + path.sep)) file = toPath + hold.file.slice(fromPath.length);
		else continue;
		if (!fs.existsSync(file)) continue;
		moveHold(hold, file);
		moved = true;
	}
	if (moved) forgetRawSpillTotals();
}

/**
 * Whether a path inside an artifacts directory belongs to the raw files (kept out of session exports).
 * The directory name is compared case-insensitively: on case-insensitive file systems `RAW/` is `raw/`,
 * and the Desktop export filter (`isRawSpillMember` in sessionshare/redact.go) matches it the same way.
 */
export function isRawSpillMember(relative: string): boolean {
	return relative
		.split("/")
		.slice(0, -1)
		.some(part => part.toLowerCase() === RAW_DIR_NAME);
}

/** Decides whether a run spills, and where: the quotas are checked here, before the command starts. */
export async function planRawSpill(settings: Settings, artifact: RawSpillArtifact): Promise<RawSpillPlan> {
	if (!cfgRawSpillEnabled.get(settings)) return { kind: "off" };
	if (!artifact.path || artifact.id === undefined) return { kind: "off" };
	if (!RAW_ID_PATTERN.test(artifact.id)) return { kind: "error", error: "artifact id is not a sequence number" };

	const rawDir = path.join(path.dirname(artifact.path), RAW_DIR_NAME);
	try {
		await fs.promises.mkdir(rawDir, { recursive: true, mode: 0o700 });
	} catch (err) {
		return { kind: "error", error: errorMessage(err) };
	}

	const root = cfgRawSpillTotalRoot.get(settings);
	const sessionKey = rawDir;
	const totalKey = root || rawDir;
	let usage: { sessionUsed: number; totalUsed: number } | undefined;
	for (let attempt = 0; attempt < TOTAL_SCAN_ATTEMPTS && !usage; attempt++) {
		const sessionEpoch = sessionEpochs.get(sessionKey) ?? 0;
		const totalEpoch = root ? (totalEpochs.get(root) ?? 0) : 0;
		// A running spill's bytes are in its full hold, so the scans leave them out (see runningBytesIn).
		const sessionSizes = new Map<string, number>();
		const sessionUsed = (await sumSpilledFiles(rawDir, sessionSizes)) - runningBytesIn(sessionSizes);
		const totalScan = root ? await cachedTotalScan(root) : undefined;
		if (root && !totalScan) break;
		const totalUsed = totalScan ? totalScan.bytes - runningBytesIn(totalScan.sizes) : sessionUsed;
		// Checked with no await before the hold below: a spill that finished during the reads has bumped an epoch,
		// so its partly written size is not budgeted from.
		if (
			(sessionEpochs.get(sessionKey) ?? 0) === sessionEpoch &&
			(root ? (totalEpochs.get(root) ?? 0) : 0) === totalEpoch
		) {
			usage = { sessionUsed, totalUsed };
		}
	}
	if (!usage) {
		return { kind: "error", error: "rawSpill usage kept changing during its scan; raw output not kept" };
	}
	const { sessionUsed, totalUsed } = usage;
	// The holds are read and this plan's hold is taken below with no await in between, so a plan
	// that is planned in parallel either sees this hold or was planned before it.
	const budget = Math.min(
		cfgRawSpillFileMaxBytes.get(settings),
		cfgRawSpillSessionMaxBytes.get(settings) - sessionUsed - (heldBySession.get(sessionKey) ?? 0),
		cfgRawSpillTotalMaxBytes.get(settings) - totalUsed - (heldByTotal.get(totalKey) ?? 0),
	);
	if (!Number.isSafeInteger(budget)) return { kind: "error", error: "rawSpill cap is not an integer" };
	if (budget <= 0) return { kind: "quota" };

	const spillPath = path.join(rawDir, `${artifact.id}.bin`);
	const options: BashRawSpillOptions = { path: spillPath, maxBytes: budget };
	const plan: RawSpillPlan = {
		kind: "spill",
		options,
		root,
	};
	addHold(heldBySession, sessionKey, budget);
	addHold(heldByTotal, totalKey, budget);
	const file = path.resolve(spillPath);
	addHold(runningFiles, file, 1);
	const hold: RawSpillHold = { sessionKey, totalKey, root, bytes: budget, file, options };
	holds.set(plan, hold);
	liveHolds.add(hold);
	return plan;
}

/**
 * Spill files live at `<session>/raw/<n>.bin`. The details carry that path relative to the session folder, so Desktop
 * joins it with the folder it finds for the session: a moved session keeps its raw output.
 */
function rawSpillSessionPath(file: string): string {
	const sessionDir = path.dirname(path.dirname(file));
	return path.relative(sessionDir, file).split(path.sep).join("/");
}

/**
 * The `details.rawSpill` value for a run, or `undefined` when the run has nothing to report. The path is the plan's current
 * one, so a move that happened after the report still gives the file's place now (see beginRawSpillMove).
 */
export function rawSpillDetails(
	plan: RawSpillPlan,
	report: BashRawSpillReport | undefined,
): RawSpillDetails | undefined {
	switch (plan.kind) {
		case "off":
			return undefined;
		case "quota":
			return { skipped: "quota" };
		case "error":
			return { skipped: "error", error: plan.error };
		case "spill":
			if (!report) return undefined;
			return {
				path: rawSpillSessionPath(plan.options.path),
				bytes: report.bytes,
				sha256: report.sha256,
				complete: report.complete,
				truncated: report.truncated,
				...(report.error ? { error: report.error } : {}),
			};
	}
}

/**
 * Adds the bytes a finished spill wrote to this process's view of the total, so the next budget sees them. A scan
 * that already read this file counted its partial size, so only the bytes written after that are added.
 */
export function noteRawSpillWritten(plan: RawSpillPlan, report: BashRawSpillReport | undefined): void {
	if (plan.kind !== "spill" || !report || !plan.root) return;
	bumpEpoch(totalEpochs, plan.root);
	const scan = totalScans.get(plan.root);
	if (!scan) return;
	// The plan's path follows a session move (see beginRawSpillMove); the report may still carry the path the run started with.
	const file = path.resolve(plan.options.path);
	scan.bytes += report.bytes - (scan.sizes.get(file) ?? 0);
	scan.sizes.set(file, report.bytes);
}

/**
 * Removes the file of a run that settled after its tool call had returned. The result went out without it, so
 * nothing refers to it: it is deleted, and the budget never counts it.
 */
async function discardLateRawSpill(plan: RawSpillPlan): Promise<void> {
	if (plan.kind !== "spill") return;
	// The plan's path follows a session move (see beginRawSpillMove); a native run's report still carries the path it started with.
	const file = path.resolve(plan.options.path);
	await fs.promises.rm(file, { force: true }).catch(() => undefined);
	bumpEpoch(sessionEpochs, path.dirname(plan.options.path));
	if (!plan.root) return;
	bumpEpoch(totalEpochs, plan.root);
	const scan = totalScans.get(plan.root);
	if (!scan) return;
	scan.bytes -= scan.sizes.get(file) ?? 0;
	scan.sizes.delete(file);
}

/**
 * Writes the PTY stream of one run to its raw file. Chunks past `maxBytes` are dropped and make the report
 * `truncated`. Failures are recorded, never thrown: the command runs either way.
 */
export class RawSpillWriter {
	readonly #options: BashRawSpillOptions;
	readonly #hash = new Bun.CryptoHasher("sha256");
	#fd: number | undefined;
	#bytes = 0;
	#truncated = false;
	#error: string | undefined;

	constructor(options: BashRawSpillOptions) {
		this.#options = options;
		try {
			this.#fd = fs.openSync(options.path, "wx", 0o600);
		} catch (err) {
			this.#error = errorMessage(err);
		}
	}

	write(chunk: string): void {
		if (this.#fd === undefined) return;
		const data = Buffer.from(chunk, "utf8");
		const keep = Math.max(0, Math.min(data.length, this.#options.maxBytes - this.#bytes));
		if (keep < data.length) this.#truncated = true;
		if (keep === 0) return;
		const part = data.subarray(0, keep);
		try {
			let offset = 0;
			while (offset < part.length) {
				const written = fs.writeSync(this.#fd, part, offset, part.length - offset);
				// Counted per write: bytes a failed write already put on disk still belong in the size and the sha256.
				this.#hash.update(part.subarray(offset, offset + written));
				this.#bytes += written;
				offset += written;
			}
		} catch (err) {
			this.#error = errorMessage(err);
			this.#closeFd();
		}
	}

	/**
	 * `stopped` is set when the run timed out, was cancelled or never started its output: such a capture is
	 * never complete, even when every chunk it got fit within the budget.
	 */
	close(options: { stopped?: boolean } = {}): BashRawSpillReport {
		this.#closeFd();
		return {
			path: this.#options.path,
			bytes: this.#bytes,
			sha256: this.#hash.digest("hex"),
			truncated: this.#truncated,
			complete: !options.stopped && this.#error === undefined && !this.#truncated,
			error: this.#error ?? null,
		};
	}

	#closeFd(): void {
		if (this.#fd === undefined) return;
		try {
			fs.closeSync(this.#fd);
		} catch {
			// The descriptor is gone either way; the report already has the bytes that were written.
		}
		this.#fd = undefined;
	}
}

/**
 * The raw-spill state of one run: its plan (and budget hold), the report the run gave back, and the release.
 * A run spreads {@link RawSpillCapture.executeOptions} into its options, calls {@link RawSpillCapture.release}
 * once it has ended, and reads the tool result's `details.rawSpill` from {@link RawSpillCapture.details}.
 */
export class RawSpillCapture {
	#plan: RawSpillPlan = { kind: "off" };
	#report: BashRawSpillReport | undefined;

	/**
	 * Plans the run's spill. `artifact` may be a function, for a user-shell run that first resolves its session (it is called only when
	 * spilling is on);
	 * without an artifact the run does not spill. The bash runner passes one only for the user-shell PTY path,
	 * the only path that keeps raw bytes in phase 1 (owner decision, plan §8). The budget hold stays until
	 * {@link RawSpillCapture.release}. A planning failure is reported as `skipped: "error"`; the command runs either way.
	 */
	async plan(
		settings: Settings,
		artifact: RawSpillArtifact | (() => Promise<RawSpillArtifact>) | undefined,
	): Promise<void> {
		if (artifact === undefined || !cfgRawSpillEnabled.get(settings)) {
			this.#plan = { kind: "off" };
			return;
		}
		try {
			const resolved = typeof artifact === "function" ? await artifact() : artifact;
			this.#plan = await planRawSpill(settings, resolved);
		} catch (err) {
			this.#plan = { kind: "error", error: errorMessage(err) };
		}
	}

	/** The run options that carry the spill. Read them after {@link RawSpillCapture.plan}. */
	get executeOptions(): {
		rawSpill: BashRawSpillOptions | undefined;
		onRawSpill: (report: BashRawSpillReport, late?: boolean) => void;
	} {
		const plan = this.#plan;
		return {
			rawSpill: plan.kind === "spill" ? plan.options : undefined,
			onRawSpill: (report, late) => {
				if (late) {
					void discardLateRawSpill(plan);
					return;
				}
				this.#report = report;
				noteRawSpillWritten(plan, report);
			},
		};
	}

	/** The `details.rawSpill` value for the result, or `undefined` when there is nothing to report. */
	details(): RawSpillDetails | undefined {
		return rawSpillDetails(this.#plan, this.#report);
	}

	/** Gives back the budget hold. Call it once the run has ended; calling it again does nothing. */
	release(): void {
		releaseRawSpill(this.#plan);
	}
}

/**
 * Closes a PTY run's raw file once the run has settled, and reports it. A run that timed out, was cancelled, or
 * failed to start did not reach its natural end, so its file is never complete.
 *
 * A PTY run whose output drain was given up on (`drainAbandoned`: a disowned descendant kept the slave open, so the
 * tail of the output may be missing) is stopped the same way, so its file is never complete.
 */
export async function settleSpilledRun<T extends { timedOut?: boolean; cancelled?: boolean; drainAbandoned?: boolean }>(
	spill: RawSpillWriter | undefined,
	onRawSpill: ((report: BashRawSpillReport) => void) | undefined,
	started: Promise<T>,
): Promise<T> {
	const finish = (stopped: boolean): void => {
		const report = spill?.close({ stopped });
		if (report) onRawSpill?.(report);
	};
	const result = await started.catch((error: unknown) => {
		finish(true);
		throw error;
	});
	finish(result.timedOut === true || result.cancelled === true || result.drainAbandoned === true);
	return result;
}

/**
 * Reports a native run's raw file when the run settles. After a timeout or abort the caller may already have
 * returned, so the report can arrive after the result: `late` says so, and the caller then drops the file
 * (see {@link discardLateRawSpill}). The caller calls the returned `markReturned` once its result is final: a report
 * that settles after that call is late.
 */
export function reportRawSpillWhenSettled(
	run: Promise<{ rawSpill?: BashRawSpillReport }>,
	onRawSpill: ((report: BashRawSpillReport, late?: boolean) => void) | undefined,
): () => void {
	let returned = false;
	void run.then(
		result => {
			if (result.rawSpill) onRawSpill?.(result.rawSpill, returned);
		},
		() => undefined,
	);
	return () => {
		returned = true;
	};
}

/**
 * Before a timed-out or aborted native run returns, gives the run a short time to settle, so its raw file is
 * reported together with the result. A run still unsettled after the bound returns without its file; the file
 * stays on disk, and its budget hold stays until the run settles ({@link releaseRawSpill}).
 */
export async function waitForRawSpillSettle(
	run: Promise<unknown>,
	rawSpill: BashRawSpillOptions | undefined,
): Promise<void> {
	if (!rawSpill) return;
	const bound = Promise.withResolvers<void>();
	const timer = setTimeout(bound.resolve, RAW_SPILL_SETTLE_WAIT_MS);
	const settled = run.then(
		() => true,
		() => true,
	);
	const inTime = await Promise.race([settled, bound.promise.then(() => false)]);
	clearTimeout(timer);
	if (!inTime) unsettledRuns.set(rawSpill, run);
}

/**
 * The artifact a user-shell PTY run spills into: its own session's. A transition can end that session while the
 * run is starting, and the file must still go to the session the run started in.
 */
export async function userShellSpillArtifact(target: BashSessionTarget): Promise<RawSpillArtifact> {
	// The destination may not be set yet while the user_bash hook is still pending; then wait for the
	// transition to resolve it, as the other paths do.
	const destination = target.destination ?? (await target.pending);
	return (await destination?.manager.allocateArtifactPath("bash")) ?? {};
}

/** The id a top-level raw file name (`<id>.bin`) carries, or `undefined` for any other name. */
export function rawSpillFileId(name: string): number | undefined {
	const match = /^(\d{1,12})\.bin$/u.exec(name);
	return match ? Number(match[1]) : undefined;
}

/**
 * Points every details object under `value` (a session's entries) that names a raw file in `renames` at the file's new
 * name, so an entry keeps referring to its own original after a merge renamed that file. Returns whether anything changed.
 */
export function rewriteRawSpillPaths(value: unknown, renames: ReadonlyMap<string, string>): boolean {
	if (renames.size === 0) return false;
	let changed = false;
	const seen = new WeakSet<object>();
	const visit = (node: unknown): void => {
		if (typeof node !== "object" || node === null || seen.has(node) || ArrayBuffer.isView(node)) return;
		seen.add(node);
		const spill = (node as { rawSpill?: unknown }).rawSpill;
		if (typeof spill === "object" && spill !== null) {
			const spilled = spill as { path?: unknown };
			const renamed = typeof spilled.path === "string" ? renames.get(spilled.path) : undefined;
			if (renamed !== undefined) {
				spilled.path = renamed;
				changed = true;
			}
		}
		for (const child of Object.values(node)) visit(child);
	};
	visit(value);
	return changed;
}

/**
 * The largest raw file id in a session's artifacts directory, or -1 when there is none. Raw files draw their ids
 * from the artifact sequence, so a resumed session must skip them even when their artifact log is gone.
 */
export async function highestRawSpillId(artifactsDir: string): Promise<number> {
	let max = -1;
	for (const entry of await readDirectory(path.join(artifactsDir, RAW_DIR_NAME))) {
		const id = rawSpillFileId(entry.name);
		if (id !== undefined) max = Math.max(max, id);
	}
	return max;
}

/**
 * The largest raw file id that a live spill in `rawDir` holds, or -1. A spill holds its id from the moment it is planned,
 * so its file may not exist yet: a file moved into `rawDir` must not take that id either.
 */
export function highestHeldRawSpillId(rawDir: string): number {
	const dir = path.resolve(rawDir);
	let max = -1;
	for (const hold of liveHolds) {
		if (path.dirname(hold.file) !== dir) continue;
		const id = rawSpillFileId(path.basename(hold.file));
		if (id !== undefined) max = Math.max(max, id);
	}
	return max;
}

/**
 * Forgets the cached raw totals. A session copy (copySessionArtifacts) can add raw files under the totalRoot without a
 * spill, so the cached total would hide them until its cache time runs out.
 */
export function forgetRawSpillTotals(): void {
	rawCopyEpoch++;
	totalScans.clear();
}

async function cachedTotalScan(root: string): Promise<TotalScan | undefined> {
	const now = Date.now();
	const scan = totalScans.get(root);
	if (scan && now - scan.at < TOTAL_SCAN_CACHE_MS) return scan;
	for (let attempt = 0; attempt < TOTAL_SCAN_ATTEMPTS; attempt++) {
		const epoch = totalEpochs.get(root) ?? 0;
		const copies = rawCopyEpoch;
		const sizes = new Map<string, number>();
		const bytes = await sumAllRawFiles(root, TOTAL_SCAN_DEPTH, sizes);
		// A spill that finished during the scan may have been read at its partial size, and its hold is gone by
		// now: the total is used only when no spill finished, and no session was copied, while it was read.
		if ((totalEpochs.get(root) ?? 0) === epoch && rawCopyEpoch === copies) {
			const fresh: TotalScan = { at: now, bytes, sizes };
			totalScans.set(root, fresh);
			return fresh;
		}
	}
	return undefined;
}

/** The bytes that running spills' files hold in a scan. Their budget holds cover them, so a budget leaves them out. */
function runningBytesIn(sizes: Map<string, number>): number {
	let total = 0;
	for (const file of runningFiles.keys()) total += sizes.get(file) ?? 0;
	return total;
}

async function sumAllRawFiles(dir: string, depth: number, sizes: Map<string, number>): Promise<number> {
	const entries = await readDirectory(dir);
	let total = 0;
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const child = path.join(dir, entry.name);
		if (entry.name === RAW_DIR_NAME) {
			total += await sumSpilledFiles(child, sizes);
		} else if (depth > 0) {
			total += await sumAllRawFiles(child, depth - 1, sizes);
		}
	}
	return total;
}

async function sumSpilledFiles(rawDir: string, sizes?: Map<string, number>): Promise<number> {
	let total = 0;
	for (const entry of await readDirectory(rawDir)) {
		if (!entry.isFile() || rawSpillFileId(entry.name) === undefined) continue;
		const file = path.join(rawDir, entry.name);
		try {
			const size = (await fs.promises.lstat(file)).size;
			sizes?.set(path.resolve(file), size);
			total += size;
		} catch {
			// Removed between the listing and the stat: it no longer uses space.
		}
	}
	return total;
}

async function readDirectory(dir: string): Promise<fs.Dirent[]> {
	try {
		return await fs.promises.readdir(dir, { withFileTypes: true });
	} catch {
		return [];
	}
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/**
 * Starts a move of a session's artifacts directory (see SessionManager.moveTo). Returns the function to call with the
 * directory's new place once it has moved. Only the spills whose file is on disk now can move with the directory: a hold
 * whose writer has not created its file yet has nothing to follow. Once the move is done, each of those files that left
 * the source (a rename, or a merge that moved it) takes its hold, its budget and its path with it. A file that stayed at
 * the source (a merge keeps a name the destination already has) keeps all three: it is still the source's file, and the
 * destination's file of that name must never be counted, or removed by a late discard, as this run's file.
 */
export function beginRawSpillMove(fromArtifactsDir: string): (toArtifactsDir: string) => void {
	const fromRaw = path.resolve(fromArtifactsDir, RAW_DIR_NAME);
	const onDisk = [...liveHolds].filter(hold => hold.file.startsWith(fromRaw + path.sep) && fs.existsSync(hold.file));
	return toArtifactsDir => {
		const toRaw = path.resolve(toArtifactsDir, RAW_DIR_NAME);
		for (const hold of onDisk) {
			// A hold that already followed its file (rekeyRawSpillMove), or whose file stayed at the source, keeps its place.
			if (!hold.file.startsWith(fromRaw + path.sep) || fs.existsSync(hold.file)) continue;
			const file = toRaw + hold.file.slice(fromRaw.length);
			if (fs.existsSync(file)) moveHold(hold, file);
		}
		forgetRawSpillTotals();
	};
}

/** How many names a stranded raw file tries in the destination before it is left where it is. */
const RAW_RENUMBER_ATTEMPTS = 8;

/**
 * Moves the raw files that a merge left in `from` (their names were taken in `to`) to free `<id>.bin` names in `to`, and
 * returns the renames (`raw/1.bin` → `raw/2.bin`) so that the session's entries can be pointed at them. A free name is above
 * every id in use on either side, every id a live spill holds and every artifact log id, so no number that a stale
 * reference might name is reused. A running spill follows its file (rekeyRawSpillMove). A file that cannot be moved stays
 * where it is. Never throws.
 */
export async function renumberStrandedRaw(from: string, to: string): Promise<ReadonlyMap<string, string>> {
	const renames = new Map<string, string>();
	const fromDir = path.resolve(from);
	const toDir = path.resolve(to);
	if (fromDir === toDir) return renames;
	const fromRaw = path.join(fromDir, RAW_DIR_NAME);
	const toRaw = path.join(toDir, RAW_DIR_NAME);
	const stranded = (await readDirectory(fromRaw)).filter(
		entry => entry.isFile() && rawSpillFileId(entry.name) !== undefined,
	);
	if (stranded.length === 0) return renames;
	let nextId =
		1 +
		Math.max(
			await highestRawSpillId(fromDir),
			await highestRawSpillId(toDir),
			highestHeldRawSpillId(fromRaw),
			highestHeldRawSpillId(toRaw),
			await highestLogId(fromDir),
			await highestLogId(toDir),
		);
	for (const entry of stranded) {
		const file = path.join(fromRaw, entry.name);
		try {
			await fs.promises.mkdir(toRaw, { recursive: true, mode: 0o700 });
			const id = await moveToFreeRawId(file, toRaw, nextId);
			nextId = id + 1;
			rekeyRawSpillMove(file, path.join(toRaw, `${id}.bin`));
			renames.set(`${RAW_DIR_NAME}/${entry.name}`, `${RAW_DIR_NAME}/${id}.bin`);
		} catch (error) {
			logger.warn("Left a raw spill of a moved session at its old place", { file, error: errorMessage(error) });
		}
	}
	await removeIfEmpty(fromRaw);
	await removeIfEmpty(fromDir);
	return renames;
}

/** Moves `file` into `rawDir` under the first free `<id>.bin` name from `firstId` on, and returns that id. */
async function moveToFreeRawId(file: string, rawDir: string, firstId: number): Promise<number> {
	for (let id = firstId; id < firstId + RAW_RENUMBER_ATTEMPTS; id++) {
		if (await moveWithoutReplacing(file, path.join(rawDir, `${id}.bin`))) return id;
	}
	throw new Error(`no free raw id in ${RAW_RENUMBER_ATTEMPTS} names from ${firstId}`);
}

/**
 * Moves `source` to `target` without replacing a file that is already there: `link(2)` refuses an existing target, and an
 * exclusive copy keeps that guarantee where hard links are unavailable. Returns false when `target` exists.
 */
async function moveWithoutReplacing(source: string, target: string): Promise<boolean> {
	try {
		await fs.promises.link(source, target);
	} catch (error) {
		if (isEexist(error)) return false;
		try {
			await fs.promises.copyFile(source, target, fs.constants.COPYFILE_EXCL);
		} catch (copyError) {
			if (isEexist(copyError)) return false;
			throw copyError;
		}
	}
	try {
		await fs.promises.unlink(source);
	} catch (error) {
		// The file has landed; a second copy left behind is not a failed move.
		if (!isEnoent(error))
			logger.debug("Raw spill placed but its source copy could not be removed", { source, target });
	}
	return true;
}

/** The largest id of an artifact log (`<id>.<tool>.log`) at the top of `artifactsDir`, or -1 when there is none. */
async function highestLogId(artifactsDir: string): Promise<number> {
	let max = -1;
	for (const entry of await readDirectory(artifactsDir)) {
		const match = /^(\d{1,12})\..*\.log$/u.exec(entry.name);
		if (match) max = Math.max(max, Number(match[1]));
	}
	return max;
}

/** Removes `dir` when it is empty; a directory that still holds a file stays. */
async function removeIfEmpty(dir: string): Promise<void> {
	try {
		await fs.promises.rmdir(dir);
	} catch {
		// Not empty, or already gone.
	}
}
