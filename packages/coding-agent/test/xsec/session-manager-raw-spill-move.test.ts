import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type BashRawSpillReport, RawSpillCapture } from "@oh-my-pi/pi-coding-agent/xsec/raw-spill";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";
import { makeAssistantMessage } from "../session-manager/helpers";

// The artifacts directory of a session file: `<id>.jsonl` keeps its artifacts in `<id>/`.
function artifactsOf(sessionFile: string | undefined): string {
	if (!sessionFile) throw new Error("the session has a file");
	return sessionFile.slice(0, -".jsonl".length);
}

// The `details.rawSpill.path` of every entry that has one, in order.
function spillPathsIn(entries: readonly unknown[]): string[] {
	const paths: string[] = [];
	for (const entry of entries) {
		const spilled = (entry as { message?: { details?: { rawSpill?: { path?: unknown } } } }).message?.details
			?.rawSpill;
		if (typeof spilled?.path === "string") paths.push(spilled.path);
	}
	return paths;
}

// The entries the session file holds on disk right now.
function entriesOnDisk(sessionFile: string | undefined): unknown[] {
	if (!sessionFile) throw new Error("the session has a file");
	return fs
		.readFileSync(sessionFile, "utf8")
		.trim()
		.split("\n")
		.map(line => JSON.parse(line) as unknown);
}

// A late discard runs in the background, so a test waits for the file to go; a file still there after the wait fails.
async function waitUntilGone(file: string): Promise<void> {
	for (let attempt = 0; attempt < 200; attempt++) {
		if (!(await Bun.file(file).exists())) return;
		await Bun.sleep(5);
	}
	throw new Error(`still on disk after the wait: ${file}`);
}

// A session whose first run spilled 300 bytes to raw/1.bin, and whose tool result names that spill in the session.
async function sessionWithSpill(tempDir: string) {
	const settings = Settings.isolated({ "rawSpill.fileMaxBytes": 1000, "rawSpill.sessionMaxBytes": 1000 });
	const cwd = path.join(tempDir, "project");
	fs.mkdirSync(cwd, { recursive: true });
	const manager = SessionManager.create(cwd, path.join(tempDir, "sessions", "a"));
	manager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
	manager.appendMessage(makeAssistantMessage());
	const artifacts = artifactsOf(manager.getSessionFile());
	const running = new RawSpillCapture();
	await running.plan(settings, { path: path.join(artifacts, "bash-1.txt"), id: "1" });
	const spill = running.executeOptions.rawSpill;
	if (!spill) throw new Error("the first run must spill");
	fs.writeFileSync(spill.path, Buffer.alloc(300, "x"));
	const report: BashRawSpillReport = {
		path: spill.path,
		bytes: 300,
		sha256: "0".repeat(64),
		truncated: false,
		complete: true,
		error: null,
	};
	running.executeOptions.onRawSpill(report);
	manager.appendMessage({
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "bash",
		content: [{ type: "text", text: "ok" }],
		details: { rawSpill: running.details() },
		isError: false,
		timestamp: 2,
	});
	return { settings, cwd, manager, artifacts, running, spill, report };
}

