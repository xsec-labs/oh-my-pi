/**
 * Reads the one-shot xSec OMP handoff file (`XSEC_OMP_HANDOFF_PATH`) into an
 * in-process cache shared with Desktop's `xsec-handoff.ts` extensions via
 * `Symbol.for("xsec.handoff.values")`.
 *
 * The file is unlinked and `XSEC_OMP_HANDOFF_PATH` is deleted from
 * `process.env` on first read so neither the token values nor the handoff path
 * can leak to model-spawned subprocesses (`env`, `printenv`, `/proc/self/environ`).
 */
import * as fs from "node:fs";

export type HandoffValues = Readonly<Record<string, string>>;

const HANDOFF_PATH_ENV = "XSEC_OMP_HANDOFF_PATH";
const HANDOFF_CACHE_KEY = Symbol.for("xsec.handoff.values");
const EMPTY_HANDOFF: HandoffValues = Object.freeze({});

type HandoffRuntime = typeof globalThis & Record<symbol, HandoffValues | undefined>;

function errorCode(error: unknown): string {
	const code = (error as { code?: unknown } | null)?.code;
	return typeof code === "string" && code.length > 0 ? code : "unknown error";
}

function unlinkBestEffort(filePath: string): void {
	try {
		fs.unlinkSync(filePath);
	} catch {
		// The path may be a directory or unowned; the read error below still fails fast.
	}
}

function parseHandoffJson(raw: string): HandoffValues {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error("invalid xSec OMP handoff");
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error("invalid xSec OMP handoff");
	}
	const values: Record<string, string> = {};
	for (const [key, value] of Object.entries(parsed)) {
		if (typeof value !== "string") {
			throw new Error("invalid xSec OMP handoff");
		}
		values[key] = value;
	}
	return Object.freeze(values);
}

function readAndRemoveHandoffFile(filePath: string): HandoffValues {
	let raw: string;
	try {
		raw = fs.readFileSync(filePath, "utf8");
	} catch (error) {
		const code = errorCode(error);
		if (code !== "ENOENT") unlinkBestEffort(filePath);
		throw new Error(`xSec OMP handoff unreadable (${code})`);
	}
	fs.unlinkSync(filePath);
	return parseHandoffJson(raw);
}

/**
 * Consume `XSEC_OMP_HANDOFF_PATH` once, unlink the file, remove the env var,
 * and cache the validated string map on `globalThis`. Returns an empty object
 * without caching when `XSEC_OMP_HANDOFF_PATH` is unset.
 */
export function takeHandoff(): HandoffValues {
	const runtime = globalThis as HandoffRuntime;
	const cached = runtime[HANDOFF_CACHE_KEY];
	if (cached !== undefined) return cached;
	const filePath = process.env[HANDOFF_PATH_ENV] ?? "";
	if (filePath === "") return EMPTY_HANDOFF;
	delete process.env[HANDOFF_PATH_ENV];
	const values = readAndRemoveHandoffFile(filePath);
	runtime[HANDOFF_CACHE_KEY] = values;
	return values;
}

/** Read a single token from the consumed xSec handoff map, if present. */
export function readHandoffValue(name: string): string | undefined {
	const values = takeHandoff();
	return Object.hasOwn(values, name) ? values[name] : undefined;
}

/** Clear the in-process handoff cache for test isolation. */
export function resetHandoffCacheForTests(): void {
	delete (globalThis as HandoffRuntime)[HANDOFF_CACHE_KEY];
}
