import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { executeBash } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";

const MIB = 1024 * 1024;
const RAW_CAP = 256 * MIB;

function sha256(bytes: Uint8Array): string {
	return crypto.createHash("sha256").update(bytes).digest("hex");
}

// Deterministic bytes so every run compares the same sample.
function pseudoRandomBytes(length: number, seed: number): Uint8Array {
	const out = new Uint8Array(length);
	let state = seed >>> 0 || 1;
	for (let i = 0; i < length; i++) {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		out[i] = state & 0xff;
	}
	return out;
}

function textLines(count: number, render: (index: number) => string): Uint8Array {
	const parts: string[] = [];
	for (let i = 0; i < count; i++) parts.push(render(i));
	return Buffer.from(parts.join(""), "utf8");
}

describe("bash raw spill", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bash-raw-spill-"));
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: tempDir });
	});

	afterEach(() => {
		resetSettingsForTest();
		if (fs.existsSync(tempDir)) {
			removeSyncWithRetries(tempDir);
		}
	});

	// Each sample is a file the command prints back with `cat`, so the bytes the
	// command emits are exactly the fixture bytes. The raw file must hash to the
	// same sha256 as the fixture, before any decoding or sanitizing.
	async function expectRawSpillOfSample(
		name: string,
		bytes: Uint8Array,
		shellTail: string,
		expectedExitCode = 0,
	): Promise<void> {
		const fixture = path.join(tempDir, `${name}.dat`);
		fs.writeFileSync(fixture, bytes);
		const spillPath = path.join(tempDir, `${name}.raw`);
		const result = await executeBash(`cat '${fixture}'${shellTail}`, {
			cwd: tempDir,
			timeout: 120_000,
			rawSpill: { path: spillPath, maxBytes: RAW_CAP },
		});
		expect(result.exitCode).toBe(expectedExitCode);
		const report = result.rawSpill;
		expect(report).toBeDefined();
		if (!report) return;
		expect(report.path).toBe(spillPath);
		expect(report.bytes).toBe(bytes.length);
		expect(report.truncated).toBe(false);
		expect(report.complete).toBe(true);
		expect(report.error ?? null).toBeNull();
		expect(report.sha256).toBe(sha256(bytes));
		const onDisk = fs.readFileSync(spillPath);
		expect(onDisk.length).toBe(bytes.length);
		expect(sha256(onDisk)).toBe(sha256(bytes));
		if (process.platform !== "win32") {
			expect(fs.statSync(spillPath).mode & 0o777).toBe(0o600);
		}
	}

	it("writes the exact bytes of plain text under 50 KB", async () => {
		const bytes = textLines(1000, i => `plain line ${i} ${"x".repeat(20)}\n`);
		expect(bytes.length).toBeLessThan(50 * 1024);
		await expectRawSpillOfSample("plain-small", bytes, "");
	});

	it("writes the exact bytes of plain text over 50 KB with 11000 lines", async () => {
		const bytes = textLines(11000, i => `${i.toString(36).padStart(4, "0")}\n`);
		expect(bytes.length).toBeGreaterThan(50 * 1024);
		await expectRawSpillOfSample("plain-large", bytes, "");
	});

	it("keeps ANSI colors and CRLF line endings in the raw bytes", async () => {
		const bytes = textLines(3000, i => `\x1b[3${i % 8}mcolored ${i}\x1b[0m\r\n`);
		await expectRawSpillOfSample("colored", bytes, "");
	});

	it("keeps binary bytes next to a colored line", async () => {
		const colored = Buffer.from("\x1b[32mbefore binary\x1b[0m\n", "utf8");
		const binary = pseudoRandomBytes(60_000, 0x9e3779b9);
		const bytes = Buffer.concat([colored, binary]);
		expect(bytes.length).toBe(colored.length + 60_000);
		await expectRawSpillOfSample("binary", bytes, "");
	});

	it("keeps non-UTF-8 text bytes that the decoder would replace", async () => {
		const parts: Buffer[] = [];
		for (let i = 0; i < 2000; i++) {
			parts.push(Buffer.from(`latin ${i} caf`, "utf8"), Buffer.from([0xe9, 0xff, 0xc3, 0x28, 0x0a]));
		}
		await expectRawSpillOfSample("non-utf8", Buffer.concat(parts), "");
	});

	it("keeps every byte of a 30 MB text output", async () => {
		const line = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n";
		const bytes = Buffer.from(line.repeat(Math.ceil(30_888_896 / line.length)), "utf8");
		expect(bytes.length).toBeGreaterThanOrEqual(30_888_896);
		await expectRawSpillOfSample("text-30mb", bytes, "");
	}, 180_000);

	it("keeps stderr bytes and the nonzero exit of a 12000 line output", async () => {
		const bytes = textLines(12000, i => `stderr line ${i}\n`);
		await expectRawSpillOfSample("stderr-exit3", bytes, " 1>&2; exit 3", 3);
	});

	it("drops bytes past the cap, marks the report truncated and hashes only what it kept", async () => {
		const bytes = textLines(11000, i => `${i.toString(36).padStart(4, "0")}\n`);
		const fixture = path.join(tempDir, "cap.dat");
		fs.writeFileSync(fixture, bytes);
		const spillPath = path.join(tempDir, "cap.raw");
		const cap = 1000;
		const result = await executeBash(`cat '${fixture}'`, {
			cwd: tempDir,
			timeout: 60_000,
			rawSpill: { path: spillPath, maxBytes: cap },
		});
		const report = result.rawSpill;
		expect(report).toBeDefined();
		if (!report) return;
		expect(report.truncated).toBe(true);
		expect(report.complete).toBe(false);
		expect(report.bytes).toBe(cap);
		const kept = bytes.subarray(0, cap);
		expect(report.sha256).toBe(sha256(kept));
		expect(sha256(fs.readFileSync(spillPath))).toBe(sha256(kept));
	});

	it("refuses to replace a file that already exists and says why", async () => {
		const spillPath = path.join(tempDir, "existing.raw");
		fs.writeFileSync(spillPath, "keep me");
		const result = await executeBash("printf 'output'", {
			cwd: tempDir,
			timeout: 60_000,
			rawSpill: { path: spillPath, maxBytes: RAW_CAP },
		});
		const report = result.rawSpill;
		expect(report).toBeDefined();
		if (!report) return;
		expect(report.complete).toBe(false);
		expect(report.bytes).toBe(0);
		expect(report.error).toBeTruthy();
		expect(fs.readFileSync(spillPath, "utf8")).toBe("keep me");
	});

	it("reports no raw file when the option is not given", async () => {
		const result = await executeBash("printf 'output'", { cwd: tempDir, timeout: 60_000 });
		expect(result.rawSpill).toBeUndefined();
		expect(result.output).toContain("output");
	});
});
