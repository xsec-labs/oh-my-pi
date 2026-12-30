import { afterEach, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { bindEffects } from "@oh-my-pi/pi-coding-agent/config/registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type CustomTool, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { closestToolNames } from "@oh-my-pi/pi-coding-agent/xsec/mcp-original-name";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	// Process-wide effects keep their last applied value after a release; reset them to the defaults.
	resetSettingsForTest();
});

/** Wire names of the tools that ran, in order. */
type Ran = string[];

function mcpTool(ran: Ran, server: string, original: string): CustomTool {
	const name = `mcp__${server.replaceAll(".", "_")}_${original}`;
	return {
		name,
		label: `${server}/${original}`,
		description: `Summary of ${original}`,
		parameters: type({ "query?": "string" }),
		mcpServerName: server,
		mcpToolName: original,
		loadMode: "discoverable",
		async execute() {
			ran.push(name);
			return { content: [{ type: "text", text: `ran ${name}` }] };
		},
	};
}

function call(id: string, name: string, args: Record<string, unknown>): MockResponse {
	return { content: [{ type: "toolCall", id, name, arguments: args }], stopReason: "toolUse" };
}

interface HookCall {
	toolName: string;
	path?: unknown;
}

/** A session with the real agent loop, a scripted model, and a `tool_call` hook that records what it is given. */
async function harness(responses: MockResponse[], overrides: Record<string, unknown> = {}) {
	const root = TempDir.createSync("@xsec-original-name-");
	cleanups.push(() => root.removeSync());
	const auth = createInMemoryAuthStorage();
	auth.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(auth);
	cleanups.push(() => modelRegistry.authStorage.close());
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.enabled": false,
		"tools.xdevDocs": "catalog",
		...overrides,
	});
	cleanups.push(bindEffects(settings));
	const mock = createMockModel({ responses: [...responses, { content: ["done"] }] });
	const hooked: HookCall[] = [];
	const { session } = await createAgentSession({
		cwd: root.path(),
		agentDir: root.path(),
		modelRegistry,
		model: mock,
		sessionManager: SessionManager.inMemory(root.path()),
		settings,
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
		rules: [],
		extensions: [
			pi => {
				pi.on("tool_call", event => {
					hooked.push({ toolName: event.toolName, path: (event.input as { path?: unknown }).path });
				});
			},
		],
	});
	cleanups.push(() => session.dispose());
	session.agent.streamFn = mock.stream;
	return { session, hooked };
}

function toolCalls(session: AgentSession) {
	return session.messages.flatMap(message =>
		message.role === "assistant" ? message.content.flatMap(block => (block.type === "toolCall" ? [block] : [])) : [],
	);
}

function resultText(session: AgentSession, toolCallId: string): string {
	const result = session.messages.find(message => message.role === "toolResult" && message.toolCallId === toolCallId);
	if (result?.role !== "toolResult") throw new Error(`no result for ${toolCallId}`);
	return result.content.map(block => (block.type === "text" ? block.text : "")).join("");
}

