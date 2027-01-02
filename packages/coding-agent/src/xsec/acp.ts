import type { ImageContent } from "@oh-my-pi/pi-ai";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { RequestError } from "@oh-my-pi/pi-utils/acp";
import type { AgentSession } from "../session/agent-session";
import { type GoalControlRequest, controlGoal, isGoalControlAction, readGoal } from "./goal";
import type { JobsHub } from "./jobs";
import {
	askSide,
	cancelSide,
	SIDE_ASK_METHOD,
	SIDE_CANCEL_METHOD,
	type SideAskRequest,
	type SideNotify,
} from "./side-chat";
import { SIDE_OPTIONS_METHOD, sideOptions } from "./side-chat-model";
import type { SubagentHub } from "./subagents";
import { buildContextComposition, COMPOSITION_SCHEMA_VERSION } from "./usage-composition";

export * from "./acp-continue";

const SESSION_CAPABILITIES_METHOD = "_xsec/session/capabilities";
const SESSION_GOAL_GET_METHOD = "_xsec/session/goal/get";
const SESSION_GOAL_CONTROL_METHOD = "_xsec/session/goal/control";
const CONTEXT_SNAPSHOT_METHOD = "_xsec/context/snapshot";
const SUBAGENT_LIST_METHOD = "_xsec/subagent/list";
const SUBAGENT_WATCH_METHOD = "_xsec/subagent/watch";
const SUBAGENT_UNWATCH_METHOD = "_xsec/subagent/unwatch";
const SUBAGENT_MESSAGE_METHOD = "_xsec/subagent/message";
const SUBAGENT_STOP_METHOD = "_xsec/subagent/stop";
const JOB_LIST_METHOD = "_xsec/job/list";
const JOB_OUTPUT_METHOD = "_xsec/job/output";
const JOB_STOP_METHOD = "_xsec/job/stop";

const MAX_QUESTION_IMAGES = 8;
/** The question's own and its history's together. */
const MAX_SIDE_IMAGES = 20;

/**
 * Resolves an ACP session id to its live session and, for what the host asked for, its subagent and job hubs.
 * Throws ACP's not-found error for an unknown id.
 */
type SessionLookup = (sessionId: string) => { session: AgentSession; subagents?: SubagentHub; jobs?: JobsHub };

/** Extension request params and results are JSON objects. */
type ExtObject = { [key: string]: unknown };

/** Whether an extension method belongs to the fork's `_xsec/` namespace. */
export function isXsecExtMethod(method: string): boolean {
	return method.startsWith("_xsec/");
}

/**
 * Runs an `_xsec/` extension method. An `_xsec/` method this fork does not implement is
 * method-not-found (-32601), so a client can tell a missing method from a failed one.
 */
export async function handleXsecExtMethod(
	method: string,
	params: ExtObject,
	lookupSession: SessionLookup,
	notify: SideNotify,
): Promise<ExtObject> {
	switch (method) {
		case SESSION_CAPABILITIES_METHOD:
			return sessionCapabilities(params, lookupSession);
		case SESSION_GOAL_GET_METHOD:
			return await sessionGoalGet(params, lookupSession);
		case SESSION_GOAL_CONTROL_METHOD:
			return await sessionGoalControl(params, lookupSession);
		case CONTEXT_SNAPSHOT_METHOD:
			return contextSnapshot(params, lookupSession);
		case SUBAGENT_LIST_METHOD:
		case SUBAGENT_WATCH_METHOD:
		case SUBAGENT_UNWATCH_METHOD:
		case SUBAGENT_MESSAGE_METHOD:
		case SUBAGENT_STOP_METHOD:
			return await subagentMethod(method, params, lookupSession);
		case JOB_LIST_METHOD:
		case JOB_OUTPUT_METHOD:
		case JOB_STOP_METHOD:
			return jobMethod(method, params, lookupSession);
		case SIDE_ASK_METHOD:
			return sideAsk(params, lookupSession, notify);
		case SIDE_CANCEL_METHOD:
			return sideCancel(params, lookupSession);
		case SIDE_OPTIONS_METHOD:
			return sideOptions(lookupSession(sessionIdParam(method, params)).session);
		default:
			throw RequestError.methodNotFound(method);
	}
}

/**
 * Reads the `sessionId` every `_xsec/session/*` method names. Extension requests reach the
 * agent unvalidated, so params can be null or not an object.
 */
function sessionIdParam(method: string, params: ExtObject): string {
	if (typeof params !== "object" || params === null) {
		throw RequestError.invalidParams({ method }, "params must be an object");
	}
	const sessionId = params.sessionId;
	if (typeof sessionId !== "string" || sessionId.length === 0) {
		throw RequestError.invalidParams({ method }, "sessionId must be a non-empty string");
	}
	return sessionId;
}

