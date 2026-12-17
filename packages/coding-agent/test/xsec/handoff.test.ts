import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { type AuthBrokerServerHandle, startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import { expandEnvVarsDeep } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { loadAllMCPConfigs } from "@oh-my-pi/pi-coding-agent/mcp/config";
import { discoverAuthStorage, resolveAuthBrokerConfig } from "@oh-my-pi/pi-coding-agent/session/auth-broker-config";
import { readHandoffValue, resetHandoffCacheForTests, takeHandoff } from "@oh-my-pi/pi-coding-agent/xsec/handoff";
import { TempDir } from "@oh-my-pi/pi-utils";

const HANDOFF_CACHE_KEY = Symbol.for("xsec.handoff.values");
const PRIVATE_FILE_MODE = 0o600;
const SAVED_ENV_KEYS = [
	"XSEC_OMP_HANDOFF_PATH",
	"OMP_AUTH_BROKER_URL",
	"OMP_AUTH_BROKER_TOKEN",
	"OMP_AUTH_BROKER_SNAPSHOT_TTL_MS",
	"XSEC_MANAGED_KB_BROKER_TOKEN",
	"PI_CODING_AGENT_DIR",
] as const;

type EnvKey = (typeof SAVED_ENV_KEYS)[number];

interface BrokerFixture {
	handle: AuthBrokerServerHandle;
	storage: AuthStorage;
}

async function writeHandoffFile(dir: TempDir, name: string, payload: string): Promise<string> {
	const filePath = dir.join(name);
	await Bun.write(filePath, payload);
	fs.chmodSync(filePath, PRIVATE_FILE_MODE);
	return filePath;
}

async function readChildEnvironment(): Promise<string> {
	const child = Bun.spawn(["/usr/bin/env"], { stdout: "pipe", stderr: "pipe" });
	const output = await new Response(child.stdout).text();
	const exitCode = await child.exited;
	expect(exitCode).toBe(0);
	return output;
}

describe("xsec handoff token delivery", () => {
	let tempDir: TempDir;
	const brokers: BrokerFixture[] = [];
	const savedEnv: Partial<Record<EnvKey, string>> = {};

	beforeEach(() => {
		tempDir = TempDir.createSync("@xsec-handoff-");
		resetHandoffCacheForTests();
		for (const key of SAVED_ENV_KEYS) {
			const existing = process.env[key];
			if (existing !== undefined) savedEnv[key] = existing;
			else delete savedEnv[key];
			delete process.env[key];
		}
		process.env.OMP_AUTH_BROKER_SNAPSHOT_TTL_MS = "0";
		process.env.PI_CODING_AGENT_DIR = tempDir.join("agent");
		fs.mkdirSync(process.env.PI_CODING_AGENT_DIR, { recursive: true });
	});

	afterEach(async () => {
		resetHandoffCacheForTests();
		for (const broker of brokers.splice(0)) {
			await broker.handle.close();
			broker.storage.close();
		}
		for (const key of SAVED_ENV_KEYS) {
			const original = savedEnv[key];
			if (original === undefined) delete process.env[key];
			else process.env[key] = original;
		}
		tempDir.removeSync();
	});

	it("consumes and unlinks XSEC_OMP_HANDOFF_PATH once and shares the cache with Desktop extensions", async () => {
		const handoffPath = await writeHandoffFile(
			tempDir,
			"handoff.json",
			JSON.stringify({
				OMP_AUTH_BROKER_TOKEN: "broker-secret-1",
				XSEC_MANAGED_KB_BROKER_TOKEN: "kb-secret-1",
				XSEC_APPROVAL_TOKEN: "approval-secret-1",
			}),
		);
		process.env.XSEC_OMP_HANDOFF_PATH = handoffPath;

		const first = takeHandoff();
		expect(first).toEqual({
			OMP_AUTH_BROKER_TOKEN: "broker-secret-1",
			XSEC_MANAGED_KB_BROKER_TOKEN: "kb-secret-1",
			XSEC_APPROVAL_TOKEN: "approval-secret-1",
		});
		expect(process.env.XSEC_OMP_HANDOFF_PATH).toBeUndefined();
		expect(fs.existsSync(handoffPath)).toBe(false);
		expect((globalThis as Record<symbol, unknown>)[HANDOFF_CACHE_KEY]).toBe(first);
		expect(readHandoffValue("XSEC_APPROVAL_TOKEN")).toBe("approval-secret-1");
		expect(readHandoffValue("MISSING_TOKEN")).toBeUndefined();
	});

	it("returns an empty map without poisoning the cache when XSEC_OMP_HANDOFF_PATH is unset", () => {
		expect(takeHandoff()).toEqual({});
		expect((globalThis as Record<symbol, unknown>)[HANDOFF_CACHE_KEY]).toBeUndefined();
	});

	it("fails fast without leaking the path when the handoff file is missing or unreadable", () => {
		const missingPath = tempDir.join("secret-dir/missing-handoff.json");
		process.env.XSEC_OMP_HANDOFF_PATH = missingPath;
		expect(() => takeHandoff()).toThrow("xSec OMP handoff unreadable (ENOENT)");
		expect(process.env.XSEC_OMP_HANDOFF_PATH).toBeUndefined();

		const dirPath = tempDir.join("secret-dir-as-file");
		fs.mkdirSync(dirPath, { recursive: true });
		process.env.XSEC_OMP_HANDOFF_PATH = dirPath;
		try {
			takeHandoff();
			throw new Error("expected takeHandoff to throw on directory path");
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			expect(message).toMatch(/^xSec OMP handoff unreadable \(/);
			expect(message).not.toContain(dirPath);
		}
	});

	it("unlinks malformed handoff files and throws invalid xSec OMP handoff", async () => {
		for (const [name, payload] of [
			["broken.json", "{not-json"],
			["array.json", JSON.stringify(["a"])],
			["non-string.json", JSON.stringify({ OMP_AUTH_BROKER_TOKEN: 123 })],
		] as const) {
			resetHandoffCacheForTests();
			const filePath = await writeHandoffFile(tempDir, name, payload);
			process.env.XSEC_OMP_HANDOFF_PATH = filePath;
			expect(() => takeHandoff()).toThrow("invalid xSec OMP handoff");
			expect(fs.existsSync(filePath)).toBe(false);
			expect(process.env.XSEC_OMP_HANDOFF_PATH).toBeUndefined();
		}
	});

	it("expands MCP ${XSEC_MANAGED_KB_BROKER_TOKEN} from handoff with env and extraEnv precedence", async () => {
		const handoffPath = await writeHandoffFile(
			tempDir,
			"mcp-handoff.json",
			JSON.stringify({ XSEC_MANAGED_KB_BROKER_TOKEN: "kb-handoff-token" }),
		);
		process.env.XSEC_OMP_HANDOFF_PATH = handoffPath;

		const projectDir = tempDir.join("project");
		const mcpPath = path.join(projectDir, ".omp", "mcp.json");
		await Bun.write(
			mcpPath,
			JSON.stringify({
				mcpServers: {
					"xsec-managed-kb": {
						type: "http",
						url: "http://127.0.0.1:18080/mcp",
						headers: {
							Authorization: "Bearer ${XSEC_MANAGED_KB_BROKER_TOKEN}",
							"X-Unset": "${UNSET_HANDOFF_VAR}",
						},
					},
				},
			}),
		);

		const loaded = await loadAllMCPConfigs(projectDir, { enableProjectConfig: true, filterExa: false });
		const kbServer = loaded.configs["xsec-managed-kb"];
		expect(kbServer?.type).toBe("http");
		if (kbServer?.type === "http") {
			expect(kbServer.headers?.Authorization).toBe("Bearer kb-handoff-token");
			expect(kbServer.headers?.["X-Unset"]).toBe("${UNSET_HANDOFF_VAR}");
		}

		expect(
			expandEnvVarsDeep("Bearer ${XSEC_MANAGED_KB_BROKER_TOKEN}", {
				XSEC_MANAGED_KB_BROKER_TOKEN: "extra-wins",
			}),
		).toBe("Bearer extra-wins");

		process.env.XSEC_MANAGED_KB_BROKER_TOKEN = "env-wins";
		expect(expandEnvVarsDeep("Bearer ${XSEC_MANAGED_KB_BROKER_TOKEN}")).toBe("Bearer env-wins");
	});

	it("authenticates against a real loopback auth broker via handoff without exposing tokens to subprocesses", async () => {
		const brokerToken = "handoff-broker-secret-token";
		const kbToken = "handoff-kb-secret-token";
		const dbPath = tempDir.join("broker-store.db");
		const serverStorage = new AuthStorage(await SqliteAuthCredentialStore.open(dbPath));
		await serverStorage.credentials.set("xsec-handoff-provider", {
			type: "api_key",
			key: "provider-api-key-from-broker",
		});
		const handle = startAuthBroker({
			storage: serverStorage,
			bind: "127.0.0.1:0",
			bearerTokens: [brokerToken],
			disableRefresher: true,
		});
		brokers.push({ handle, storage: serverStorage });

		// Write a decoy config.yml token to prove handoff takes precedence over config.yml.
		await Bun.write(
			path.join(process.env.PI_CODING_AGENT_DIR!, "config.yml"),
			`auth.broker.url: ${handle.url}\nauth.broker.token: stale-config-token\n`,
		);
		const handoffPath = await writeHandoffFile(
			tempDir,
			"broker-handoff.json",
			JSON.stringify({
				OMP_AUTH_BROKER_TOKEN: brokerToken,
				XSEC_MANAGED_KB_BROKER_TOKEN: kbToken,
			}),
		);
		process.env.OMP_AUTH_BROKER_URL = handle.url;
		process.env.XSEC_OMP_HANDOFF_PATH = handoffPath;

		const resolved = await resolveAuthBrokerConfig();
		expect(resolved).toEqual({ url: handle.url, token: brokerToken });
		expect(fs.existsSync(handoffPath)).toBe(false);

		const clientStorage = await discoverAuthStorage(process.env.PI_CODING_AGENT_DIR);
		try {
			const apiKey = await clientStorage.getApiKey("xsec-handoff-provider");
			expect(apiKey).toBe("provider-api-key-from-broker");
		} finally {
			clientStorage.close();
		}

		const childEnv = await readChildEnvironment();
		expect(childEnv).not.toContain(brokerToken);
		expect(childEnv).not.toContain(kbToken);
		expect(childEnv).not.toContain("OMP_AUTH_BROKER_TOKEN=");
		expect(childEnv).not.toContain("XSEC_MANAGED_KB_BROKER_TOKEN=");
		expect(childEnv).not.toContain("XSEC_OMP_HANDOFF_PATH=");
	});
});
