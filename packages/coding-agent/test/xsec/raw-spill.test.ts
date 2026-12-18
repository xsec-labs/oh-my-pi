import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { copySessionArtifacts } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createSubagentSettings } from "@oh-my-pi/pi-coding-agent/task/executor";
import {
	type BashRawSpillReport,
	beginRawSpillMove,
	forgetRawSpillTotals,
	isRawSpillMember,
	noteRawSpillWritten,
	planRawSpill,
	RawSpillCapture,
	RawSpillWriter,
	rawSpillDetails,
	rekeyRawSpillMove,
	releaseRawSpill,
	reportRawSpillWhenSettled,
	settleSpilledRun,
	waitForRawSpillSettle,
} from "@oh-my-pi/pi-coding-agent/xsec/raw-spill";
import { isEnoent, removeSyncWithRetries, removeWithRetries } from "@oh-my-pi/pi-utils";

function sha256(bytes: Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

// The discard of a late report runs in the background, so a test waits for the file to go. A file still on disk
// after the wait fails the test: the callers all expect it gone.
async function waitUntilGone(file: string): Promise<void> {
	for (let attempt = 0; attempt < 200; attempt++) {
		if (!(await Bun.file(file).exists())) return;
		await Bun.sleep(5);
	}
	throw new Error(`still on disk after the wait: ${file}`);
}

async function pathExists(target: string): Promise<boolean> {
	try {
		await fs.promises.stat(target);
		return true;
	} catch (err) {
		if (isEnoent(err)) return false;
		throw err;
	}
}

describe("raw spill plan", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "raw-spill-unit-"));
	});

	afterEach(async () => {
		if (tempDir) await removeWithRetries(tempDir);
	});

	// The artifact of a run is `<session>/bash-<id>.txt`; its raw files go to `<session>/raw/`.
	function artifactIn(session: string, id: string) {
		return { path: path.join(session, `bash-${id}.txt`), id };
	}

	async function writeRawFile(rawDir: string, name: string, bytes: number): Promise<void> {
		await Bun.write(path.join(rawDir, name), Buffer.alloc(bytes, 0x61));
	}

	it("does nothing when rawSpill.enabled is false, and creates no raw directory", async () => {
		const settings = Settings.isolated({ "rawSpill.enabled": false });
		const session = path.join(tempDir, "session");

		const plan = await planRawSpill(settings, artifactIn(session, "1"));

		expect(plan.kind).toBe("off");
		expect(await pathExists(path.join(session, "raw"))).toBe(false);
	});

	it("a subagent never plans a spill, so its worker cannot take budget the main thread does not count", async () => {
		const parent = Settings.isolated({ "rawSpill.enabled": true });
		const session = path.join(tempDir, "session");

		const subagent = createSubagentSettings(parent, { "rawSpill.enabled": true });
		// A worker rebuilds its settings from the layers the main thread captured (executor restoreOverlay path).
		const rebuilt = parent.restoreOverlay(subagent.overlayLayers());

		expect((await planRawSpill(subagent, artifactIn(session, "1"))).kind).toBe("off");
		expect((await planRawSpill(rebuilt, artifactIn(session, "2"))).kind).toBe("off");
		expect(await pathExists(path.join(session, "raw"))).toBe(false);
	});

	it("does nothing for a run without an artifact", async () => {
		const plan = await planRawSpill(Settings.isolated({}), {});

		expect(plan.kind).toBe("off");
	});

	it("refuses an artifact id that is not a sequence number, before building any path from it", async () => {
		const session = path.join(tempDir, "session");
		const plan = await planRawSpill(Settings.isolated({}), artifactIn(session, "../escape"));

		expect(plan.kind).toBe("error");
		expect(await pathExists(path.join(session, "raw"))).toBe(false);
	});

	it("caps one file at rawSpill.fileMaxBytes", async () => {
		const session = path.join(tempDir, "session");
		const plan = await planRawSpill(Settings.isolated({ "rawSpill.fileMaxBytes": 50 }), artifactIn(session, "3"));

		expect(plan).toEqual({
			kind: "spill",
			options: { path: path.join(session, "raw", "3.bin"), maxBytes: 50 },
			root: "",
		});
	});

	it("gives the next file only what is left of the session budget", async () => {
		const session = path.join(tempDir, "session");
		await writeRawFile(path.join(session, "raw"), "1.bin", 900);

		const plan = await planRawSpill(
			Settings.isolated({ "rawSpill.sessionMaxBytes": 1000 }),
			artifactIn(session, "2"),
		);

		expect(plan.kind).toBe("spill");
		if (plan.kind === "spill") expect(plan.options.maxBytes).toBe(100);
	});

	it("reports quota, and writes no file, once the session budget is used up", async () => {
		const session = path.join(tempDir, "session");
		await writeRawFile(path.join(session, "raw"), "1.bin", 900);

		const plan = await planRawSpill(Settings.isolated({ "rawSpill.sessionMaxBytes": 900 }), artifactIn(session, "2"));

		expect(plan.kind).toBe("quota");
		expect(rawSpillDetails(plan, undefined)).toEqual({ skipped: "quota" });
		expect(await Bun.file(path.join(session, "raw", "2.bin")).exists()).toBe(false);
	});

	it("counts the raw files of every session under totalRoot against rawSpill.totalMaxBytes", async () => {
		const root = path.join(tempDir, "root");
		await writeRawFile(path.join(root, "projectA", "sessionA", "raw"), "1.bin", 800);
		const session = path.join(root, "projectB", "sessionB");

		const plan = await planRawSpill(
			Settings.isolated({ "rawSpill.totalMaxBytes": 1000, "rawSpill.totalRoot": root }),
			artifactIn(session, "1"),
		);

		expect(plan.kind).toBe("spill");
		if (plan.kind === "spill") expect(plan.options.maxBytes).toBe(200);
	});

	it("adds a finished spill to the cached total at once, so the next run sees it without a rescan", async () => {
		const root = path.join(tempDir, "root");
		const settings = Settings.isolated({ "rawSpill.totalMaxBytes": 1000, "rawSpill.totalRoot": root });
		const first = await planRawSpill(settings, artifactIn(path.join(root, "s1"), "1"));
		if (first.kind !== "spill") throw new Error(`expected a spill plan, got ${first.kind}`);

		noteRawSpillWritten(first, {
			path: first.options.path,
			bytes: 600,
			sha256: "",
			truncated: false,
			complete: true,
			error: null,
		});
		releaseRawSpill(first);
		const second = await planRawSpill(settings, artifactIn(path.join(root, "s2"), "1"));

		expect(second.kind).toBe("spill");
		if (second.kind === "spill") expect(second.options.maxBytes).toBe(400);
	});

	it("replaces a spill's earlier size in the cached total with its final size, instead of adding both", async () => {
		const root = path.join(tempDir, "root");
		const settings = Settings.isolated({
			"rawSpill.totalMaxBytes": 300,
			"rawSpill.fileMaxBytes": 1000,
			"rawSpill.sessionMaxBytes": 1000,
			"rawSpill.totalRoot": root,
		});
		const sessionA = path.join(root, "sessA");
		await writeRawFile(path.join(sessionA, "raw"), "0.bin", 100);
		const planA = await planRawSpill(settings, artifactIn(sessionA, "0"));
		if (planA.kind !== "spill") throw new Error(`expected a spill plan, got ${planA.kind}`);

		// The run kept writing the file, from 100 to 150 bytes; its report carries the final size.
		await writeRawFile(path.join(sessionA, "raw"), "0.bin", 150);
		noteRawSpillWritten(planA, {
			path: planA.options.path,
			bytes: 150,
			sha256: "",
			truncated: false,
			complete: true,
			error: null,
		});
		releaseRawSpill(planA);
		const planC = await planRawSpill(settings, artifactIn(path.join(root, "sessC"), "1"));

		expect(planC.kind).toBe("spill");
		if (planC.kind === "spill") expect(planC.options.maxBytes).toBe(150);
	});

	it("holds the budget of a spill that is still running, so plans made in parallel cannot both take it", async () => {
		const session = path.join(tempDir, "session");
		const settings = Settings.isolated({ "rawSpill.fileMaxBytes": 800, "rawSpill.sessionMaxBytes": 1000 });

		const plans = await Promise.all([
			planRawSpill(settings, artifactIn(session, "1")),
			planRawSpill(settings, artifactIn(session, "2")),
		]);

		const budgets = plans.flatMap(plan => (plan.kind === "spill" ? [plan.options.maxBytes] : []));
		expect(budgets.sort((a, b) => a - b)).toEqual([200, 800]);
	});

	it("counts the bytes a running spill has already written once, not again on top of its budget hold", async () => {
		const session = path.join(tempDir, "session");
		const settings = Settings.isolated({ "rawSpill.fileMaxBytes": 800, "rawSpill.sessionMaxBytes": 1000 });
		const first = await planRawSpill(settings, artifactIn(session, "1"));
		if (first.kind !== "spill") throw new Error(`expected a spill plan, got ${first.kind}`);
		// The first run has written 400 of its 800 bytes; its budget hold already covers the whole file.
		await writeRawFile(path.join(session, "raw"), "1.bin", 400);

		const second = await planRawSpill(settings, artifactIn(session, "2"));

		// 1000 minus the 800 the first run holds leaves 200; the 400 written bytes are part of that hold, not extra.
		expect(second).toMatchObject({ kind: "spill", options: { maxBytes: 200 } });
	});

	it("gives a finished run's budget back once, and a second release does not give it back again", async () => {
		const session = path.join(tempDir, "session");
		const settings = Settings.isolated({ "rawSpill.fileMaxBytes": 800, "rawSpill.sessionMaxBytes": 1000 });
		const first = await planRawSpill(settings, artifactIn(session, "1"));
		const second = await planRawSpill(settings, artifactIn(session, "2"));
		if (first.kind !== "spill" || second.kind !== "spill") throw new Error("expected two spill plans");

		releaseRawSpill(first);
		const third = await planRawSpill(settings, artifactIn(session, "3"));
		expect(third).toMatchObject({ kind: "spill", options: { maxBytes: 800 } });

		releaseRawSpill(second);
		releaseRawSpill(second);
		const fourth = await planRawSpill(settings, artifactIn(session, "4"));
		expect(fourth).toMatchObject({ kind: "spill", options: { maxBytes: 200 } });
	});

	it("reports an error, not a quota, when the raw directory cannot be created", async () => {
		const session = path.join(tempDir, "session");
		await Bun.write(path.join(session, "raw"), "not a directory");

		const plan = await planRawSpill(Settings.isolated({}), artifactIn(session, "1"));

		expect(plan.kind).toBe("error");
		expect(rawSpillDetails(plan, undefined)?.skipped).toBe("error");
	});
});