function stringParam(method: string, params: ExtObject, name: string): string {
	const value = params[name];
	if (typeof value !== "string" || value.length === 0) {
		throw RequestError.invalidParams({ method }, `${name} must be a non-empty string`);
	}
	return value;
}

/** `_xsec/subagent/*`, see `subagents.ts`. Without the host's opt-in the methods do not exist. */
async function subagentMethod(method: string, params: ExtObject, lookup: SessionLookup): Promise<ExtObject> {
	const hub = lookup(sessionIdParam(method, params)).subagents;
	if (!hub) throw RequestError.methodNotFound(method);
	switch (method) {
		case SUBAGENT_LIST_METHOD:
			return { agents: await hub.list() };
		case SUBAGENT_WATCH_METHOD:
			return { watchId: await hub.watch(stringParam(method, params, "agentId")) };
		case SUBAGENT_UNWATCH_METHOD:
			hub.unwatch(stringParam(method, params, "watchId"));
			return {};
		case SUBAGENT_MESSAGE_METHOD:
			await hub.message(
				stringParam(method, params, "agentId"),
				stringParam(method, params, "messageId"),
				stringParam(method, params, "text"),
			);
			return { accepted: true };
		default:
			return { stopped: await hub.stop(stringParam(method, params, "agentId")) };
	}
}

/** `_xsec/job/*`, see `jobs.ts`. Without the host's opt-in the methods do not exist. */
function jobMethod(method: string, params: ExtObject, lookup: SessionLookup): ExtObject {
	const hub = lookup(sessionIdParam(method, params)).jobs;
	if (!hub) throw RequestError.methodNotFound(method);
	switch (method) {
		case JOB_LIST_METHOD:
			return { jobs: hub.list() };
		case JOB_OUTPUT_METHOD: {
			const output = hub.output(stringParam(method, params, "jobId"));
			if (!output) throw RequestError.invalidParams({ method }, "jobId names no job of this session");
			return { ...output };
		}
		default:
			return { stopped: hub.stop(stringParam(method, params, "jobId")) };
	}
}

/**
 * Lists the tools the session has enabled: `getEnabledToolNames()` filtered over
 * `getAllToolInfos()`. `inputSchema` is the wire JSON Schema of each tool's parameters.
 * `ToolInfo` in this release carries no output schema or annotations, so the entries omit them.
 */
function sessionCapabilities(params: ExtObject, lookupSession: SessionLookup): ExtObject {
	const { session } = lookupSession(sessionIdParam(SESSION_CAPABILITIES_METHOD, params));
	const enabled = new Set(session.getEnabledToolNames());
	const tools = session
		.getAllToolInfos()
		.filter(tool => enabled.has(tool.name))
		.map(tool => ({
			name: tool.name,
			description: tool.description,
			inputSchema: toolWireSchema(tool),
			source: tool.sourceInfo.source,
		}));
	return { tools };
}

/** `{ goal }`: the session's goal as Desktop reads it, or null when the session has none. */
async function sessionGoalGet(params: ExtObject, lookupSession: SessionLookup): Promise<ExtObject> {
	const { session } = lookupSession(sessionIdParam(SESSION_GOAL_GET_METHOD, params));
	return { goal: await readGoal(session) };
}

/**
 * `{ goal }` after the action: `{ sessionId, action, objective? }` where `action` is one of
 * create, edit, pause, resume or drop. `objective` is required for create and edit and
 * refused for the other actions.
 */
async function sessionGoalControl(params: ExtObject, lookupSession: SessionLookup): Promise<ExtObject> {
	const sessionId = sessionIdParam(SESSION_GOAL_CONTROL_METHOD, params);
	const request = goalControlRequest(params);
	const { session } = lookupSession(sessionId);
	return { goal: await controlGoal(session, request) };
}

function goalControlRequest(params: ExtObject): GoalControlRequest {
	const { action, objective } = params;
	const method = SESSION_GOAL_CONTROL_METHOD;
	if (!isGoalControlAction(action)) {
		throw RequestError.invalidParams({ method }, "action must be one of create, edit, pause, resume, drop");
	}
	if (objective !== undefined && objective !== null && typeof objective !== "string") {
		throw RequestError.invalidParams({ method }, "objective must be a string when provided");
	}
	const text = typeof objective === "string" ? objective.trim() : "";
	if (action === "create" || action === "edit") {
		if (!text) throw RequestError.invalidParams({ method }, `${action} needs a non-empty objective`);
		return { action, objective: text };
	}
	if (text) throw RequestError.invalidParams({ method }, `${action} does not accept an objective`);
	return { action };
}

