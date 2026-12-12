import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ArtifactManager } from "@oh-my-pi/pi-coding-agent/session/artifacts";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

describe("artifact ids and raw spill files", () => {
	const dirs: string[] = [];

	async function freshDir(): Promise<string> {
		const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "raw-spill-artifact-ids-"));
		dirs.push(dir);
		return dir;
	}

	afterEach(async () => {
		for (const dir of dirs.splice(0)) await removeWithRetries(dir);
	});

	it("continues the id sequence past raw spill files whose artifact logs are gone", async () => {
		const dir = await freshDir();
		await Bun.write(path.join(dir, "raw", "0.bin"), "zero");
		await Bun.write(path.join(dir, "raw", "1.bin"), "one");

		const { id } = await new ArtifactManager(dir).allocatePath("bash");

		expect(id).toBe("2");
	});
});