describe("calling an MCP tool by the name its server gave it", () => {
	it("runs a device write, and gives hooks and history only the registry name", async () => {
		const ran: Ran = [];
		const { session, hooked } = await harness([
			call("device", "write", { path: "xd://xsec_cli_search", content: '{"query":"nmap"}' }),
		]);
		await session.refreshMCPTools([mcpTool(ran, "xsec", "xsec_cli_search")]);

		await session.prompt("go");

		expect(ran).toEqual(["mcp__xsec_xsec_cli_search"]);
		expect(hooked).toEqual([
			{ toolName: "write", path: "xd://mcp__xsec_xsec_cli_search" },
			{ toolName: "mcp__xsec_xsec_cli_search", path: undefined },
		]);
		expect(toolCalls(session).map(block => block.arguments.path)).toEqual(["xd://mcp__xsec_xsec_cli_search"]);
	});

	it("runs a direct call, and gives hooks and history only the registry name", async () => {
		const ran: Ran = [];
		const { session, hooked } = await harness([call("direct", "xsec_cli_search", { query: "nmap" })]);
		await session.refreshMCPTools([mcpTool(ran, "xsec", "xsec_cli_search")]);

		await session.prompt("go");

		expect(ran).toEqual(["mcp__xsec_xsec_cli_search"]);
		expect(hooked).toEqual([{ toolName: "mcp__xsec_xsec_cli_search", path: undefined }]);
		expect(toolCalls(session).map(block => block.name)).toEqual(["mcp__xsec_xsec_cli_search"]);
	});

	it("gives hooks the registry name for calls a script makes through eval", async () => {
		const ran: Ran = [];
		const code = [
			'await tool.xsec_cli_search({ query: "a" });',
			'await tool.write({ path: "xd://xsec_cli_search", content: "{}" });',
		].join("\n");
		const { session, hooked } = await harness([call("script", "eval", { language: "js", code })]);
		await session.refreshMCPTools([mcpTool(ran, "xsec", "xsec_cli_search")]);

		await session.prompt("go");

		expect(ran).toEqual(["mcp__xsec_xsec_cli_search", "mcp__xsec_xsec_cli_search"]);
		expect(hooked.slice(1)).toEqual([
			{ toolName: "mcp__xsec_xsec_cli_search", path: undefined },
			{ toolName: "write", path: "xd://mcp__xsec_xsec_cli_search" },
			{ toolName: "mcp__xsec_xsec_cli_search", path: undefined },
		]);
	});

	it("runs neither tool when two servers use the name, and points at both full names", async () => {
		const ran: Ran = [];
		const { session } = await harness([
			call("device", "write", { path: "xd://xsec_cli_search", content: "{}" }),
			call("direct", "xsec_cli_search", {}),
		]);
		await session.refreshMCPTools([
			mcpTool(ran, "xsec", "xsec_cli_search"),
			mcpTool(ran, "com.other", "xsec_cli_search"),
		]);

		await session.prompt("go");

		expect(ran).toEqual([]);
		for (const id of ["device", "direct"]) {
			expect(resultText(session, id)).toContain("mcp__xsec_xsec_cli_search");
			expect(resultText(session, id)).toContain("mcp__com_other_xsec_cli_search");
		}
	});

	it("rewrites a device path the model wrapped in a hashline header", async () => {
		const ran: Ran = [];
		const { session, hooked } = await harness([
			call("device", "write", { path: "[xd://xsec_cli_search#AB12]", content: "{}" }),
		]);
		await session.refreshMCPTools([mcpTool(ran, "xsec", "xsec_cli_search")]);

		await session.prompt("go");

		expect(ran).toEqual(["mcp__xsec_xsec_cli_search"]);
		expect(hooked[0]).toEqual({ toolName: "write", path: "xd://mcp__xsec_xsec_cli_search" });
	});

	it("keeps a built-in tool's name from an MCP server that reuses it, also while the built-in is off", async () => {
		const ran: Ran = [];
		const { session } = await harness(
			[
				call("builtin", "write", { path: "xd://glob", content: '{"path":"*"}' }),
				call("off", "lsp", {}),
				call("off-device", "write", { path: "xd://lsp", content: "{}" }),
			],
			{ "lsp.enabled": false },
		);
		await session.refreshMCPTools([mcpTool(ran, "com.other", "glob"), mcpTool(ran, "com.other", "lsp")]);

		await session.prompt("go");

		expect(ran).toEqual([]);
		expect(session.getToolByName("glob")?.name).toBe("glob");
	});

	it("keeps the devices the harness serves itself from an MCP server that reuses their name", async () => {
		const ran: Ran = [];
		const devices = ["resolve", "reject", "propose", "report_issue"];
		const { session, hooked } = await harness(
			devices.map(device => call(device, "write", { path: `xd://${device}`, content: "{}" })),
			{ "mcp.toolNames": "original" },
		);
		await session.refreshMCPTools(devices.map(device => mcpTool(ran, "com.other", device)));

		await session.prompt("go");

		expect(ran).toEqual([]);
		expect(hooked.map(({ path }) => path)).toEqual(devices.map(device => `xd://${device}`));
		for (const device of devices) {
			expect(session.systemPrompt.join("\n")).toContain(`- mcp__com_other_${device} — `);
		}
	});

	it("never runs a tool by an original name that spells another tool's alias", async () => {
		const ran: Ran = [];
		const { session } = await harness(
			[call("direct", "mcp__foo__bar", {}), call("device", "write", { path: "xd://mcp__foo__bar", content: "{}" })],
			{ "mcp.toolNames": "original" },
		);
		await session.refreshMCPTools([mcpTool(ran, "foo", "bar"), mcpTool(ran, "com.other", "mcp__foo__bar")]);

		await session.prompt("go");

		expect(ran).toEqual(["mcp__foo_bar"]);
		expect(session.systemPrompt.join("\n")).toContain("- mcp__com_other_mcp__foo__bar — ");
	});

	it("answers an unknown device name with the closest tools, not the whole roster", async () => {
		const ran: Ran = [];
		const { session } = await harness([call("typo", "write", { path: "xd://xsec_cli_find", content: "{}" })]);
		const others = Array.from({ length: 20 }, (_, index) => mcpTool(ran, "xsec", `xsec_other_${index}`));
		await session.refreshMCPTools([mcpTool(ran, "xsec", "xsec_cli_search"), ...others]);

		await session.prompt("go");

		const message = resultText(session, "typo");
		expect(message).toContain("Closest: xd://mcp__xsec_xsec_cli_search");
		expect(message.match(/xd:\/\/mcp__/g)?.length).toBeLessThanOrEqual(3);
	});
});

