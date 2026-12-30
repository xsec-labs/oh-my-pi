/**
 * How much of the MCP tools the model is given up front: `mcp.topLevelTools` keeps the named ones in the
 * request's tool definitions, and `mcp.toolSummaries: false` lists the mounted rest by name alone.
 * Both settings are declared in `./settings.ts` and are process-wide, as in `./mcp-original-name.ts`.
 */
let topLevelTools: ReadonlySet<string> = new Set();
let summaries = true;

/** Applies `mcp.topLevelTools`. */
export function setTopLevelMCPTools(names: readonly string[]): void {
	topLevelTools = new Set(names);
}

/** Applies `mcp.toolSummaries`. */
export function setMCPToolSummaries(next: boolean): void {
	summaries = next;
}

/** Whether the tool registered as `name` stays top-level instead of being mounted under `xd://`. */
export function isTopLevelMCPTool(name: string): boolean {
	return topLevelTools.has(name);
}

/** Whether the prompt list gives each mounted tool its one-line summary. */
export function listsMCPToolSummaries(): boolean {
	return summaries;
}
