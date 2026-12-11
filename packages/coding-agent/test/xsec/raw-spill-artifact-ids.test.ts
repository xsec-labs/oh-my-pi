import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ArtifactManager } from "@oh-my-pi/pi-coding-agent/session/artifacts";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";

describe("artifact ids and raw spill files", () => {
	const dirs: string[] = [];

	function freshDir(): string {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "raw-spill-artifact-ids-"));
		dirs.push(dir);
		return dir;
	}

	afterEach(() => {
		for (const dir of dirs.splice(0)) removeSyncWithRetries(dir);
	});

	it("continues the id sequence past raw spill files whose artifact logs are gone", async () => {
		const dir = freshDir();
		fs.mkdirSync(path.join(dir, "raw"), { recursive: true });
		fs.writeFileSync(path.join(dir, "raw", "0.bin"), "zero");
		fs.writeFileSync(path.join(dir, "raw", "1.bin"), "one");

		const { id } = await new ArtifactManager(dir).allocatePath("bash");

		expect(id).toBe("2");
	});
});