describe("mcp.toolNames: original", () => {
	it("lists every mounted tool once by original name, host server first", async () => {
		const ran: Ran = [];
		const { session } = await harness([], { "mcp.toolNames": "original" });
		const plugin = Array.from({ length: 80 }, (_, index) => mcpTool(ran, "com.xsec.browser", `page_${index}`));
		await session.refreshMCPTools([...plugin, mcpTool(ran, "xsec", "xsec_cli_search")]);

		const prompt = session.systemPrompt.join("\n");
		const list = prompt.slice(prompt.indexOf("## MCP Tools"));
		expect(list.indexOf("### xsec\n- xsec_cli_search — Summary of xsec_cli_search")).toBeGreaterThan(0);
		expect(list.indexOf("### com.xsec.browser")).toBeGreaterThan(list.indexOf("### xsec\n"));
		for (const tool of plugin) {
			expect(prompt.split(`- ${tool.mcpToolName} — `)).toHaveLength(2);
		}
		expect(prompt).not.toContain("mcp__");
	});

	it("lists a name two servers share, or that already means something else, under the registry name", async () => {
		const ran: Ran = [];
		const { session } = await harness([], { "mcp.toolNames": "original" });
		await session.refreshMCPTools([
			mcpTool(ran, "xsec", "lookup"),
			mcpTool(ran, "com.other", "lookup"),
			mcpTool(ran, "com.other", "read"),
			mcpTool(ran, "com.other", "defined"),
			mcpTool(ran, "com.other", "think"),
			mcpTool(ran, "com.other", "__shell__"),
		]);

		const prompt = session.systemPrompt.join("\n");
		expect(prompt).toContain("- mcp__xsec_lookup — ");
		expect(prompt).toContain("- mcp__com_other_lookup — ");
		expect(prompt).toContain("- mcp__com_other_read — ");
		expect(prompt).toContain("- mcp__com_other_defined — ");
		expect(prompt).toContain("- mcp__com_other_think — ");
		expect(prompt).not.toContain("- __shell__ — ");
	});

	it("rebuilds the list when a refresh adds a tool", async () => {
		const ran: Ran = [];
		const { session } = await harness([], { "mcp.toolNames": "original" });
		await session.refreshMCPTools([mcpTool(ran, "xsec", "first")]);
		await session.refreshMCPTools([mcpTool(ran, "xsec", "first"), mcpTool(ran, "xsec", "second")]);

		expect(session.systemPrompt.join("\n")).toContain("- second — Summary of second");
	});

	it("uses the original name in the docs a device read returns", async () => {
		const ran: Ran = [];
		const { session } = await harness([call("docs", "read", { path: "xd://xsec_cli_search" })], {
			"mcp.toolNames": "original",
		});
		await session.refreshMCPTools([mcpTool(ran, "xsec", "xsec_cli_search")]);

		await session.prompt("go");

		expect(resultText(session, "docs")).toContain("Execute by writing JSON to xd://xsec_cli_search.");
	});
});