/**
 * `{ schemaVersion, model, contextWindow, usedTokens, composition }`: how the context the session would send
 * next splits by part. Names and numbers only, no text. `usedTokens` is the provider-anchored count when the
 * session has one; `composition.estimatedTokens` is the tokenizer's estimate of the same context.
 */
function contextSnapshot(params: ExtObject, lookupSession: SessionLookup): ExtObject {
	const { session } = lookupSession(sessionIdParam(CONTEXT_SNAPSHOT_METHOD, params));
	const usage = session.getContextUsage();
	const model = session.model;
	return {
		schemaVersion: COMPOSITION_SCHEMA_VERSION,
		model: model ? { provider: model.provider, id: model.id } : null,
		contextWindow: usage?.contextWindow ?? model?.contextWindow ?? null,
		usedTokens: usage?.tokens ?? null,
		composition: buildContextComposition(session),
	};
}

/** Takes a side chat question; the answer follows as `_xsec/session/side/update` notifications. */
function sideAsk(params: ExtObject, lookupSession: SessionLookup, notify: SideNotify): ExtObject {
	const request = sideAskRequest(params);
	askSide(lookupSession(request.sessionId).session, request, notify);
	return {};
}

function sideCancel(params: ExtObject, lookupSession: SessionLookup): ExtObject {
	const sessionId = sessionIdParam(SIDE_CANCEL_METHOD, params);
	const topicId = textParam(SIDE_CANCEL_METHOD, params, "topicId");
	return { cancelled: cancelSide(lookupSession(sessionId).session, topicId) };
}

function sideAskRequest(params: ExtObject): SideAskRequest {
	const method = SIDE_ASK_METHOD;
	const sessionId = sessionIdParam(method, params);
	const topicId = textParam(method, params, "topicId");
	const turnId = textParam(method, params, "turnId");
	const question = textParam(method, params, "question");
	const quote = optionalTextParam(method, params, "quote");
	if (!Array.isArray(params.history)) throw RequestError.invalidParams({ method }, "history must be an array");
	const history = params.history.map(entry => {
		if (typeof entry !== "object" || entry === null) {
			throw RequestError.invalidParams({ method }, "history entries must be objects");
		}
		const exchange = entry as ExtObject;
		const { answer } = exchange;
		if (typeof answer !== "string") throw RequestError.invalidParams({ method }, "answer must be a string");
		return {
			question: textParam(method, exchange, "question"),
			quote: optionalTextParam(method, exchange, "quote"),
			answer,
			images: imagesParam(method, exchange),
		};
	});
	const images = imagesParam(method, params);
	const total = history.reduce((sum, exchange) => sum + (exchange.images?.length ?? 0), images?.length ?? 0);
	if (total > MAX_SIDE_IMAGES) {
		throw RequestError.invalidParams({ method }, `at most ${MAX_SIDE_IMAGES} images per side chat request`);
	}
	const model = optionalTextParam(method, params, "model");
	const thinking = optionalTextParam(method, params, "thinking");
	return { sessionId, topicId, turnId, question, quote, history, model, thinking, images };
}

/** The `images` of one question: `{ data, mimeType }[]`, as a prompt's image blocks carry them. */
function imagesParam(method: string, params: ExtObject): ImageContent[] | undefined {
	const { images } = params;
	if (images === undefined || images === null) return undefined;
	if (!Array.isArray(images)) throw RequestError.invalidParams({ method }, "images must be an array");
	if (images.length > MAX_QUESTION_IMAGES) {
		throw RequestError.invalidParams({ method }, `at most ${MAX_QUESTION_IMAGES} images per question`);
	}
	return images.map(image => {
		if (typeof image !== "object" || image === null) {
			throw RequestError.invalidParams({ method }, "images must be objects");
		}
		const data = textParam(method, image as ExtObject, "data");
		const mimeType = textParam(method, image as ExtObject, "mimeType");
		if (!mimeType.startsWith("image/")) {
			throw RequestError.invalidParams({ method }, "mimeType must be an image type");
		}
		return { type: "image", data, mimeType };
	});
}

function textParam(method: string, params: ExtObject, name: string): string {
	const value = params[name];
	if (typeof value !== "string" || value.length === 0) {
		throw RequestError.invalidParams({ method }, `${name} must be a non-empty string`);
	}
	return value;
}

function optionalTextParam(method: string, params: ExtObject, name: string): string | undefined {
	const value = params[name];
	if (value === undefined || value === null || value === "") return undefined;
	if (typeof value !== "string") throw RequestError.invalidParams({ method }, `${name} must be a string`);
	return value;
}