describe("RawSpillCapture", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "raw-spill-capture-"));
	});

	afterEach(async () => {
		if (tempDir) await removeWithRetries(tempDir);
	});

	it("does not resolve the artifact when spilling is off", async () => {
		let resolved = false;
		const capture = new RawSpillCapture();
		await capture.plan(Settings.isolated({ "rawSpill.enabled": false }), () => {
			resolved = true;
			return Promise.resolve({ path: path.join(tempDir, "bash-1.txt"), id: "1" });
		});

		expect(resolved).toBe(false);
		expect(capture.executeOptions.rawSpill).toBeUndefined();
		expect(capture.details()).toBeUndefined();
	});

	it("reports an error and still runs the command when the artifact cannot be resolved", async () => {
		const capture = new RawSpillCapture();
		await capture.plan(Settings.isolated({}), () => Promise.reject(new Error("no session")));

		expect(capture.executeOptions.rawSpill).toBeUndefined();
		expect(capture.details()).toEqual({ skipped: "error", error: "no session" });
	});

	// Plans run 1's spill and writes its 300 bytes, as the run would before it settles.
	async function planWithFile(settings: Settings, session: string) {
		const capture = new RawSpillCapture();
		await capture.plan(settings, { path: path.join(session, "bash-1.txt"), id: "1" });
		const file = capture.executeOptions.rawSpill?.path;
		if (!file) throw new Error("expected a spill plan");
		const bytes = Buffer.alloc(300, 0x61);
		await Bun.write(file, bytes);
		const report: BashRawSpillReport = {
			path: file,
			bytes: bytes.length,
			sha256: sha256(bytes),
			truncated: false,
			complete: true,
			error: null,
		};
		return { capture, file, report };
	}

	it("keeps the file and the details of a run that settles before its result goes out", async () => {
		const settings = Settings.isolated({ "rawSpill.fileMaxBytes": 800, "rawSpill.sessionMaxBytes": 500 });
		const session = path.join(tempDir, "session");
		const { capture, file, report } = await planWithFile(settings, session);

		const run = Promise.withResolvers<{ rawSpill?: BashRawSpillReport }>();
		reportRawSpillWhenSettled(run.promise, capture.executeOptions.onRawSpill);
		run.resolve({ rawSpill: report });
		await run.promise;
		capture.release();

		expect(capture.details()).toEqual({
			// The details carry the path relative to the session folder; the file itself stays where it was written.
			path: `raw/${path.basename(file)}`,
			bytes: 300,
			sha256: report.sha256,
			complete: true,
			truncated: false,
		});
		expect(await Bun.file(file).exists()).toBe(true);
		// The 300 kept bytes stay on disk, so the next run gets what is left of the session budget.
		const next = new RawSpillCapture();
		await next.plan(settings, { path: path.join(session, "bash-2.txt"), id: "2" });
		expect(next.executeOptions.rawSpill).toMatchObject({ maxBytes: 200 });
	});

	it("drops the file and the budget of a run that settles after its result went out", async () => {
		const settings = Settings.isolated({ "rawSpill.fileMaxBytes": 800, "rawSpill.sessionMaxBytes": 500 });
		const session = path.join(tempDir, "session");
		const { capture, file, report } = await planWithFile(settings, session);

		const run = Promise.withResolvers<{ rawSpill?: BashRawSpillReport }>();
		const markReturned = reportRawSpillWhenSettled(run.promise, capture.executeOptions.onRawSpill);
		markReturned();
		run.resolve({ rawSpill: report });
		await run.promise;
		await waitUntilGone(file);
		capture.release();

		expect(await Bun.file(file).exists()).toBe(false);
		expect(capture.details()).toBeUndefined();
		// If the file were kept, its 300 bytes would leave the next run only 200.
		const next = new RawSpillCapture();
		await next.plan(settings, { path: path.join(session, "bash-2.txt"), id: "2" });
		expect(next.executeOptions.rawSpill).toMatchObject({ maxBytes: 500 });
	});

	it("keeps the budget of a run still unsettled when its result went out, until the run settles", async () => {
		const settings = Settings.isolated({ "rawSpill.fileMaxBytes": 800, "rawSpill.sessionMaxBytes": 500 });
		const session = path.join(tempDir, "session");
		const { capture, file, report } = await planWithFile(settings, session);

		// The result goes out while the run is still writing. Its file is not reported yet, so its budget hold must
		// stay: a plan made now would otherwise share the session budget with a live writer.
		const run = Promise.withResolvers<{ rawSpill?: BashRawSpillReport }>();
		const markReturned = reportRawSpillWhenSettled(run.promise, capture.executeOptions.onRawSpill);
		markReturned();
		await waitForRawSpillSettle(run.promise, capture.executeOptions.rawSpill);
		capture.release();

		const during = new RawSpillCapture();
		await during.plan(settings, { path: path.join(session, "bash-2.txt"), id: "2" });
		expect(during.executeOptions.rawSpill).toBeUndefined();
		expect(during.details()).toEqual({ skipped: "quota" });

		// The run settles after the result went out, so its report is late and its file is dropped. Then the
		// budget is free again.
		run.resolve({ rawSpill: report });
		await run.promise;
		await waitUntilGone(file);
		// If the hold had been dropped at release, the 300 bytes still on disk would leave this run only 200.
		const next = new RawSpillCapture();
		await next.plan(settings, { path: path.join(session, "bash-3.txt"), id: "3" });
		expect(next.executeOptions.rawSpill).toMatchObject({ maxBytes: 500 });
	});

	it("stops waiting on a run that has not settled, and drops its file when it settles after the result", async () => {
		const settings = Settings.isolated({ "rawSpill.fileMaxBytes": 800, "rawSpill.sessionMaxBytes": 500 });
		const session = path.join(tempDir, "session");
		const { capture, file, report } = await planWithFile(settings, session);

		// The run is still going when its caller gives up. The wait is bounded, so it returns and the result goes
		// out without the file; the file stays on disk until the run reports it.
		const run = Promise.withResolvers<{ rawSpill?: BashRawSpillReport }>();
		const waitStarted = Date.now();
		await waitForRawSpillSettle(run.promise, capture.executeOptions.rawSpill);
		expect(Date.now() - waitStarted).toBeGreaterThanOrEqual(1_500);
		expect(await Bun.file(file).exists()).toBe(true);

		// The run settles after the result went out, so its report is late and its file is dropped.
		const markReturned = reportRawSpillWhenSettled(run.promise, capture.executeOptions.onRawSpill);
		markReturned();
		run.resolve({ rawSpill: report });
		await run.promise;
		await waitUntilGone(file);
		capture.release();

		expect(await Bun.file(file).exists()).toBe(false);
		expect(capture.details()).toBeUndefined();
		// If the late file were kept, its 300 bytes would leave the next run only 200.
		const next = new RawSpillCapture();
		await next.plan(settings, { path: path.join(session, "bash-2.txt"), id: "2" });
		expect(next.executeOptions.rawSpill).toMatchObject({ maxBytes: 500 });
	});
});

