import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgShellPath } from "@oh-my-pi/pi-coding-agent/exec/settings";
import { type BashResult, executeBash } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import type { BashRawSpillReport } from "@oh-my-pi/pi-coding-agent/xsec/raw-spill";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { __resetShellConfigCacheForTests } from "@oh-my-pi/pi-utils/procmgr";

const MIB = 1024 * 1024;
const RAW_CAP = 256 * MIB;

function sha256(bytes: Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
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
		tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "bash-raw-spill-"));
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: tempDir });
	});

	afterEach(async () => {
		resetSettingsForTest();
		if (tempDir) await removeWithRetries(tempDir);
	});

	// Runs a command with a raw spill and collects every report it delivers.
	// A run that finishes normally delivers its report before `executeBash` returns.
	async function runWithSpill(
		command: string,
		rawSpill: { path: string; maxBytes: number },
		timeout = 120_000,
	): Promise<{ result: BashResult; reports: BashRawSpillReport[] }> {
		const reports: BashRawSpillReport[] = [];
		const result = await executeBash(command, {
			cwd: tempDir,
			timeout,
			rawSpill,
			onRawSpill: report => reports.push(report),
		});
		return { result, reports };
	}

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
		await Bun.write(fixture, bytes);
		const spillPath = path.join(tempDir, `${name}.raw`);
		const { result, reports } = await runWithSpill(`cat '${fixture}'${shellTail}`, {
			path: spillPath,
			maxBytes: RAW_CAP,
		});
		expect(result.exitCode).toBe(expectedExitCode);
		expect(reports).toHaveLength(1);
		const [report] = reports;
		expect(report).toBeDefined();
		if (!report) return;
		expect(report.path).toBe(spillPath);
		expect(report.bytes).toBe(bytes.length);
		expect(report.truncated).toBe(false);
		expect(report.complete).toBe(true);
		expect(report.error ?? null).toBeNull();
		expect(report.sha256).toBe(sha256(bytes));
		const onDisk = await fs.promises.readFile(spillPath);
		expect(onDisk.length).toBe(bytes.length);
		expect(sha256(onDisk)).toBe(sha256(bytes));
		if (process.platform !== "win32") {
			expect((await fs.promises.stat(spillPath)).mode & 0o777).toBe(0o600);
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
		await Bun.write(fixture, bytes);
		const spillPath = path.join(tempDir, "cap.raw");
		const cap = 1000;
		const { reports } = await runWithSpill(`cat '${fixture}'`, { path: spillPath, maxBytes: cap }, 60_000);
		const [report] = reports;
		expect(report).toBeDefined();
		if (!report) return;
		expect(report.truncated).toBe(true);
		expect(report.complete).toBe(false);
		expect(report.bytes).toBe(cap);
		const kept = bytes.subarray(0, cap);
		expect(report.sha256).toBe(sha256(kept));
		expect(sha256(await fs.promises.readFile(spillPath))).toBe(sha256(kept));
	});

	it("refuses to replace a file that already exists and says why", async () => {
		const spillPath = path.join(tempDir, "existing.raw");
		await Bun.write(spillPath, "keep me");
		const { reports } = await runWithSpill("printf 'output'", { path: spillPath, maxBytes: RAW_CAP }, 60_000);
		const [report] = reports;
		expect(report).toBeDefined();
		if (!report) return;
		expect(report.complete).toBe(false);
		expect(report.bytes).toBe(0);
		expect(report.error).toBeTruthy();
		expect(await Bun.file(spillPath).text()).toBe("keep me");
	});

	it("creates a missing parent directory with mode 0700 and writes the file there", async () => {
		const parent = path.join(tempDir, "raw-parent");
		const spillPath = path.join(parent, "out.raw");
		const { reports } = await runWithSpill("printf 'output'", { path: spillPath, maxBytes: RAW_CAP }, 60_000);
		const [report] = reports;
		expect(report).toBeDefined();
		if (!report) return;
		expect(report.complete).toBe(true);
		expect(report.error ?? null).toBeNull();
		expect(await Bun.file(spillPath).text()).toBe("output");
		if (process.platform !== "win32") {
			expect((await fs.promises.stat(parent)).mode & 0o777).toBe(0o700);
		}
	});

	it("hands the raw report of a timed-out native run over before executeBash resolves", async () => {
		const spillPath = path.join(tempDir, "late.raw");
		const received: { report?: BashRawSpillReport } = {};
		const result = await executeBash("printf 'before'; sleep 30", {
			cwd: tempDir,
			timeout: 1_000,
			rawSpill: { path: spillPath, maxBytes: RAW_CAP },
			onRawSpill: report => {
				received.report = report;
			},
		});
		expect(result.timedOut).toBe(true);
		expect(received.report?.complete).toBe(false);
		expect(received.report?.bytes).toBe((await fs.promises.stat(spillPath)).size);
	}, 60_000);

	it("reports the raw file of a run that timed out, even after executeBash returned", async () => {
		const spillPath = path.join(tempDir, "timeout.raw");
		const delivered = Promise.withResolvers<BashRawSpillReport>();
		const result = await executeBash("printf 'before'; sleep 30", {
			cwd: tempDir,
			timeout: 1_000,
			rawSpill: { path: spillPath, maxBytes: RAW_CAP },
			onRawSpill: delivered.resolve,
		});
		expect(result.timedOut).toBe(true);
		const report = await delivered.promise;
		const onDisk = await fs.promises.readFile(spillPath);
		expect(onDisk.toString("utf8")).toBe("before");
		expect(report.bytes).toBe(onDisk.length);
		expect(report.sha256).toBe(sha256(onDisk));
		expect(report.complete).toBe(false);
	}, 60_000);

	it("reports the raw file of a run that was aborted, even after executeBash returned", async () => {
		const spillPath = path.join(tempDir, "abort.raw");
		const delivered = Promise.withResolvers<BashRawSpillReport>();
		const controller = new AbortController();
		const abortTimer = setTimeout(() => controller.abort(), 500);
		try {
			const result = await executeBash("printf 'before'; sleep 30", {
				cwd: tempDir,
				timeout: 60_000,
				signal: controller.signal,
				rawSpill: { path: spillPath, maxBytes: RAW_CAP },
				onRawSpill: delivered.resolve,
			});
			expect(result.cancelled).toBe(true);
		} finally {
			clearTimeout(abortTimer);
		}
		const report = await delivered.promise;
		const onDisk = await fs.promises.readFile(spillPath);
		expect(onDisk.toString("utf8")).toBe("before");
		expect(report.bytes).toBe(onDisk.length);
		expect(report.sha256).toBe(sha256(onDisk));
		expect(report.complete).toBe(false);
	}, 60_000);

	it("delivers no raw report when the option is not given", async () => {
		const reports: BashRawSpillReport[] = [];
		const result = await executeBash("printf 'output'", {
			cwd: tempDir,
			timeout: 60_000,
			onRawSpill: report => reports.push(report),
		});
		expect(reports).toHaveLength(0);
		expect(result.output).toContain("output");
	});
});

