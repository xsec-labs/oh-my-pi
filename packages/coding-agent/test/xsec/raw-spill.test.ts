import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	type BashRawSpillReport,
	isRawSpillMember,
	noteRawSpillWritten,
	planRawSpill,
	RawSpillCapture,
	RawSpillWriter,
	rawSpillDetails,
	releaseRawSpill,
	reportRawSpillWhenSettled,
	waitForRawSpillSettle,
} from "@oh-my-pi/pi-coding-agent/xsec/raw-spill";
import { isEnoent, removeSyncWithRetries, removeWithRetries } from "@oh-my-pi/pi-utils";

function sha256(bytes: Uint8Array): string {
	return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

// The discard of a late report runs in the background, so a test waits for the file to go.
async function waitUntilGone(file: string): Promise<void> {
	for (let attempt = 0; attempt < 200 && (await Bun.file(file).exists()); attempt++) {
		await Bun.sleep(5);
	}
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
		reportRawSpillWhenSettled(run.promise, capture.executeOptions.onRawSpill, () => false);
		run.resolve({ rawSpill: report });
		await run.promise;
		capture.release();

		expect(capture.details()).toEqual({
			path: file,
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
		reportRawSpillWhenSettled(run.promise, capture.executeOptions.onRawSpill, () => true);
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
		reportRawSpillWhenSettled(run.promise, capture.executeOptions.onRawSpill, () => true);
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

describe("RawSpillWriter partial writes", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "raw-spill-partial-"));
	});

	afterEach(() => {
		if (fs.existsSync(tempDir)) removeSyncWithRetries(tempDir);
	});

	it("counts the bytes a failed write already put on disk in the size and the sha256", () => {
		const file = path.join(tempDir, "partial.bin");
		const writer = new RawSpillWriter({ path: file, maxBytes: 100 });
		const realWriteSync = fs.writeSync;
		let calls = 0;
		const spy = vi.spyOn(fs, "writeSync").mockImplementation(((
			fd: number,
			data: Uint8Array,
			offset: number,
			length: number,
		) => {
			calls++;
			if (calls > 1) throw new Error("disk full");
			return realWriteSync(fd, data, offset, Math.min(length, 3));
		}) as typeof fs.writeSync);
		try {
			writer.write("abcdef");
		} finally {
			spy.mockRestore();
		}
		const report = writer.close();

		expect(report.bytes).toBe(3);
		expect(report.sha256).toBe(sha256(Buffer.from("abc")));
		expect(report.error).toBe("disk full");
		expect(report.complete).toBe(false);
		expect(fs.readFileSync(file)).toEqual(Buffer.from("abc"));
	});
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
		const root = path.join(tempDir, "sessions");
		const settings = Settings.isolated({
			"rawSpill.fileMaxBytes": 1000,
			"rawSpill.sessionMaxBytes": 10_000,
			"rawSpill.totalMaxBytes": 1000,
			"rawSpill.totalRoot": root,
		});
		const planA = await planRawSpill(settings, { path: path.join(root, "a", "artifacts", "bash-1.txt"), id: "1" });
		if (planA.kind !== "spill") throw new Error(`expected a spill, got ${planA.kind}`);
		const fileA = planA.options.path;
		// A's raw file exists and is still empty when the scan reads it.
		await Bun.write(fileA, Buffer.alloc(0));

		const realLstat = fs.promises.lstat.bind(fs.promises);
		let finished = false;
		const spy = vi.spyOn(fs.promises, "lstat").mockImplementation((async (file: fs.PathLike) => {
			const stats = await realLstat(file);
			if (!finished && String(file) === fileA) {
				// A finishes after the scan read its size: the bytes land on disk and A's budget hold is released.
				finished = true;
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
			}
			return stats;
		}) as unknown as typeof fs.promises.lstat);
		// Move past the scan cache so planB rescans the total instead of reusing planA's stale scan.
		const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 11_000);
		try {
			const planB = await planRawSpill(settings, { path: path.join(root, "b", "artifacts", "bash-1.txt"), id: "1" });

			expect(planB.kind).toBe("spill");
			if (planB.kind === "spill") expect(planB.options.maxBytes).toBe(400);
		} finally {
			clock.mockRestore();
			spy.mockRestore();
		}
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

	// Plan A's file is empty when the session scan reads it. A then finishes with 1000 bytes and its hold is
	// released, all inside that read. Returns the plan made for B, which is planned right after.
	async function planBWhileAFinishesDuringTheScan(settings: Settings, sessionDir: string) {
		const planA = await planRawSpill(settings, { path: path.join(sessionDir, "bash-1.txt"), id: "1" });
		if (planA.kind !== "spill") throw new Error(`expected a spill, got ${planA.kind}`);
		const fileA = planA.options.path;
		await Bun.write(fileA, Buffer.alloc(0));

		const realLstat = fs.promises.lstat.bind(fs.promises);
		let finished = false;
		const spy = vi.spyOn(fs.promises, "lstat").mockImplementation((async (file: fs.PathLike) => {
			const stats = await realLstat(file);
			if (!finished && String(file) === fileA) {
				finished = true;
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
			}
			return stats;
		}) as unknown as typeof fs.promises.lstat);
		try {
			return await planRawSpill(settings, { path: path.join(sessionDir, "bash-2.txt"), id: "2" });
		} finally {
			spy.mockRestore();
		}
	}

	it("does not plan past the session cap when a spill finishes during the session scan", async () => {
		const settings = Settings.isolated({ "rawSpill.fileMaxBytes": 1000, "rawSpill.sessionMaxBytes": 1000 });

		const planB = await planBWhileAFinishesDuringTheScan(settings, path.join(tempDir, "session"));

		expect(planB.kind).toBe("quota");
	});

	it("does not plan past the session cap under a total root when a spill finishes during the session scan", async () => {
		const root = path.join(tempDir, "sessions");
		const settings = Settings.isolated({
			"rawSpill.fileMaxBytes": 1000,
			"rawSpill.sessionMaxBytes": 1000,
			"rawSpill.totalMaxBytes": 100_000,
			"rawSpill.totalRoot": root,
		});

		const planB = await planBWhileAFinishesDuringTheScan(settings, path.join(root, "project", "session"));

		expect(planB.kind).toBe("quota");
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
			path: "/x/raw/1.bin",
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
});