const RAW_SPILL_MODULE_URL = new URL("../../src/xsec/raw-spill.ts", import.meta.url).href;
const PARTIAL_WRITE_CHUNK_BYTES = 16_384;
const PARTIAL_WRITE_RLIMIT_BLOCKS = 2;
const CONCURRENT_SCAN_SIBLINGS = 40;
const CONCURRENT_SCAN_ROUNDS = 8;

describe("RawSpillWriter partial writes", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "raw-spill-partial-"));
	});

	afterEach(() => {
		if (fs.existsSync(tempDir)) removeSyncWithRetries(tempDir);
	});

	it.skipIf(process.platform === "win32")(
		"counts the bytes a failed write already put on disk in the size and the sha256",
		() => {
			const file = path.join(tempDir, "partial.bin");
			const script = [
				`import { RawSpillWriter } from ${JSON.stringify(RAW_SPILL_MODULE_URL)};`,
				`process.on("SIGXFSZ", () => {});`,
				`const writer = new RawSpillWriter({ path: process.env.RAW_SPILL_TARGET!, maxBytes: ${PARTIAL_WRITE_CHUNK_BYTES * 2} });`,
				`writer.write("a".repeat(${PARTIAL_WRITE_CHUNK_BYTES}));`,
				`process.stdout.write(JSON.stringify(writer.close()));`,
			].join("\n");
			const proc = Bun.spawnSync(
				["sh", "-c", `ulimit -f ${PARTIAL_WRITE_RLIMIT_BLOCKS}; exec "$1" -e "$2"`, "_", process.execPath, script],
				{
					env: { ...process.env, RAW_SPILL_TARGET: file },
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			expect(proc.exitCode).toBe(0);
			const report = JSON.parse(proc.stdout.toString("utf8")) as BashRawSpillReport;
			const onDisk = fs.readFileSync(file);

			expect(onDisk.length).toBeGreaterThan(0);
			expect(onDisk.length).toBeLessThan(PARTIAL_WRITE_CHUNK_BYTES);
			expect(report.bytes).toBe(onDisk.length);
			expect(report.sha256).toBe(sha256(onDisk));
			expect(report.error).toEqual(expect.any(String));
			expect(report.complete).toBe(false);
		},
	);
});

