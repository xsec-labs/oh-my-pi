import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	embedBuildInfoSource,
	findMatchingBrace,
	patchBiliSingleFile,
	patchInvokedAsScriptSource,
	resolveBuildInfo,
} from "./patch-bili-singlefile";

const REALISTIC_UNPATCHED_INDEX = `import { realpathSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

function invokedAsScript() {
	try {
		const selfPath = realpathSync(fileURLToPath(import.meta.url));
		return process.argv[1] !== undefined && realpathSync(process.argv[1]) === selfPath;
	} catch {
		return false;
	}
}

function readBuildInfo() {
	try {
		const raw = readFileSync(new URL("./build-info.json", import.meta.url), "utf8");
		return JSON.parse(raw);
	} catch {
		return { version: "dev", commit: "unknown" };
	}
}

function main() {
	const info = readBuildInfo();
	if (process.argv.includes("--version")) {
		console.log(\`\${info.version} (\${info.commit})\`);
		return;
	}
	console.log("bili-started");
}

if (invokedAsScript()) {
	main();
}
`;

async function withTempBiliFixture(fn: (dir: string) => Promise<void>): Promise<void> {
	const dir = await mkdtemp(path.join(os.tmpdir(), "xsec-patch-bili-test-"));
	try {
		await fn(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

describe("patch-bili-singlefile", () => {
	it("matches nested braces while skipping strings and comments", () => {
		const sample =
			'function invokedAsScript() { const s = "}"; /* } */ try { return true; } catch { return false; } }';
		const open = sample.indexOf("{");
		expect(findMatchingBrace(sample, open)).toBe(sample.length - 1);
	});

	it("patches both multiline and minified invokedAsScript implementations", () => {
		const multi = patchInvokedAsScriptSource(REALISTIC_UNPATCHED_INDEX);
		expect(multi.patched).toBe(true);
		expect(multi.code).toContain("function invokedAsScript() { return true; }");
		expect(multi.code).not.toContain("realpathSync(fileURLToPath(import.meta.url))");

		const minified =
			"function invokedAsScript(){try{return realpathSync(fileURLToPath(import.meta.url))===realpathSync(process.argv[1])}catch{return!1}}if(invokedAsScript())main();";
		const patchedMin = patchInvokedAsScriptSource(minified);
		expect(patchedMin.patched).toBe(true);
		expect(patchedMin.code).toBe("function invokedAsScript() { return true; }if(invokedAsScript())main();");
	});

	it("embeds version and commit across fallback patterns and rejects dev/unknown", () => {
		const src = 'const a = { version: "dev", commit: "unknown" }; const b = "dev (unknown)";';
		const res = embedBuildInfoSource(src, { version: "0.1.219", commit: "9c4e7d4b" });
		expect(res.count).toBe(3);
		expect(res.code).toContain('version: "0.1.219"');
		expect(res.code).toContain('commit: "9c4e7d4b"');
		expect(res.code).toContain('"0.1.219 (9c4e7d4b)"');

		expect(() => embedBuildInfoSource(src, { version: "dev", commit: "9c4e7d4b" })).toThrow(
			/invalid billion-context version/,
		);
		expect(() => embedBuildInfoSource(src, { version: "0.1.219", commit: "unknown" })).toThrow(
			/invalid billion-context commit/,
		);
	});

	it("resolves version and commit from package.json and dist/build-info.json", async () => {
		await withTempBiliFixture(async dir => {
			await mkdir(path.join(dir, "dist"), { recursive: true });
			await writeFile(
				path.join(dir, "package.json"),
				JSON.stringify({ name: "billion-context", version: "0.1.219" }),
			);
			await writeFile(
				path.join(dir, "dist/build-info.json"),
				JSON.stringify({ version: "0.1.219", commit: "9c4e7d4b" }),
			);
			const info = await resolveBuildInfo({ biliDir: dir });
			expect(info).toEqual({ version: "0.1.219", commit: "9c4e7d4b" });
		});
	});

	it("patches chunk files and compiles a real single-file binary with bun build --compile", async () => {
		await withTempBiliFixture(async dir => {
			await mkdir(path.join(dir, "dist/chunks"), { recursive: true });
			await writeFile(
				path.join(dir, "package.json"),
				JSON.stringify({ name: "billion-context", version: "0.1.219" }),
			);
			await writeFile(path.join(dir, "dist/build-info.json"), JSON.stringify({ commit: "9c4e7d4b" }));
			await writeFile(path.join(dir, "dist/index.js"), REALISTIC_UNPATCHED_INDEX);
			await writeFile(path.join(dir, "dist/chunks/version.js"), 'export const LABEL = "dev (unknown)";\n');

			// Real bun build --compile BEFORE patch: reproduces silent exit bug (§8.1).
			const unpatchedBin = path.join(dir, "bili-unpatched");
			const buildBefore = Bun.spawnSync([
				process.execPath,
				"build",
				"--compile",
				path.join(dir, "dist/index.js"),
				"--outfile",
				unpatchedBin,
			]);
			expect(buildBefore.exitCode).toBe(0);
			const runBefore = Bun.spawnSync([unpatchedBin, "--version"]);
			expect(runBefore.exitCode).toBe(0);
			expect(runBefore.stdout.toString().trim()).toBe("");

			// Apply patch and recompile with real bun build --compile.
			const result = await patchBiliSingleFile({ biliDir: dir });
			expect(result.invokedAsScriptPatched).toBe(true);
			expect(result.buildInfoReplacements).toBe(3);
			expect(result.patchedFiles.length).toBe(2);
			expect(await readFile(path.join(dir, "dist/chunks/version.js"), "utf8")).toContain('"0.1.219 (9c4e7d4b)"');

			const patchedBin = path.join(dir, "bili-patched");
			const buildAfter = Bun.spawnSync([
				process.execPath,
				"build",
				"--compile",
				path.join(dir, "dist/index.js"),
				"--outfile",
				patchedBin,
			]);
			expect(buildAfter.exitCode).toBe(0);
			const runAfter = Bun.spawnSync([patchedBin, "--version"]);
			expect(runAfter.exitCode).toBe(0);
			expect(runAfter.stdout.toString().trim()).toBe("0.1.219 (9c4e7d4b)");
		});
	});

	it("fails fast when invokedAsScript() or build-info fallback is absent", async () => {
		await withTempBiliFixture(async dir => {
			await mkdir(path.join(dir, "dist"), { recursive: true });
			await writeFile(path.join(dir, "package.json"), JSON.stringify({ version: "0.1.219", gitHead: "9c4e7d4b" }));
			await writeFile(path.join(dir, "dist/index.js"), 'console.log("no hook");\n');
			await expect(patchBiliSingleFile({ biliDir: dir })).rejects.toThrow(/invokedAsScript\(\) not found/);

			await writeFile(path.join(dir, "dist/index.js"), "function invokedAsScript() { return false; }\n");
			await expect(patchBiliSingleFile({ biliDir: dir })).rejects.toThrow(/no build-info fallback sites found/);
		});
	});
});