// Each run takes its spill budget up front and must give it back when it ends. Without the
// release, the first run keeps all 1000 bytes and the second run finds no budget left.
describe("bash raw spill budget on the agent bash tool", () => {
	let cwd: string;
	let manager: AsyncJobManager;
	let counter: number;

	beforeEach(async () => {
		cwd = await fs.promises.mkdtemp(path.join(os.tmpdir(), "bash-raw-budget-"));
		await fs.promises.mkdir(path.join(cwd, "artifacts"));
		manager = new AsyncJobManager({});
		counter = 0;
	});

	afterEach(async () => {
		await manager.dispose();
		await removeWithRetries(cwd);
	});

	function bashTool(options: { asyncJobs?: boolean } = {}): BashTool {
		const session: ToolSession = {
			cwd,
			hasUI: false,
			getSessionFile: () => null,
			getSessionId: () => cwd,
			getSessionSpawns: () => "*",
			...(options.asyncJobs === false ? {} : { asyncJobManager: manager }),
			allocateOutputArtifact: async () => {
				const id = String(counter++);
				return { id, path: path.join(cwd, "artifacts", `${id}.log`) };
			},
			settings: Settings.isolated({ "rawSpill.fileMaxBytes": 1000, "rawSpill.sessionMaxBytes": 1000 }),
		};
		return new BashTool(session);
	}

	async function rawSpillFiles(): Promise<string[]> {
		const names = await fs.promises.readdir(path.join(cwd, "artifacts", "raw")).catch((): string[] => []);
		return names.filter(name => name.endsWith(".bin"));
	}

	it.skipIf(process.platform === "win32")(
		"gives a foreground run's budget back when it ends, so the next run can still spill",
		async () => {
			// No job manager: a foreground run then takes the direct executeBash path. With one, auto-background
			// routes it through the managed job path instead, which the background test below covers.
			const tool = bashTool({ asyncJobs: false });
			await tool.execute("call-0", { command: "printf 'one\\n'" });
			await tool.execute("call-1", { command: "printf 'two\\n'" });
			expect(await rawSpillFiles()).toHaveLength(2);
		},
	);

	it.skipIf(process.platform === "win32")(
		"gives a background run's budget back when it ends, so the next run can still spill",
		async () => {
			const tool = bashTool();
			await tool.execute("call-0", { command: "printf 'one\\n'", async: true });
			await manager.waitForAll();
			await tool.execute("call-1", { command: "printf 'two\\n'", async: true });
			await manager.waitForAll();
			expect(await rawSpillFiles()).toHaveLength(2);
		},
	);
});