describe("raw spill total scan", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "raw-spill-total-"));
	});

	afterEach(async () => {
		if (tempDir) await removeWithRetries(tempDir);
	});

	it("does not plan past the total cap when a spill finishes while the total is being scanned", async () => {
		for (let round = 0; round < CONCURRENT_SCAN_ROUNDS; round++) {
			const root = path.join(tempDir, `sessions-${round}`);
			const settings = Settings.isolated({
				"rawSpill.fileMaxBytes": 600,
				"rawSpill.sessionMaxBytes": 10_000,
				"rawSpill.totalMaxBytes": 1000,
				"rawSpill.totalRoot": root,
			});
			const siblingRawDir = path.join(root, "siblings", "artifacts", "raw");
			await fs.promises.mkdir(siblingRawDir, { recursive: true });
			await Promise.all(
				Array.from({ length: CONCURRENT_SCAN_SIBLINGS }, (_, i) =>
					Bun.write(path.join(siblingRawDir, `${i + 1}.bin`), Buffer.alloc(0)),
				),
			);
			const planA = await planRawSpill(settings, { path: path.join(root, "a", "artifacts", "bash-1.txt"), id: "1" });
			if (planA.kind !== "spill") throw new Error(`expected a spill, got ${planA.kind}`);
			const fileA = planA.options.path;
			await Bun.write(fileA, Buffer.alloc(0));

			// Clear the cached total so planB performs a real disk scan while planA finishes concurrently.
			forgetRawSpillTotals();
			const finishA = (async () => {
				const bytes = Buffer.alloc(600, 0x61);
				await Bun.write(fileA, bytes);
				noteRawSpillWritten(planA, {
					path: fileA,
					bytes: bytes.length,
					sha256: sha256(bytes),
					truncated: false,
					complete: true,
				});
				releaseRawSpill(planA);
			})();
			const [planB] = await Promise.all([
				planRawSpill(settings, { path: path.join(root, "b", "artifacts", "bash-1.txt"), id: "1" }),
				finishA,
			]);

			expect(planB.kind).toBe("spill");
			if (planB.kind === "spill") {
				expect(planB.options.maxBytes).toBe(400);
				releaseRawSpill(planB);
			}
		}
	});

	it("rescans the total after a session copy adds raw files to the root", async () => {
		const root = path.join(tempDir, "sessions");
		const settings = Settings.isolated({
			"rawSpill.fileMaxBytes": 1000,
			"rawSpill.sessionMaxBytes": 10_000,
			"rawSpill.totalMaxBytes": 1000,
			"rawSpill.totalRoot": root,
		});
		await fs.promises.mkdir(path.join(root, "a", "raw"), { recursive: true });
		await Bun.write(path.join(root, "a", "raw", "1.bin"), Buffer.alloc(600, 0x61));
		const planA = await planRawSpill(settings, { path: path.join(root, "a", "bash-2.txt"), id: "2" });
		if (planA.kind !== "spill") throw new Error(`expected a spill, got ${planA.kind}`);
		expect(planA.options.maxBytes).toBe(400);
		releaseRawSpill(planA);
		// Forking copies a's raw files into b: the total is now 1200, over the 1000 cap. The total cached for planA (600) must not hide that.
		await copySessionArtifacts(path.join(root, "a.jsonl"), path.join(root, "b.jsonl"));
		const planC = await planRawSpill(settings, { path: path.join(root, "c", "bash-3.txt"), id: "3" });
		expect(planC.kind).toBe("quota");
	});
});

