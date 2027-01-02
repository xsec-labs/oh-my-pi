/** A side chat's own model and thinking level, and the choices a host offers for them. */
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { sendsImageInputOnWire } from "@oh-my-pi/pi-ai/providers/vision-guard";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { resolveThinkingLevelForModel } from "@oh-my-pi/pi-tui/thinking";
import type { AgentSession } from "../session/agent-session";

/** `{ sessionId }` to `{ models, current }`. A host that gets method-not-found has an engine without the choice. */
export const SIDE_OPTIONS_METHOD = "_xsec/session/side/options";

export interface SideModelChoice {
	model: Model;
	thinkingLevel: ThinkingLevel | undefined;
}

/** A model as ACP's config options write it. */
export function modelValue(model: Model): string {
	return `${model.provider}/${model.id}`;
}

/**
 * The model and thinking level a question is answered with. Without a `thinking` of its own a question takes
 * the session's level, clamped to its model. Throws the reason to refuse a model or level.
 */
export function resolveSideModel(session: AgentSession, asked: { model?: string; thinking?: string }): SideModelChoice {
	const main = session.model;
	let model = main;
	if (asked.model !== undefined) {
		// The session's own object for its own model, which carries the routing the main conversation uses.
		model =
			main && modelValue(main) === asked.model
				? main
				: session.getAvailableModels().find(candidate => modelValue(candidate) === asked.model);
		if (!model) throw new Error(`unknown model: ${asked.model}`);
	}
	if (!model) throw new Error("the session has no model");
	if (asked.thinking === undefined) {
		return { model, thinkingLevel: resolveThinkingLevelForModel(model, session.thinkingLevel) };
	}
	const levels: ThinkingLevel[] = [ThinkingLevel.Off, ...getSupportedEfforts(model)];
	const thinkingLevel = levels.find(level => level === asked.thinking);
	if (thinkingLevel === undefined) {
		throw new Error(`${modelValue(model)} has no thinking level "${asked.thinking}"`);
	}
	return { model, thinkingLevel };
}

/** What `_xsec/session/side/options` answers. */
export function sideOptions(session: AgentSession): { [key: string]: unknown } {
	const models = session.getAvailableModels().map(model => ({
		value: modelValue(model),
		name: model.name,
		provider: model.provider,
		levels: [...getSupportedEfforts(model)],
		images: sendsImageInputOnWire(model),
		...(model.contextWindow ? { contextWindow: model.contextWindow } : {}),
	}));
	const main = session.model;
	// The value the thinking config option shows.
	const configured = main?.reasoning ? session.configuredThinkingLevel() : undefined;
	const thinking = configured && configured !== ThinkingLevel.Inherit ? configured : ThinkingLevel.Off;
	return { models, current: { model: main ? modelValue(main) : null, thinking } };
}
