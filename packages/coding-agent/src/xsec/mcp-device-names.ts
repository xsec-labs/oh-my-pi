/**
 * `xd://` presentation of MCP tools by original name (`./mcp-original-name.ts`): the grouped prompt
 * list `mcp.toolNames: original` renders instead of upstream's route table, and the rewrite of a
 * device call to the registry name.
 */
import type { BeforeToolCallContext, BeforeToolCallResult } from "@oh-my-pi/pi-agent-core";
import { parseXdUrl, XD_URL_PREFIX } from "@oh-my-pi/pi-tui/tools/xd-url";
import { prompt } from "@oh-my-pi/pi-utils";
import type { MCPXdevGuidanceProjection } from "../session/session-tools";
import { unwrapHashlineHeaderPath } from "../tools/hashline-header-path";
import { listXdevTools, resolveXdevTool, type XdevState } from "../tools/xdev";
import { resolveMCPToolByOriginalName, shownToolName, showsOriginalMCPToolNames } from "./mcp-original-name";
import { listsMCPToolSummaries } from "./mcp-tool-presentation";
import mcpToolListTemplate from "./mcp-tool-list.md" with { type: "text" };

/** The host's own server. Its tools come first, before those of plugins and user servers. */
const HOST_SERVER = "xsec";

/**
 * Every mounted MCP tool, host server first and then by server name, labelled with the name the model
 * calls it by. Takes the place of the bounded upstream projection, which leaves out what sorts last.
 * Undefined while the model is shown registry names.
 */
export function projectOriginalMCPToolNames(state: XdevState | undefined): MCPXdevGuidanceProjection | undefined {
	if (!showsOriginalMCPToolNames()) return undefined;
	const mappings = (state ? listXdevTools(state) : []).flatMap(tool => {
		if (!state || !("mcpServerName" in tool) || !("mcpToolName" in tool)) return [];
		const { mcpServerName, mcpToolName } = tool;
		if (typeof mcpServerName !== "string" || typeof mcpToolName !== "string") return [];
		return [
			{
				mcpServerName,
				mcpToolName,
				name: tool.name,
				label: shownToolName(state.tools, tool),
				path: `${XD_URL_PREFIX}${tool.name}`,
			},
		];
	});
	mappings.sort((left, right) => serverOrder(left.mcpServerName, right.mcpServerName));
	return { mappings, hasOmittedMappings: false };
}

function serverOrder(left: string, right: string): number {
	if (left === right) return 0;
	if (left === HOST_SERVER) return -1;
	if (right === HOST_SERVER) return 1;
	return left < right ? -1 : 1;
}

/** Renders {@link projectOriginalMCPToolNames} for the prompt; undefined while registry names are shown or no MCP tool is mounted. */
export function renderOriginalMCPToolNames(
	projection: MCPXdevGuidanceProjection,
	summaries: ReadonlyMap<string, string> | undefined,
): string | undefined {
	if (!showsOriginalMCPToolNames() || projection.mappings.length === 0) return undefined;
	const showSummaries = listsMCPToolSummaries();
	const servers: { name: string; tools: { name: string; summary?: string }[] }[] = [];
	for (const mapping of projection.mappings) {
		// A server name is configuration a plugin can set: keep it to one plain heading line.
		const name = mapping.mcpServerName.replace(/[^\w.:-]+/g, "_");
		if (servers.at(-1)?.name !== name) servers.push({ name, tools: [] });
		servers.at(-1)?.tools.push({ name: mapping.label, summary: summaries?.get(mapping.name) });
	}
	return prompt.render(mcpToolListTemplate, { servers, showSummaries }).trim();
}

/**
 * `names` without the mounted MCP tools while {@link renderOriginalMCPToolNames} lists them: that list
 * tells the model eval can call them, so the eval description need not repeat every name.
 */
export function withoutListedMCPTools(names: string[], state: XdevState | undefined): string[] {
	const listed = new Set(projectOriginalMCPToolNames(state)?.mappings.map(mapping => mapping.label));
	return listed.size === 0 ? names : names.filter(name => !listed.has(name));
}

/**
 * `args` of a `write` whose `xd://` path uses an original name, with the registry name in its place;
 * undefined for every other call. Approval rules, hooks and history match on the registry name, so
 * the rewrite must come before all of them.
 */
export function canonicalDeviceArgs(
	state: XdevState | undefined,
	toolName: string,
	args: unknown,
): Record<string, unknown> | undefined {
	if (!state || toolName !== "write" || typeof args !== "object" || args === null) return undefined;
	const path = "path" in args ? args.path : undefined;
	const device = typeof path === "string" ? parseXdUrl(unwrapHashlineHeaderPath(path))?.name : undefined;
	if (!device || !resolveMCPToolByOriginalName(state.tools, device)) return undefined;
	const tool = resolveXdevTool(state, device);
	return tool && { ...args, path: `${XD_URL_PREFIX}${tool.name}` };
}

type BeforeToolCall = (ctx: BeforeToolCallContext, signal?: AbortSignal) => Promise<BeforeToolCallResult | undefined>;

/**
 * Runs the session's `beforeToolCall` on the canonical device call, and returns that call to the loop
 * so what is displayed, persisted and executed carries the registry name too.
 */
export function withCanonicalDeviceCall(state: () => XdevState | undefined, inner: BeforeToolCall): BeforeToolCall {
	return async (ctx, signal) => {
		const args = canonicalDeviceArgs(state(), ctx.tool.name, ctx.args);
		if (!args) return inner(ctx, signal);
		const result = await inner({ ...ctx, args }, signal);
		return { ...result, args: result?.args ?? args };
	};
}