describe("raw spill session scan", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "raw-spill-session-"));
	});

	afterEach(async () => {
		if (tempDir) await removeWithRetries(tempDir);
	});

	// Plan A starts with an empty raw file alongside real sibling files in the same raw dir, then writes 1000 bytes
	// and releases its hold concurrently while plan B scans the session raw dir.
	async function planBWhileAFinishesDuringTheScan(settings: Settings, sessionDir: string) {
		const rawDir = path.join(sessionDir, "raw");
		await fs.promises.mkdir(rawDir, { recursive: true });
		await Promise.all(
			Array.from({ length: CONCURRENT_SCAN_SIBLINGS }, (_, i) =>
				Bun.write(path.join(rawDir, `${i + 100}.bin`), Buffer.alloc(0)),
			),
		);
		const planA = await planRawSpill(settings, { path: path.join(sessionDir, "bash-1.txt"), id: "1" });
		if (planA.kind !== "spill") throw new Error(`expected a spill, got ${planA.kind}`);
		const fileA = planA.options.path;
		await Bun.write(fileA, Buffer.alloc(0));

		const finishA = (async () => {
			const bytes = Buffer.alloc(1000, 0x61);
			await Bun.write(fileA, bytes);
			noteRawSpillWritten(planA, {
				path: fileA,
				bytes: bytes.length,
				sha256: sha256(bytes),
				truncated: false,
				complete: true,
			});
			releaseRawSpill(planA);
		})();
		const [planB] = await Promise.all([
			planRawSpill(settings, { path: path.join(sessionDir, "bash-2.txt"), id: "2" }),
			finishA,
		]);
		return planB;
	}

	it("does not plan past the session cap when a spill finishes during the session scan", async () => {
		const settings = Settings.isolated({ "rawSpill.fileMaxBytes": 1000, "rawSpill.sessionMaxBytes": 1000 });

		for (let round = 0; round < CONCURRENT_SCAN_ROUNDS; round++) {
			const planB = await planBWhileAFinishesDuringTheScan(settings, path.join(tempDir, `session-${round}`));
			expect(planB.kind).toBe("quota");
		}
	});

	it("does not plan past the session cap under a total root when a spill finishes during the session scan", async () => {
		for (let round = 0; round < CONCURRENT_SCAN_ROUNDS; round++) {
			const root = path.join(tempDir, `sessions-${round}`);
			const settings = Settings.isolated({
				"rawSpill.fileMaxBytes": 1000,
				"rawSpill.sessionMaxBytes": 1000,
				"rawSpill.totalMaxBytes": 100_000,
				"rawSpill.totalRoot": root,
			});

			const planB = await planBWhileAFinishesDuringTheScan(settings, path.join(root, "project", "session"));
			expect(planB.kind).toBe("quota");
		}
	});
});

