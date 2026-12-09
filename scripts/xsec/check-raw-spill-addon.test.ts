import { describe, expect, it } from "bun:test";
import { PROBE_OUTPUT, type ProbeReport, probeProblems, sha256Hex } from "./check-raw-spill-addon";

const spillPath = "/work/probe.raw";
const probeBytes = new TextEncoder().encode(PROBE_OUTPUT);
const passing: ProbeReport = {
	path: spillPath,
	bytes: probeBytes.byteLength,
	sha256: sha256Hex(probeBytes),
	truncated: false,
	complete: true,
};

describe("raw spill addon probe", () => {
	it("passes when the report and the spill file hold the probe output", () => {
		expect(probeProblems(spillPath, { report: passing, fileBytes: probeBytes })).toEqual([]);
	});

	it("fails when the run returns no report, as upstream's prebuilt addon does", () => {
		expect(probeProblems(spillPath, { report: undefined, fileBytes: undefined })).toEqual([
			"the run returned no rawSpill report",
		]);
	});

	it("fails when the report hashes other bytes", () => {
		const report = { ...passing, sha256: sha256Hex(new TextEncoder().encode("other")) };
		expect(probeProblems(spillPath, { report, fileBytes: probeBytes })).toEqual([
			"the report sha256 is not the probe output's",
		]);
	});

	it("fails when the report counts other bytes", () => {
		const report = { ...passing, bytes: probeBytes.byteLength + 1 };
		expect(probeProblems(spillPath, { report, fileBytes: probeBytes })).toEqual([
			`the report counts ${probeBytes.byteLength + 1} bytes, not ${probeBytes.byteLength}`,
		]);
	});

	it("fails when the spill file holds other bytes", () => {
		expect(probeProblems(spillPath, { report: passing, fileBytes: new TextEncoder().encode("other") })).toEqual([
			"the spill file bytes are not the probe output",
		]);
	});

	it("fails when the spill file was not written", () => {
		expect(probeProblems(spillPath, { report: passing, fileBytes: undefined })).toEqual([
			"the spill file was not written",
		]);
	});

	it("fails when the report is truncated, incomplete or carries an error", () => {
		const report = { ...passing, truncated: true, complete: false, error: "disk full" };
		expect(probeProblems(spillPath, { report, fileBytes: probeBytes })).toEqual([
			"the report carries an error: disk full",
			"the report is not complete",
			"the report is truncated",
		]);
	});

	it("fails when the report names another path", () => {
		const report = { ...passing, path: "/elsewhere/probe.raw" };
		expect(probeProblems(spillPath, { report, fileBytes: probeBytes })).toEqual([
			`the report names /elsewhere/probe.raw, not ${spillPath}`,
		]);
	});
});
