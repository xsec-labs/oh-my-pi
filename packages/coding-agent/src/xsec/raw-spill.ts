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
const holds = new WeakMap<
	RawSpillPlan,
	{ sessionKey: string; totalKey: string; root: string; bytes: number; file: string }
>();

function addHold(held: Map<string, number>, key: string, bytes: number): void {
	held.set(key, (held.get(key) ?? 0) + bytes);
}

function dropHold(held: Map<string, number>, key: string, bytes: number): void {
	const left = (held.get(key) ?? 0) - bytes;
	if (left > 0) held.set(key, left);
	else held.delete(key);
}

/** Gives back a plan's budget hold. Call it once the run has ended; repeated calls do nothing. */
export function releaseRawSpill(plan: RawSpillPlan): void {
	const hold = holds.get(plan);
	if (!hold) return;
	holds.delete(plan);
	dropHold(heldBySession, hold.sessionKey, hold.bytes);
	dropHold(heldByTotal, hold.totalKey, hold.bytes);
	dropHold(runningFiles, hold.file, 1);
	// The bytes move from the hold to the disk scan now: a usage read that began before this may have seen the
	// file partly written.
	bumpEpoch(sessionEpochs, hold.sessionKey);
	if (hold.root) bumpEpoch(totalEpochs, hold.root);
}

/** Whether a path inside an artifacts directory belongs to the raw files (kept out of session exports). */
export function isRawSpillMember(relative: string): boolean {
	return relative.split("/").slice(0, -1).includes(RAW_DIR_NAME);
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
	const plan: RawSpillPlan = {
		kind: "spill",
		options: { path: spillPath, maxBytes: budget },
		root,
	};
	addHold(heldBySession, sessionKey, budget);
	addHold(heldByTotal, totalKey, budget);
	const file = path.resolve(spillPath);
	addHold(runningFiles, file, 1);
	holds.set(plan, { sessionKey, totalKey, root, bytes: budget, file });
	return plan;
}

/** The `details.rawSpill` value for a run, or `undefined` when the run has nothing to report. */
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
				path: report.path,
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
	const file = path.resolve(report.path);
	scan.bytes += report.bytes - (scan.sizes.get(file) ?? 0);
	scan.sizes.set(file, report.bytes);
}

/**
 * Removes the file of a run that settled after its tool call had returned. The result went out without it, so
 * nothing refers to it: it is deleted, and the budget never counts it.
 */
async function discardLateRawSpill(plan: RawSpillPlan, report: BashRawSpillReport): Promise<void> {
	if (plan.kind !== "spill") return;
	const file = path.resolve(report.path);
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
					void discardLateRawSpill(plan, report);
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
 */
export async function settleSpilledRun<T extends { timedOut?: boolean; cancelled?: boolean }>(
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
	finish(result.timedOut === true || result.cancelled === true);
	return result;
}

/**
 * Reports a native run's raw file when the run settles. After a timeout or abort the caller may already have
 * returned, so the report can arrive after the result: `late` says so, and the caller then drops the file
 * (see {@link discardLateRawSpill}).
 */
export function reportRawSpillWhenSettled(
	run: Promise<{ rawSpill?: BashRawSpillReport }>,
	onRawSpill: ((report: BashRawSpillReport, late?: boolean) => void) | undefined,
	isReturned: () => boolean,
): void {
	void run.then(
		result => {
			if (result.rawSpill) onRawSpill?.(result.rawSpill, isReturned());
		},
		() => undefined,
	);
}

/**
 * Before a timed-out or aborted native run returns, gives the run a short time to settle, so its raw file is
 * reported together with the result. A run still unsettled after the bound returns without its file; the file
 * stays on disk.
 */
export async function waitForRawSpillSettle(
	run: Promise<unknown>,
	rawSpill: BashRawSpillOptions | undefined,
): Promise<void> {
	if (!rawSpill) return;
	const bound = Promise.withResolvers<void>();
	const timer = setTimeout(bound.resolve, RAW_SPILL_SETTLE_WAIT_MS);
	await Promise.race([
		run.then(
			() => undefined,
			() => undefined,
		),
		bound.promise,
	]);
	clearTimeout(timer);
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

/**
 * The largest raw file id in a session's artifacts directory, or -1 when there is none. Raw files draw their ids
 * from the artifact sequence, so a resumed session must skip them even when their artifact log is gone.
 */
export async function highestRawSpillId(artifactsDir: string): Promise<number> {
	let max = -1;
	for (const entry of await readDirectory(path.join(artifactsDir, RAW_DIR_NAME))) {
		const match = /^(\d{1,12})\.bin$/u.exec(entry.name);
		if (match) max = Math.max(max, Number(match[1]));
	}
	return max;
}

async function cachedTotalScan(root: string): Promise<TotalScan | undefined> {
	const now = Date.now();
	const scan = totalScans.get(root);
	if (scan && now - scan.at < TOTAL_SCAN_CACHE_MS) return scan;
	for (let attempt = 0; attempt < TOTAL_SCAN_ATTEMPTS; attempt++) {
		const epoch = totalEpochs.get(root) ?? 0;
		const sizes = new Map<string, number>();
		const bytes = await sumAllRawFiles(root, TOTAL_SCAN_DEPTH, sizes);
		// A spill that finished during the scan may have been read at its partial size, and its hold is gone by
		// now: the total is used only when no spill finished while it was read.
		if ((totalEpochs.get(root) ?? 0) === epoch) {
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
		if (!entry.isFile() || !/^\d{1,12}\.bin$/u.test(entry.name)) continue;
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