describe("RawSpillWriter", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "raw-spill-writer-"));
	});

	afterEach(() => {
		if (fs.existsSync(tempDir)) removeSyncWithRetries(tempDir);
	});

	it("keeps the bytes up to the cap, and the sha256 in the report is of exactly those bytes", () => {
		const file = path.join(tempDir, "1.bin");
		const writer = new RawSpillWriter({ path: file, maxBytes: 3 });

		// "éé" is four bytes in UTF-8; the cap cuts the second character in half.
		writer.write("éé");
		writer.write("tail that is dropped");
		const report = writer.close();

		const kept = fs.readFileSync(file);
		expect(kept).toEqual(Buffer.from("éé").subarray(0, 3));
		expect(report).toMatchObject({ path: file, bytes: 3, truncated: true, complete: false, error: null });
		expect(report.sha256).toBe(sha256(kept));
	});

	it("reports complete, untruncated output with the sha256 of the whole stream", () => {
		const file = path.join(tempDir, "2.bin");
		const writer = new RawSpillWriter({ path: file, maxBytes: 100 });

		writer.write("abc");
		writer.write("def");
		const report = writer.close();

		expect(report).toMatchObject({ bytes: 6, truncated: false, complete: true, error: null });
		expect(report.sha256).toBe(sha256(Buffer.from("abcdef")));
		if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
	});

	it("never overwrites an existing file, and reports the failure instead of throwing", () => {
		const file = path.join(tempDir, "3.bin");
		fs.writeFileSync(file, "keep me");
		const writer = new RawSpillWriter({ path: file, maxBytes: 100 });

		writer.write("new bytes");
		const report: BashRawSpillReport = writer.close();

		expect(fs.readFileSync(file, "utf8")).toBe("keep me");
		expect(report).toMatchObject({ bytes: 0, complete: false });
		expect(report.error).toEqual(expect.any(String));
	});
});