// The user shell spills only on its PTY path (plan §8, phase 1). That path takes a zsh
// or fish user shell (bash-executor.ts usePty; bash takes the snapshot path), so these
// tests pin zsh. Windows keeps a placeholder path: the tests below return early there.
const zshPath = process.platform === "win32" ? "/usr/bin/zsh" : Bun.which("zsh");
const shellPath = zshPath ?? "/bin/sh";
const SHELL_ENV_KEYS = [
	"HOME",
	"ZDOTDIR",
	"SHELL_SESSIONS_DISABLE",
	"PI_SHELL_PREFIX",
	"CLAUDE_CODE_SHELL_PREFIX",
] as const;

describe("bash raw spill on the user shell PTY", () => {
	let tempDir: string;
	let savedEnv: Record<string, string | undefined>;

	beforeEach(async () => {
		// Without zsh (Windows, or PI_NO_PTY=1) the PTY tests return early, but the native-path test below still needs
		// this setup, so it runs on /bin/sh there.
		if (!zshPath && process.platform !== "win32" && Bun.env.PI_NO_PTY !== "1") {
			throw new Error("the user-shell PTY tests need zsh on PATH; CI installs it on the test jobs");
		}
		tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "bash-raw-spill-pty-"));
		savedEnv = {};
		for (const key of SHELL_ENV_KEYS) savedEnv[key] = process.env[key];
		process.env.HOME = tempDir;
		process.env.ZDOTDIR = tempDir;
		process.env.SHELL_SESSIONS_DISABLE = "1";
		delete process.env.PI_SHELL_PREFIX;
		delete process.env.CLAUDE_CODE_SHELL_PREFIX;
		__resetShellConfigCacheForTests();
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: tempDir });
		// An empty .zshrc keeps an interactive zsh from starting zsh-newuser-install, which waits for a key.
		await Bun.write(path.join(tempDir, ".zshrc"), "");
		cfgShellPath.set(Settings.instance, shellPath);
	});

	afterEach(async () => {
		for (const key of SHELL_ENV_KEYS) {
			if (savedEnv[key] === undefined) delete process.env[key];
			else process.env[key] = savedEnv[key];
		}
		__resetShellConfigCacheForTests();
		resetSettingsForTest();
		if (tempDir) await removeWithRetries(tempDir);
	});

	it("writes the PTY stream of a user shell run to its raw file and reports the sha256", async () => {
		if (process.platform === "win32" || Bun.env.PI_NO_PTY === "1") return;
		const spillPath = path.join(tempDir, "pty.raw");
		const reports: BashRawSpillReport[] = [];
		const result = await executeBash("printf 'pty-first\\n'; printf 'pty-second\\n'", {
			cwd: tempDir,
			timeout: 15_000,
			useUserShell: true,
			rawSpill: { path: spillPath, maxBytes: RAW_CAP },
			onRawSpill: report => reports.push(report),
			pty: { cols: 80, rows: 24, onStdin: () => {}, onChunk: () => {} },
		});
		expect(result.exitCode).toBe(0);
		expect(reports).toHaveLength(1);
		const [report] = reports;
		if (!report) return;
		const onDisk = await fs.promises.readFile(spillPath);
		expect(onDisk.toString("utf8")).toContain("pty-first");
		expect(onDisk.toString("utf8")).toContain("pty-second");
		expect(report.path).toBe(spillPath);
		expect(report.bytes).toBe(onDisk.length);
		expect(report.sha256).toBe(sha256(onDisk));
		expect(report.complete).toBe(true);
		expect(report.truncated).toBe(false);
	}, 30_000);

	it("marks the PTY stream of a user shell run that timed out as incomplete", async () => {
		if (process.platform === "win32" || Bun.env.PI_NO_PTY === "1") return;
		const spillPath = path.join(tempDir, "pty-timeout.raw");
		const reports: BashRawSpillReport[] = [];
		const result = await executeBash("printf 'before\\n'; sleep 30", {
			cwd: tempDir,
			timeout: 1_000,
			useUserShell: true,
			rawSpill: { path: spillPath, maxBytes: RAW_CAP },
			onRawSpill: report => reports.push(report),
			pty: { cols: 80, rows: 24, onStdin: () => {}, onChunk: () => {} },
		});
		expect(result.timedOut).toBe(true);
		expect(reports).toHaveLength(1);
		const [report] = reports;
		if (!report) return;
		expect(report.complete).toBe(false);
	}, 30_000);

	it("marks the PTY stream of an aborted user shell run as incomplete", async () => {
		if (process.platform === "win32" || Bun.env.PI_NO_PTY === "1") return;
		const spillPath = path.join(tempDir, "pty-abort.raw");
		const reports: BashRawSpillReport[] = [];
		const controller = new AbortController();
		const abortTimer = setTimeout(() => controller.abort(), 500);
		try {
			const result = await executeBash("printf 'before\\n'; sleep 30", {
				cwd: tempDir,
				timeout: 60_000,
				signal: controller.signal,
				useUserShell: true,
				rawSpill: { path: spillPath, maxBytes: RAW_CAP },
				onRawSpill: report => reports.push(report),
				pty: { cols: 80, rows: 24, onStdin: () => {}, onChunk: () => {} },
			});
			expect(result.cancelled).toBe(true);
		} finally {
			clearTimeout(abortTimer);
		}
		expect(reports).toHaveLength(1);
		const [report] = reports;
		if (!report) return;
		expect(report.complete).toBe(false);
	}, 60_000);

	it("does not spill a user shell run that takes the native path, so the gate in the executor holds", async () => {
		if (process.platform === "win32") return;
		const spillPath = path.join(tempDir, "native.raw");
		const reports: BashRawSpillReport[] = [];
		const result = await executeBash("printf 'native-only\\n'", {
			cwd: tempDir,
			timeout: 15_000,
			useUserShell: true,
			rawSpill: { path: spillPath, maxBytes: RAW_CAP },
			onRawSpill: report => reports.push(report),
		});
		expect(result.exitCode).toBe(0);
		expect(reports).toHaveLength(0);
		expect(await Bun.file(spillPath).exists()).toBe(false);
	}, 30_000);
});
