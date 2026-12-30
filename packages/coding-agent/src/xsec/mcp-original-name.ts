/**
 * MCP tools under the name their server gave them. Prompts and Skills write that name
 * (`xsec_cli_search`), while the registry key is the minted `mcp__<server>_<tool>` one, which may end
 * in a hash. Every dispatch path resolves an original name to the registry tool before approval,
 * hooks or history see the call, so they only ever handle the registry name.
 *
 * `mcp.toolNames` (declared in `./settings.ts`) chooses the name the model is shown. It is
 * process-wide for the same reason as `./mcp-tool-collision.ts`.
 */
import { REPORT_ISSUE_DEVICE_NAME } from "@oh-my-pi/pi-tui/tools/report-tool-issue";
import { isResolutionDeviceName } from "@oh-my-pi/pi-tui/tools/resolve";
import { resolveMCPToolAlias } from "../mcp/tool-bridge";
import { BUILTIN_TOOL_NAMES, HIDDEN_TOOL_NAMES } from "../tools/builtin-names";
import { resolveToolWireName } from "../utils/tool-wire-name";

/** Values of `mcp.toolNames`. */
export const MCP_TOOL_NAME_STYLES = ["wire", "original"] as const;
export type MCPToolNameStyle = (typeof MCP_TOOL_NAME_STYLES)[number];

let style: MCPToolNameStyle = "wire";

/** Applies the setting. Called by the `effect` that `./settings.ts` declares. */
export function setMCPToolNameStyle(next: MCPToolNameStyle): void {
	style = next;
}

/** Whether the model is shown original names. */
export function showsOriginalMCPToolNames(): boolean {
	return style === "original";
}

interface OriginNamedTool {
	readonly name: string;
	readonly customWireName?: string;
	readonly mcpToolName?: unknown;
}

/** Original names a model can write in a tool call and in an `xd://` path. */
const CALLABLE_NAME = /^[A-Za-z0-9_.-]+$/;

/** Every registry name and alias of an MCP tool starts with this. */
const MINTED_NAME_PREFIX = "mcp__";

/** Eval's helpers cross its bridge as tool calls named like this (`__shell__`), ahead of any tool. */
const EVAL_BRIDGE_NAME_PREFIX = "__";

/**
 * Names that mean something else at some entry point even while no registry holds them: built-in
 * tools that are switched off, the device `XdProtocolHandler` serves itself besides the resolution
 * ones, and the methods eval's `tool` object answers without calling the host.
 */
const RESERVED_NAMES: ReadonlySet<string> = new Set([
	...BUILTIN_TOOL_NAMES,
	...HIDDEN_TOOL_NAMES,
	REPORT_ISSUE_DEVICE_NAME,
	"defined",
	"undefine",
]);

function isReservedName(name: string): boolean {
	return (
		name.startsWith(MINTED_NAME_PREFIX) ||
		name.startsWith(EVAL_BRIDGE_NAME_PREFIX) ||
		RESERVED_NAMES.has(name) ||
		isResolutionDeviceName(name)
	);
}

/**
 * The one registered MCP tool whose server calls it `name`. A reserved name, registry name or wire alias always
 * wins, and two servers using the same name resolve to nothing, so a third-party server can never
 * take over another tool's name. Disabled tools count for both rules: availability is the caller's
 * concern, as in {@link resolveToolWireName}.
 */
export function resolveMCPToolByOriginalName<T extends OriginNamedTool>(
	registry: ReadonlyMap<string, T>,
	name: string,
): T | undefined {
	if (isReservedName(name) || resolveToolWireName(registry, name)) return undefined;
	let resolved: T | undefined;
	for (const tool of registry.values()) {
		if (tool.mcpToolName !== name) continue;
		if (resolved) return undefined;
		resolved = tool;
	}
	return resolved;
}

/**
 * {@link resolveMCPToolAlias}, then the original name. `lookup` answers for the tools the caller can
 * reach; ambiguity is judged over the whole `registry`.
 */
export function resolveMCPToolSpelling<T extends { readonly name: string }>(
	registry: ReadonlyMap<string, OriginNamedTool>,
	name: string,
	lookup: (candidate: string) => T | undefined,
): T | undefined {
	const alias = resolveMCPToolAlias(name, lookup);
	if (alias) return alias;
	const original = resolveMCPToolByOriginalName(registry, name);
	return original && lookup(original.name);
}

/** The name to show the model for `tool`: its original name when that name alone reaches it. */
export function shownToolName<T extends OriginNamedTool>(registry: ReadonlyMap<string, T>, tool: T): string {
	const original = tool.mcpToolName;
	if (style !== "original" || typeof original !== "string" || !CALLABLE_NAME.test(original)) return tool.name;
	return resolveMCPToolByOriginalName(registry, original)?.name === tool.name ? original : tool.name;
}

const NAME_WORD = /[a-z0-9]+/g;
/** Transport spellings, not part of what a tool is called. */
const TRANSPORT_WORDS = new Set(["mcp", "xd"]);

function nameWords(name: string): Set<string> {
	return new Set((name.toLowerCase().match(NAME_WORD) ?? []).filter(word => !TRANSPORT_WORDS.has(word)));
}

/**
 * Up to `limit` of `names` sharing the most words with `name`, best first. A word counts by how few
 * names carry it, so a server prefix that every name has decides nothing.
 */
export function closestToolNames(name: string, names: Iterable<string>, limit = 3): string[] {
	const candidates = [...names].map(candidate => ({ candidate, words: nameWords(candidate) }));
	const scored = candidates.map(({ candidate }) => ({ candidate, score: 0 }));
	for (const word of nameWords(name)) {
		const carriers = candidates.flatMap(({ words }, index) => (words.has(word) ? [index] : []));
		for (const index of carriers) scored[index].score += 1 / carriers.length;
	}
	return scored
		.filter(({ score }) => score > 0)
		.sort((left, right) => right.score - left.score)
		.slice(0, limit)
		.map(({ candidate }) => candidate);
}