describe("raw spill details", () => {
	it("maps an off plan to no details and a spill without a report to no details", () => {
		expect(rawSpillDetails({ kind: "off" }, undefined)).toBeUndefined();
		expect(
			rawSpillDetails({ kind: "spill", options: { path: "/x/raw/1.bin", maxBytes: 10 }, root: "" }, undefined),
		).toBeUndefined();
	});

	it("maps a finished spill to the fields Desktop registers", () => {
		const report: BashRawSpillReport = {
			path: "/x/raw/1.bin",
			bytes: 4,
			sha256: "ab",
			truncated: true,
			complete: false,
			error: null,
		};

		expect(
			rawSpillDetails({ kind: "spill", options: { path: "/x/raw/1.bin", maxBytes: 4 }, root: "" }, report),
		).toEqual({
			path: "raw/1.bin",
			bytes: 4,
			sha256: "ab",
			complete: false,
			truncated: true,
		});
	});

	it("keeps the writer's error text when a spill fails", () => {
		const details = rawSpillDetails(
			{ kind: "spill", options: { path: "/x/raw/1.bin", maxBytes: 4 }, root: "" },
			{ path: "/x/raw/1.bin", bytes: 0, sha256: "", truncated: false, complete: false, error: "EACCES" },
		);

		expect(details).toMatchObject({ complete: false, error: "EACCES" });
	});

	it("recognises only files inside a raw directory as raw members", () => {
		expect(isRawSpillMember("raw/1.bin")).toBe(true);
		expect(isRawSpillMember("session-1/raw/12.bin")).toBe(true);
		expect(isRawSpillMember("session-1/bash-1.txt")).toBe(false);
		expect(isRawSpillMember("session-1/rawx/1.bin")).toBe(false);
		expect(isRawSpillMember("raw.bin")).toBe(false);
	});

	it("matches the raw directory name case-insensitively, as the Desktop export filter does", () => {
		expect(isRawSpillMember("session-1/RAW/1.bin")).toBe(true);
		expect(isRawSpillMember("session-1/Raw/agent-1/raw/2.bin")).toBe(true);
		expect(isRawSpillMember("session-1/RAWX/1.bin")).toBe(false);
	});
});

describe("settleSpilledRun", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "raw-spill-settle-"));
	});

	afterEach(() => {
		if (fs.existsSync(tempDir)) removeSyncWithRetries(tempDir);
	});

	async function settle(drainAbandoned: boolean): Promise<BashRawSpillReport[]> {
		const writer = new RawSpillWriter({ path: path.join(tempDir, `${drainAbandoned}.bin`), maxBytes: 100 });
		writer.write("tail output");
		const reports: BashRawSpillReport[] = [];
		await settleSpilledRun(
			writer,
			report => reports.push(report),
			Promise.resolve({ exitCode: 0, cancelled: false, timedOut: false, drainAbandoned }),
		);
		return reports;
	}

	it("reports a PTY run whose output drain was abandoned as incomplete", async () => {
		const reports = await settle(true);
		expect(reports).toHaveLength(1);
		expect(reports[0]?.complete).toBe(false);
	});

	it("reports a PTY run whose output drain reached EOF as complete", async () => {
		const reports = await settle(false);
		expect(reports).toHaveLength(1);
		expect(reports[0]?.complete).toBe(true);
	});
});