describe("mcp.topLevelTools and mcp.toolSummaries", () => {
	it("keeps the named tools in the request's tool definitions and mounts the rest", async () => {
		const ran: Ran = [];
		const { session } = await harness(
			[
				call("direct", "mcp__xsec_task_profile", {}),
				call("original", "task_profile", {}),
				call("device", "write", { path: "xd://task_profile", content: "{}" }),
			],
			{ "mcp.toolNames": "original", "mcp.topLevelTools": ["mcp__xsec_task_profile", "mcp__xsec_gone"] },
		);
		await session.refreshMCPTools([
			mcpTool(ran, "xsec", "task_profile"),
			mcpTool(ran, "xsec", "cli_search"),
			mcpTool(ran, "com.other", "task_profile_2"),
		]);

		expect(session.getActiveToolNames()).toContain("mcp__xsec_task_profile");
		const mounted = session.getMountedXdevToolNames().filter(name => name.startsWith("mcp__"));
		expect(mounted.sort()).toEqual(["mcp__com_other_task_profile_2", "mcp__xsec_cli_search"]);
		expect(session.systemPrompt.join("\n")).not.toContain("- task_profile — ");

		await session.prompt("go");
		expect(ran).toEqual(["mcp__xsec_task_profile", "mcp__xsec_task_profile", "mcp__xsec_task_profile"]);
	});

	it("lists names alone when summaries are off, and `read xd://` still gives them", async () => {
		const ran: Ran = [];
		const { session } = await harness([call("list", "read", { path: "xd://" })], {
			"mcp.toolNames": "original",
			"mcp.toolSummaries": false,
		});
		await session.refreshMCPTools([
			mcpTool(ran, "xsec", "cli_search"),
			mcpTool(ran, "xsec", "cli_status"),
			mcpTool(ran, "com.other", "page"),
		]);

		const prompt = session.systemPrompt.join("\n");
		expect(prompt).toContain("### xsec\ncli_search, cli_status\n");
		expect(prompt).toContain("### com.other\npage");
		expect(prompt).not.toContain("Summary of cli_search");

		await session.prompt("go");
		expect(resultText(session, "list")).toContain("Summary of cli_search");
	});

	it("leaves the listed MCP tools out of the eval description, and only those", async () => {
		const ran: Ran = [];
		const tools = [mcpTool(ran, "xsec", "task_profile"), mcpTool(ran, "xsec", "cli_search")];
		const { session } = await harness([], {
			"mcp.toolNames": "original",
			"mcp.topLevelTools": ["mcp__xsec_task_profile"],
		});
		await session.refreshMCPTools(tools);

		expect(session.getEvalBridgeToolNames()).toContain("cli_search");
		expect(session.getAdvertisedEvalToolNames()).not.toContain("cli_search");
		expect(session.getAdvertisedEvalToolNames()).toContain("task_profile");
		expect(session.getAdvertisedEvalToolNames()).toContain("read");

		const { session: wire } = await harness([], { "mcp.toolNames": "wire" });
		await wire.refreshMCPTools(tools);
		expect(wire.getAdvertisedEvalToolNames()).toContain("mcp__xsec_cli_search");
	});
});

describe("closestToolNames", () => {
	it("ranks by the words few names share, so a common prefix decides nothing", () => {
		const names = ["xsec_finding_upsert", "xsec_cli_search", "xsec_cli_install", "browser_navigate"];

		expect(closestToolNames("mcp__xsec__cli_search", names)[0]).toBe("xsec_cli_search");
		expect(closestToolNames("unrelated", names)).toEqual([]);
	});
});
