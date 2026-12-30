/**
 * Settings the fork declares. `config/all-settings.ts` imports this module, so these settings exist
 * wherever the registry does, including `--config` overlays. They have no settings-panel entry:
 * Desktop sets them through the `--config` file it passes to OMP.
 */
import { effect, register } from "../config/registry";
import { MCP_TOOL_NAME_STYLES, setMCPToolNameStyle } from "./mcp-original-name";
import { MCP_TOOL_NAME_COLLISION_MODES, setMCPToolNameCollisionMode } from "./mcp-tool-collision";
import { setMCPToolSummaries, setTopLevelMCPTools } from "./mcp-tool-presentation";
import { setDisabledBuiltinSecretPatterns } from "./secret-builtin-patterns";
import { DEFAULT_MIN_OBFUSCATE_LENGTH, setMinObfuscateLength } from "./secret-min-length";

/**
 * `keep-first` (default): warn and keep the stable winner, as upstream does. `error`: fail tool loading.
 * An unknown value in a config file follows upstream's rule for every enum setting: a warning, and the
 * default applies. The fork adds no validation of its own.
 */
export const cfgMcpToolNameCollision = register({
	id: "mcp.toolNameCollision",
	type: "enum",
	values: MCP_TOOL_NAME_COLLISION_MODES,
	default: "keep-first",
});
effect(cfgMcpToolNameCollision, setMCPToolNameCollisionMode);

/**
 * The name the model is shown for an MCP tool. `wire` (default): the registry name, in upstream's bounded
 * route table. `original`: the name its server gave it, in one list of every mounted tool grouped by server.
 * Both spellings can be called under either value. The behaviour lives in `./mcp-original-name.ts` and
 * `./mcp-device-names.ts`.
 */
export const cfgMcpToolNames = register({
	id: "mcp.toolNames",
	type: "enum",
	values: MCP_TOOL_NAME_STYLES,
	default: "wire",
});
effect(cfgMcpToolNames, setMCPToolNameStyle);

const NO_TOOLS: readonly string[] = [];

/**
 * MCP tools the model calls directly, with their schemas in every request, instead of through `xd://`.
 * Registry names (`mcp__<server>_<tool>`), because only those say which server a tool belongs to. Default:
 * none. A name no server provides has no effect. The behaviour lives in `./mcp-tool-presentation.ts`.
 */
export const cfgMcpTopLevelTools = register({
	id: "mcp.topLevelTools",
	type: "array",
	default: NO_TOOLS,
});
effect(cfgMcpTopLevelTools, setTopLevelMCPTools);

/**
 * Whether the list `mcp.toolNames: original` renders gives each tool its one-line summary. `true` (default).
 * `false`: names alone, and the model reads `xd://` for the summaries.
 */
export const cfgMcpToolSummaries = register({
	id: "mcp.toolSummaries",
	type: "boolean",
	default: true,
});
effect(cfgMcpToolSummaries, setMCPToolSummaries);

/**
 * `all` (default): upstream's discovery, which also probes built-in and local providers and the
 * models.dev catalog. `configured`: discovery contacts only the providers listed in models.yml.
 * The behaviour lives in `./model-discovery.ts`.
 */
export const cfgModelsDiscovery = register({
	id: "models.discovery",
	type: "enum",
	values: ["all", "configured"] as const,
	default: "all",
});

const NO_BUILTIN_PATTERNS: readonly string[] = [];

/**
 * Built-in secret patterns (`secrets/patterns.ts`, by `name`) that the obfuscator leaves out. Default: none.
 * A name that is not a built-in pattern makes building the obfuscator throw, so the session does not start.
 * `Credential` also turns off pi-ai's credential rewrite for the same shapes. The behaviour lives in
 * `./secret-builtin-patterns.ts`.
 */
export const cfgSecretsDisabledBuiltinPatterns = register({
	id: "secrets.disabledBuiltinPatterns",
	type: "array",
	default: NO_BUILTIN_PATTERNS,
});
effect(cfgSecretsDisabledBuiltinPatterns, setDisabledBuiltinSecretPatterns);

/**
 * The shortest plain or regex match, in UTF-16 units, the obfuscator masks. Default 8, upstream's value. Any value
 * that is not an integer of 1 or more makes building the obfuscator throw, so the session does not start. The
 * behaviour lives in `./secret-min-length.ts`.
 */
export const cfgSecretsMinObfuscateLength = register({
	id: "secrets.minObfuscateLength",
	type: "number",
	default: DEFAULT_MIN_OBFUSCATE_LENGTH,
});
effect(cfgSecretsMinObfuscateLength, setMinObfuscateLength);

/**
 * Further repetitions the loop guard tolerates after its corrective steer before it ends the run with an
 * explanation. Applies to identical tool calls, tool-call cycles and repeated prose. `0` never stops the run.
 * The behaviour lives in `./loop-breaker.ts`.
 */
export const cfgToolCallLoopGuardHardLimit = register({
	id: "model.toolCallLoopGuard.hardLimit",
	type: "number",
	default: 3,
});

/**
 * Raw output spill (`./raw-spill.ts`): the bytes a command wrote are kept on disk before any sanitizing.
 * `enabled` turns it off for every run. The three caps are bytes: one file, one session's `raw/` directory,
 * and every `raw/` directory under `totalRoot` (Desktop passes its sessions root; empty means this session only).
 */
export const cfgRawSpillEnabled = register({
	id: "rawSpill.enabled",
	type: "boolean",
	default: true,
});

export const cfgRawSpillFileMaxBytes = register({
	id: "rawSpill.fileMaxBytes",
	type: "number",
	default: 256 * 1024 * 1024,
});

export const cfgRawSpillSessionMaxBytes = register({
	id: "rawSpill.sessionMaxBytes",
	type: "number",
	default: 2 * 1024 * 1024 * 1024,
});

export const cfgRawSpillTotalMaxBytes = register({
	id: "rawSpill.totalMaxBytes",
	type: "number",
	default: 20 * 1024 * 1024 * 1024,
});

export const cfgRawSpillTotalRoot = register({
	id: "rawSpill.totalRoot",
	type: "string",
	default: "",
});