describe("beginRawSpillMove", () => {
	let tempDir: string;

	beforeEach(async () => {
		tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "raw-spill-move-"));
	});

	afterEach(async () => {
		if (tempDir) await removeWithRetries(tempDir);
	});

	it("moves a running spill's budget hold with its file, so the moved session cannot exceed its cap", async () => {
		const settings = Settings.isolated({ "rawSpill.fileMaxBytes": 1000, "rawSpill.sessionMaxBytes": 1000 });
		const oldSession = path.join(tempDir, "old", "session");
		const newSession = path.join(tempDir, "moved", "session");
		const running = new RawSpillCapture();
		await running.plan(settings, { path: path.join(oldSession, "bash-1.txt"), id: "1" });
		const spill = running.executeOptions.rawSpill;
		if (!spill) throw new Error("the first run must spill");
		fs.writeFileSync(spill.path, Buffer.alloc(300, "x"));
		await fs.promises.mkdir(path.dirname(newSession), { recursive: true });
		const finishMove = beginRawSpillMove(oldSession);
		await fs.promises.rename(oldSession, newSession);
		finishMove(newSession);

		// The running writer can still add 700 bytes, so the moved session has no budget left: 1000 cap, 1000 held.
		const next = new RawSpillCapture();
		await next.plan(settings, { path: path.join(newSession, "bash-2.txt"), id: "2" });
		expect(next.executeOptions.rawSpill).toBeUndefined();

		// Once the running spill is released, its 300 bytes count on disk and the rest of the cap is free again.
		running.release();
		const after = new RawSpillCapture();
		await after.plan(settings, { path: path.join(newSession, "bash-3.txt"), id: "3" });
		expect(after.executeOptions.rawSpill).toMatchObject({ maxBytes: 700 });
		after.release();
	});

	it("leaves a running spill's hold and path where its file stayed, so a late discard cannot delete a file of the same name", async () => {
		const settings = Settings.isolated({ "rawSpill.fileMaxBytes": 1000, "rawSpill.sessionMaxBytes": 1000 });
		const source = path.join(tempDir, "source", "session");
		const destination = path.join(tempDir, "destination", "session");
		const running = new RawSpillCapture();
		await running.plan(settings, { path: path.join(source, "bash-1.txt"), id: "1" });
		const spill = running.executeOptions.rawSpill;
		if (!spill) throw new Error("the first run must spill");
		fs.writeFileSync(spill.path, Buffer.alloc(300, "x"));
		// A merge: the destination already holds a file of the same name, so the source's file stays at the source.
		const otherFile = path.join(destination, "raw", "1.bin");
		await fs.promises.mkdir(path.dirname(otherFile), { recursive: true });
		fs.writeFileSync(otherFile, "another session's output");
		const finishMove = beginRawSpillMove(source);
		finishMove(destination);

		// The run settles after its result went out, so its late file is discarded.
		const run = Promise.withResolvers<{ rawSpill?: BashRawSpillReport }>();
		const markReturned = reportRawSpillWhenSettled(run.promise, running.executeOptions.onRawSpill);
		markReturned();
		run.resolve({
			rawSpill: {
				path: spill.path,
				bytes: 300,
				sha256: "0".repeat(64),
				truncated: false,
				complete: true,
				error: null,
			},
		});
		await run.promise;
		await waitUntilGone(spill.path);
		expect(fs.readFileSync(otherFile, "utf8")).toBe("another session's output");
		running.release();
	});

	it("discards a moved spill's late file where it moved, not at the path the run started with", async () => {
		const settings = Settings.isolated({ "rawSpill.fileMaxBytes": 1000, "rawSpill.sessionMaxBytes": 1000 });
		const oldSession = path.join(tempDir, "old", "session");
		const newSession = path.join(tempDir, "moved", "session");
		const running = new RawSpillCapture();
		await running.plan(settings, { path: path.join(oldSession, "bash-1.txt"), id: "1" });
		const spill = running.executeOptions.rawSpill;
		if (!spill) throw new Error("the first run must spill");
		const startedAt = spill.path;
		fs.writeFileSync(spill.path, Buffer.alloc(300, "x"));
		await fs.promises.mkdir(path.dirname(newSession), { recursive: true });
		const finishMove = beginRawSpillMove(oldSession);
		await fs.promises.rename(oldSession, newSession);
		finishMove(newSession);
		const movedFile = path.join(newSession, "raw", "1.bin");

		// The run settles after its result went out. Its report still carries the path it started with, which the move
		// has left behind, so the discard has to follow the plan's path to where the file is now.
		const run = Promise.withResolvers<{ rawSpill?: BashRawSpillReport }>();
		const markReturned = reportRawSpillWhenSettled(run.promise, running.executeOptions.onRawSpill);
		markReturned();
		run.resolve({
			rawSpill: {
				path: startedAt,
				bytes: 300,
				sha256: "0".repeat(64),
				truncated: false,
				complete: true,
				error: null,
			},
		});
		await run.promise;
		await waitUntilGone(movedFile);
		running.release();
	});

	it("points a running spill at the name it was renumbered to, and discards its late file there", async () => {
		const settings = Settings.isolated({ "rawSpill.fileMaxBytes": 1000, "rawSpill.sessionMaxBytes": 1000 });
		const source = path.join(tempDir, "source", "session");
		const destination = path.join(tempDir, "destination", "session");
		const running = new RawSpillCapture();
		await running.plan(settings, { path: path.join(source, "bash-1.txt"), id: "1" });
		const spill = running.executeOptions.rawSpill;
		if (!spill) throw new Error("the first run must spill");
		const startedAt = spill.path;
		fs.writeFileSync(startedAt, Buffer.alloc(300, "x"));
		// The destination already holds its own raw/1.bin, so the merge renumbers the source's file to raw/2.bin.
		const ownFile = path.join(destination, "raw", "1.bin");
		await fs.promises.mkdir(path.dirname(ownFile), { recursive: true });
		fs.writeFileSync(ownFile, "another session's output");
		const renumbered = path.join(destination, "raw", "2.bin");
		const finishMove = beginRawSpillMove(source);
		await fs.promises.rename(startedAt, renumbered);
		rekeyRawSpillMove(startedAt, renumbered);
		finishMove(destination);
		expect(spill.path).toBe(renumbered);

		// The run settles after its result went out. Its report still carries the path it started with, which the rename
		// has left behind, so the discard has to follow the plan's path to the renumbered file.
		const run = Promise.withResolvers<{ rawSpill?: BashRawSpillReport }>();
		const markReturned = reportRawSpillWhenSettled(run.promise, running.executeOptions.onRawSpill);
		markReturned();
		run.resolve({
			rawSpill: {
				path: startedAt,
				bytes: 300,
				sha256: "0".repeat(64),
				truncated: false,
				complete: true,
				error: null,
			},
		});
		await run.promise;
		await waitUntilGone(renumbered);
		expect(fs.readFileSync(ownFile, "utf8")).toBe("another session's output");
		running.release();
	});
});
