#!/usr/bin/env bun
/**
 * Patches a downloaded billion-context (`bili`) package before `bun build --compile`
 * so the compiled single-file binary:
 * 1. Executes `main()` instead of exiting silently (`invokedAsScript()` uses
 *    `realpathSync(fileURLToPath(import.meta.url))` which throws under Bun compile's `$bunfs`), and
 * 2. Reports its real `version` and `commit` instead of `dev (unknown)` when `build-info.json`
 *    cannot be read from disk relative to `import.meta.url`.
 *
 * Usage:
 *   bun scripts/xsec/patch-bili-singlefile.ts <bili-dir> [--version <ver>] [--commit <sha>] [--entry <relpath>]
 */
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import * as path from "node:path";

const DEFAULT_ENTRY = "dist/index.js";
const DEFAULT_BUILD_INFO_REL = "dist/build-info.json";
const DEFAULT_CHUNKS_REL = "dist/chunks";
const INVOKED_FN_PATTERN = /\bfunction\s+invokedAsScript\s*\([^)]*\)\s*\{/;
const DEV_VERSION_FALLBACK = "dev";
const UNKNOWN_COMMIT_FALLBACK = "unknown";

export interface BuildInfo {
	readonly version: string;
	readonly commit: string;
}

export interface PatchOptions {
	readonly biliDir: string;
	readonly entryRelPath?: string;
	readonly version?: string;
	readonly commit?: string;
}

export interface PatchResult {
	readonly entryPath: string;
	readonly buildInfo: BuildInfo;
	readonly patchedFiles: readonly string[];
	readonly invokedAsScriptPatched: boolean;
	readonly buildInfoReplacements: number;
}

/**
 * Finds the matching closing brace for the `{` at `openBraceIndex`, respecting string literals
 * and line/block comments so nested `try { ... } catch { ... }` blocks are replaced cleanly.
 */
export function findMatchingBrace(source: string, openBraceIndex: number): number {
	if (source[openBraceIndex] !== "{") {
		throw new Error(`expected '{' at index ${openBraceIndex}`);
	}
	let depth = 0;
	for (let i = openBraceIndex; i < source.length; i++) {
		const ch = source[i];
		const next = source[i + 1];
		if (ch === "/" && next === "/") {
			i = skipLineComment(source, i + 2);
			continue;
		}
		if (ch === "/" && next === "*") {
			i = skipBlockComment(source, i + 2);
			continue;
		}
		if (ch === '"' || ch === "'" || ch === "`") {
			i = skipStringLiteral(source, i, ch);
			continue;
		}
		if (ch === "{") depth++;
		else if (ch === "}") {
			depth--;
			if (depth === 0) return i;
		}
	}
	throw new Error("unterminated block while scanning invokedAsScript()");
}

function skipLineComment(source: string, start: number): number {
	const nl = source.indexOf("\n", start);
	return nl === -1 ? source.length - 1 : nl;
}

function skipBlockComment(source: string, start: number): number {
	const end = source.indexOf("*/", start);
	if (end === -1) throw new Error("unterminated block comment");
	return end + 1;
}

function skipStringLiteral(source: string, start: number, quote: string): number {
	for (let i = start + 1; i < source.length; i++) {
		if (source[i] === "\\") {
			i++;
			continue;
		}
		if (source[i] === quote) return i;
	}
	throw new Error("unterminated string literal");
}

/** Replaces `function invokedAsScript(...) { ... }` with `function invokedAsScript() { return true; }`. */
export function patchInvokedAsScriptSource(source: string): { code: string; patched: boolean } {
	const match = INVOKED_FN_PATTERN.exec(source);
	if (!match || match.index === undefined) {
		return { code: source, patched: false };
	}
	const openBrace = source.indexOf("{", match.index);
	const closeBrace = findMatchingBrace(source, openBrace);
	const replacement = "function invokedAsScript() { return true; }";
	const code = `${source.slice(0, match.index)}${replacement}${source.slice(closeBrace + 1)}`;
	return { code, patched: true };
}

/**
 * Embeds concrete `version` and `commit` values into known billion-context build-info fallback sites
 * (`version: "dev"`, `commit: "unknown"`, `"dev (unknown)"`).
 */
export function embedBuildInfoSource(source: string, info: BuildInfo): { code: string; count: number } {
	validateBuildInfo(info);
	let code = source;
	let count = 0;

	const replacements: ReadonlyArray<[RegExp, string]> = [
		[/(['"`])dev \(unknown\)\1/g, JSON.stringify(`${info.version} (${info.commit})`)],
		[/(\bversion\s*:\s*)(['"`])dev\2/g, `$1${JSON.stringify(info.version)}`],
		[/(\bcommit\s*:\s*)(['"`])unknown\2/g, `$1${JSON.stringify(info.commit)}`],
		[/(\bversion\s*\?\?\s*)(['"`])dev\2/g, `$1${JSON.stringify(info.version)}`],
		[/(\bcommit\s*\?\?\s*)(['"`])unknown\2/g, `$1${JSON.stringify(info.commit)}`],
	];

	for (const [pattern, replacement] of replacements) {
		code = code.replace(pattern, (...args: unknown[]) => {
			count++;
			const fullMatch = String(args[0]);
			const firstGroup = typeof args[1] === "string" ? args[1] : "";
			return replacement.includes("$1") ? replacement.replace("$1", firstGroup) : fullMatch && replacement;
		});
	}
	return { code, count };
}

export function validateBuildInfo(info: BuildInfo): void {
	const version = info.version.trim();
	const commit = info.commit.trim();
	if (version === "" || version === DEV_VERSION_FALLBACK || version === UNKNOWN_COMMIT_FALLBACK) {
		throw new Error(`invalid billion-context version "${info.version}"`);
	}
	if (commit === "" || commit === UNKNOWN_COMMIT_FALLBACK) {
		throw new Error(`invalid billion-context commit "${info.commit}"`);
	}
}

export async function resolveBuildInfo(options: PatchOptions): Promise<BuildInfo> {
	const pkg = await readOptionalJson(path.join(options.biliDir, "package.json"));
	const buildInfoJson = await readOptionalJson(path.join(options.biliDir, DEFAULT_BUILD_INFO_REL));

	const version = firstNonEmpty(options.version, buildInfoJson?.version, pkg?.version);
	const commit = firstNonEmpty(
		options.commit,
		buildInfoJson?.commit,
		buildInfoJson?.gitCommit,
		pkg?.gitHead,
		pkg?.commit,
	);
	const info: BuildInfo = { version, commit };
	validateBuildInfo(info);
	return info;
}

function firstNonEmpty(...values: unknown[]): string {
	for (const value of values) {
		if (typeof value === "string" && value.trim() !== "") {
			return value.trim();
		}
	}
	return "";
}

async function readOptionalJson(filePath: string): Promise<Record<string, unknown> | undefined> {
	let raw: string;
	try {
		raw = await readFile(filePath, "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return undefined;
		throw error;
	}
	const parsed: unknown = JSON.parse(raw);
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error(`expected JSON object in ${filePath}`);
	}
	return parsed as Record<string, unknown>;
}

async function collectBundleFiles(biliDir: string, entryPath: string): Promise<string[]> {
	const files = [entryPath];
	const chunksDir = path.join(biliDir, DEFAULT_CHUNKS_REL);
	try {
		const info = await stat(chunksDir);
		if (!info.isDirectory()) return files;
		for (const name of (await readdir(chunksDir)).sort()) {
			if (name.endsWith(".js") || name.endsWith(".mjs")) {
				files.push(path.join(chunksDir, name));
			}
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	return files;
}

/**
 * Patches `biliDir` in place before `bun build --compile`.
 * Fails fast if `invokedAsScript()` or any build-info site cannot be found.
 */
export async function patchBiliSingleFile(options: PatchOptions): Promise<PatchResult> {
	const biliDir = path.resolve(options.biliDir);
	const entryPath = path.join(biliDir, options.entryRelPath ?? DEFAULT_ENTRY);
	const buildInfo = await resolveBuildInfo({ ...options, biliDir });
	const files = await collectBundleFiles(biliDir, entryPath);

	let invokedAsScriptPatched = false;
	let buildInfoReplacements = 0;
	const patchedFiles: string[] = [];

	for (const filePath of files) {
		const original = await readFile(filePath, "utf8");
		const invoked = patchInvokedAsScriptSource(original);
		if (invoked.patched) invokedAsScriptPatched = true;
		const embedded = embedBuildInfoSource(invoked.code, buildInfo);
		buildInfoReplacements += embedded.count;
		if (embedded.code !== original) {
			await writeFile(filePath, embedded.code, "utf8");
			patchedFiles.push(filePath);
		}
	}

	if (!invokedAsScriptPatched) {
		throw new Error(`invokedAsScript() not found in ${entryPath} or ${DEFAULT_CHUNKS_REL}`);
	}
	if (buildInfoReplacements === 0) {
		throw new Error(`no build-info fallback sites found in ${entryPath} or ${DEFAULT_CHUNKS_REL}`);
	}
	return { entryPath, buildInfo, patchedFiles, invokedAsScriptPatched, buildInfoReplacements };
}

function parseCliArgs(argv: readonly string[]): PatchOptions {
	let biliDir = "";
	let version: string | undefined;
	let commit: string | undefined;
	let entryRelPath: string | undefined;

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--version") version = argv[++i];
		else if (arg === "--commit") commit = argv[++i];
		else if (arg === "--entry") entryRelPath = argv[++i];
		else if (!arg.startsWith("-") && biliDir === "") biliDir = arg;
		else throw new Error(`unexpected argument: ${arg}`);
	}
	if (biliDir === "") {
		throw new Error(
			"usage: bun scripts/xsec/patch-bili-singlefile.ts <bili-dir> [--version <ver>] [--commit <sha>] [--entry <relpath>]",
		);
	}
	return { biliDir, version, commit, entryRelPath };
}

if (import.meta.main) {
	const options = parseCliArgs(process.argv.slice(2));
	const result = await patchBiliSingleFile(options);
	console.log(
		`patched ${result.patchedFiles.length} file(s) for single-file bili ${result.buildInfo.version} (${result.buildInfo.commit})`,
	);
}