describe("SessionManager.moveTo and running raw spills", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "raw-spill-move-"));
	});

	afterEach(() => {
		if (fs.existsSync(tempDir)) removeSyncWithRetries(tempDir);
	});

	it("keeps a running spill's budget when moveTo moves the session's artifacts directory", async () => {
		const settings = Settings.isolated({ "rawSpill.fileMaxBytes": 1000, "rawSpill.sessionMaxBytes": 1000 });
		const cwd = path.join(tempDir, "project");
		fs.mkdirSync(cwd, { recursive: true });
		const manager = SessionManager.create(cwd, path.join(tempDir, "sessions", "a"));
		const before = artifactsOf(manager.getSessionFile());
		const running = new RawSpillCapture();
		await running.plan(settings, { path: path.join(before, "bash-1.txt"), id: "1" });
		const spill = running.executeOptions.rawSpill;
		if (!spill) throw new Error("the first run must spill");
		fs.writeFileSync(spill.path, Buffer.alloc(300, "x"));

		await manager.moveTo(cwd, path.join(tempDir, "sessions", "b"));

		const after = artifactsOf(manager.getSessionFile());
		expect(after).not.toBe(before);
		expect(fs.existsSync(path.join(after, "raw", "1.bin"))).toBe(true);
		// The running writer can still add 700 bytes, so the moved session has no budget left.
		const next = new RawSpillCapture();
		await next.plan(settings, { path: path.join(after, "bash-2.txt"), id: "2" });
		expect(next.executeOptions.rawSpill).toBeUndefined();
		running.release();
	});

	it("renumbers a moved raw spill whose name the destination has, and points the spill's references at the new name", async () => {
		const { cwd, manager, artifacts, running, spill, report } = await sessionWithSpill(tempDir);
		const destination = path.join(tempDir, "sessions", "b");
		const destinationArtifacts = path.join(destination, path.basename(artifacts));
		// Another session's raw/1.bin already sits where the moved session's own file would go.
		const ownFile = path.join(destinationArtifacts, "raw", "1.bin");
		fs.mkdirSync(path.dirname(ownFile), { recursive: true });
		fs.writeFileSync(ownFile, "another session's output");

		await manager.moveTo(cwd, destination);

		const renumbered = path.join(destinationArtifacts, "raw", "2.bin");
		expect(fs.readFileSync(ownFile, "utf8")).toBe("another session's output");
		expect(fs.statSync(renumbered).size).toBe(300);
		expect(spill.path).toBe(renumbered);
		expect(running.details()).toMatchObject({ path: "raw/2.bin", bytes: 300 });
		expect(spillPathsIn(manager.getEntries())).toEqual(["raw/2.bin"]);
		expect(spillPathsIn(entriesOnDisk(manager.getSessionFile()))).toEqual(["raw/2.bin"]);

		// The run settles after its result went out: its late file is discarded where it now is, and the other file stays.
		running.executeOptions.onRawSpill(report, true);
		await waitUntilGone(renumbered);
		expect(fs.readFileSync(ownFile, "utf8")).toBe("another session's output");
		running.release();
	});

	it("skips an id that a run planned in the destination holds before its file exists", async () => {
		const { settings, cwd, manager, artifacts, running, spill } = await sessionWithSpill(tempDir);
		const destination = path.join(tempDir, "sessions", "b");
		const destinationArtifacts = path.join(destination, path.basename(artifacts));
		const ownFile = path.join(destinationArtifacts, "raw", "1.bin");
		fs.mkdirSync(path.dirname(ownFile), { recursive: true });
		fs.writeFileSync(ownFile, "another session's output");
		// A run planned in the destination holds raw/2.bin from the moment it is planned; its file does not exist yet.
		const planned = new RawSpillCapture();
		await planned.plan(settings, { path: path.join(destinationArtifacts, "bash-2.txt"), id: "2" });
		const plannedSpill = planned.executeOptions.rawSpill;
		if (!plannedSpill) throw new Error("the planned run must spill");

		await manager.moveTo(cwd, destination);

		const moved = path.join(destinationArtifacts, "raw", "3.bin");
		expect(fs.statSync(moved).size).toBe(300);
		expect(fs.existsSync(path.join(destinationArtifacts, "raw", "2.bin"))).toBe(false);
		expect(spill.path).toBe(moved);
		expect(plannedSpill.path).toBe(path.join(destinationArtifacts, "raw", "2.bin"));
		planned.release();
		running.release();
	});
	it("skips an artifact id that the destination's logs use when it renumbers a moved raw spill", async () => {
		const { cwd, manager, artifacts, running, spill } = await sessionWithSpill(tempDir);
		const destination = path.join(tempDir, "sessions", "b");
		const destinationArtifacts = path.join(destination, path.basename(artifacts));
		fs.mkdirSync(path.join(destinationArtifacts, "raw"), { recursive: true });
		fs.writeFileSync(path.join(destinationArtifacts, "raw", "1.bin"), "another session's output");
		// The destination's log takes id 2, so the moved spill must not be renumbered to raw/2.bin.
		fs.writeFileSync(path.join(destinationArtifacts, "2.bash.log"), "another session's log");

		await manager.moveTo(cwd, destination);

		const moved = path.join(destinationArtifacts, "raw", "3.bin");
		expect(fs.statSync(moved).size).toBe(300);
		expect(fs.existsSync(path.join(destinationArtifacts, "raw", "2.bin"))).toBe(false);
		expect(fs.readFileSync(path.join(destinationArtifacts, "raw", "1.bin"), "utf8")).toBe("another session's output");
		expect(fs.readFileSync(path.join(destinationArtifacts, "2.bash.log"), "utf8")).toBe("another session's log");
		expect(spill.path).toBe(moved);
		expect(spillPathsIn(manager.getEntries())).toEqual(["raw/3.bin"]);
		running.release();
	});
});
