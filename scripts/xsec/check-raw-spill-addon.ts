#!/usr/bin/env bun
/**
 * Checks that the pi-natives addon this checkout loads can write raw bash output
 * to a spill file (`Shell.run` with `rawSpill`), which the raw-spill tests in
 * packages/coding-agent/test/xsec need. Upstream's prebuilt addon, installed by
 * fetch-natives.ts, has no such option, so .github/workflows/xsec-ci.yml builds
 * the addon from the checkout when this check fails.
 *
 * Exit 0: the loaded addon wrote the probe output to the spill file. Exit 1: not.
 */
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

/** The probe command's stdout; its raw bytes must reach the spill file unchanged. */
export const PROBE_OUTPUT = "raw spill probe";

const probeBytes = new TextEncoder().encode(PROBE_OUTPUT);

export interface ProbeReport {
	path: string;
	bytes: number;
	sha256: string;
	truncated: boolean;
	complete: boolean;
	error?: string;
}

export interface ProbeOutcome {
	/** The rawSpill report of the run, when the addon returned one. */
	report: ProbeReport | undefined;
	/** The spill file's bytes, when the file was written. */
	fileBytes: Uint8Array | undefined;
}

export function sha256Hex(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

/** Why the probe failed; an empty list means the loaded addon wrote the spill file. */
export function probeProblems(spillPath: string, outcome: ProbeOutcome): string[] {
	const { report, fileBytes } = outcome;
	if (!report) return ["the run returned no rawSpill report"];
	const problems: string[] = [];
	if (report.error) problems.push(`the report carries an error: ${report.error}`);
	if (report.path !== spillPath) problems.push(`the report names ${report.path}, not ${spillPath}`);
	if (!report.complete) problems.push("the report is not complete");
	if (report.truncated) problems.push("the report is truncated");
	if (report.bytes !== probeBytes.byteLength) {
		problems.push(`the report counts ${report.bytes} bytes, not ${probeBytes.byteLength}`);
	}
	if (report.sha256 !== sha256Hex(probeBytes)) problems.push("the report sha256 is not the probe output's");
	if (!fileBytes) problems.push("the spill file was not written");
	else if (!Buffer.from(fileBytes).equals(probeBytes)) {
		problems.push("the spill file bytes are not the probe output");
	}
	return problems;
}

async function runProbe(): Promise<number> {
	// Loaded inside runProbe, not at import time: `bun test scripts/xsec` runs without built natives.
	const { Shell } = await import("@oh-my-pi/pi-natives");
	const dir = await mkdtemp(path.join(process.env.RUNNER_TEMP ?? os.tmpdir(), "raw-spill-probe-"));
	const spillPath = path.join(dir, "probe.raw");
	try {
		const result = await new Shell().run({
			command: `printf '${PROBE_OUTPUT}'`,
			cwd: dir,
			timeoutMs: 30_000,
			rawSpill: { path: spillPath, maxBytes: 4096 },
		});
		const fileBytes = await readFile(spillPath).catch(() => undefined);
		const problems = probeProblems(spillPath, { report: result.rawSpill, fileBytes });
		if (problems.length > 0) {
			console.error(`raw spill probe failed: ${problems.join("; ")}`);
			return 1;
		}
		console.log(`raw spill probe passed: the loaded addon wrote ${probeBytes.byteLength} bytes to a spill file`);
		return 0;
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	process.exitCode = await runProbe().catch(error => {
		console.error(`raw spill probe failed: ${error instanceof Error ? error.message : String(error)}`);
		return 1;
	});
}
