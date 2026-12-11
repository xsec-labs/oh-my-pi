/**
 * Raw output spill: the bytes a command wrote are kept in a file before any decoding or sanitizing, so
 * Desktop can later show the original text and check that it is unchanged (sha256).
 *
 * Layout: `<artifacts dir of the session>/raw/<artifact id>.bin`, the directory created with mode 0700 and the
 * file with 0600. Quotas are decided here, when a spill starts: per file, per session and across every
 * session under `rawSpill.totalRoot`. A spill that would exceed them is not written and the tool result says
 * `skipped: "quota"`; the command still runs.
 *
 * The native run writes the file itself (see `BashRawSpillOptions` in `exec/bash-executor.ts`). The PTY path
 * writes through {@link RawSpillWriter}, which receives the decoded PTY stream: its bytes are UTF-8 of that
 * stream, not the raw byte stream of the terminal.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { BashRawSpillOptions, BashRawSpillReport } from "../exec/bash-executor";
import type { Settings } from "../config/settings";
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
}

const totalScans = new Map<string, TotalScan>();

/**
 * Bytes that running spills may still write, by session raw dir and by total root (or raw dir when
 * no root is set). A plan takes its full budget here until {@link releaseRawSpill}, so runs planned
 * in parallel cannot overshoot the caps together; the bytes already on disk are counted separately.
 */
const heldBySession = new Map<string, number>();
const heldByTotal = new Map<string, number>();
const holds = new WeakMap<RawSpillPlan, { sessionKey: string; totalKey: string; bytes: number }>();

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
	const sessionUsed = await sumSpilledFiles(rawDir);
	const totalUsed = root ? await cachedTotalUsage(root) : sessionUsed;
	// The holds are read and this plan's hold is taken below with no await in between, so a plan
	// that is planned in parallel either sees this hold or was planned before it.
	const sessionKey = rawDir;
	const totalKey = root || rawDir;
	const budget = Math.min(
		cfgRawSpillFileMaxBytes.get(settings),
		cfgRawSpillSessionMaxBytes.get(settings) - sessionUsed - (heldBySession.get(sessionKey) ?? 0),
		cfgRawSpillTotalMaxBytes.get(settings) - totalUsed - (heldByTotal.get(totalKey) ?? 0),
	);
	if (!Number.isSafeInteger(budget)) return { kind: "error", error: "rawSpill cap is not an integer" };
	if (budget <= 0) return { kind: "quota" };

	const plan: RawSpillPlan = {
		kind: "spill",
		options: { path: path.join(rawDir, `${artifact.id}.bin`), maxBytes: budget },
		root,
	};
	addHold(heldBySession, sessionKey, budget);
	addHold(heldByTotal, totalKey, budget);
	holds.set(plan, { sessionKey, totalKey, bytes: budget });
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

/** Adds the bytes a finished spill wrote to this process's view of the total, so the next budget sees them. */
export function noteRawSpillWritten(plan: RawSpillPlan, report: BashRawSpillReport | undefined): void {
	if (plan.kind !== "spill" || !report || !plan.root) return;
	const scan = totalScans.get(plan.root);
	if (scan) scan.bytes += report.bytes;
}

/**
 * Writes the PTY stream of one run to its raw file. Chunks past `maxBytes` are dropped and make the report
 * `truncated`. Failures are recorded, never thrown: the command runs either way.
 */
export class RawSpillWriter {
	readonly #options: BashRawSpillOptions;
	readonly #hash = createHash("sha256");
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
				offset += fs.writeSync(this.#fd, part, offset, part.length - offset);
			}
		} catch (err) {
			this.#error = errorMessage(err);
			this.#closeFd();
			return;
		}
		this.#hash.update(part);
		this.#bytes += part.length;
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

async function cachedTotalUsage(root: string): Promise<number> {
	const now = Date.now();
	const scan = totalScans.get(root);
	if (scan && now - scan.at < TOTAL_SCAN_CACHE_MS) return scan.bytes;
	const bytes = await sumAllRawFiles(root, TOTAL_SCAN_DEPTH);
	totalScans.set(root, { at: now, bytes });
	return bytes;
}

async function sumAllRawFiles(dir: string, depth: number): Promise<number> {
	const entries = await readDirectory(dir);
	let total = 0;
	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const child = path.join(dir, entry.name);
		if (entry.name === RAW_DIR_NAME) {
			total += await sumSpilledFiles(child);
		} else if (depth > 0) {
			total += await sumAllRawFiles(child, depth - 1);
		}
	}
	return total;
}

async function sumSpilledFiles(rawDir: string): Promise<number> {
	let total = 0;
	for (const entry of await readDirectory(rawDir)) {
		if (!entry.isFile() || !/^\d{1,12}\.bin$/u.test(entry.name)) continue;
		try {
			total += (await fs.promises.lstat(path.join(rawDir, entry.name))).size;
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
