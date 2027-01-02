/**
 * The images of a side chat question and of its earlier turns, made ready for the model that answers: resized
 * as a prompt's attachments are, or, for a model that cannot see them, described by a vision model.
 *
 * Unlike a prompt's attachments nothing is kept: the describer's copy of an image is removed, and each request
 * the description takes is reported as the side chat's own usage.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type AssistantMessage, completeSimple, type ImageContent, type Model } from "@oh-my-pi/pi-ai";
import { sendsImageInputOnWire } from "@oh-my-pi/pi-ai/providers/vision-guard";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { extractTextContent } from "../commit/utils";
import { cfgImagesBlockImages } from "../modes/settings";
import type { AgentSession } from "../session/agent-session";
import { cfgImagesDescribeForTextModels } from "../session/settings";
import { normalizeModelContextImages } from "../utils/image-loading";
import { describeAttachedImagesForTextModel } from "../utils/image-vision-fallback";
import { modelValue } from "./side-chat-model";

/** One question's images as its request carries them: as images, or as descriptions. */
export interface SideImages {
	images: ImageContent[];
	descriptions: string[];
}

/** Descriptions already paid for, by session and image, so a follow-up does not describe an image again. */
const described = new WeakMap<AgentSession, Map<string, string>>();

/** Throws the reason when the model cannot be given the images in any form. */
export async function prepareSideImages(
	session: AgentSession,
	model: Model,
	images: ImageContent[] | undefined,
	signal: AbortSignal,
	onUsage: (reply: AssistantMessage) => void,
): Promise<SideImages> {
	if (!images?.length) return { images: [], descriptions: [] };
	if (cfgImagesBlockImages.get(session.settings)) throw new Error("Images are turned off in the settings.");
	const normalized = (await normalizeModelContextImages(images, { model })) ?? [];
	if (sendsImageInputOnWire(model)) return { images: normalized, descriptions: [] };
	if (!cfgImagesDescribeForTextModels.get(session.settings)) {
		throw new Error(`${modelValue(model)} cannot see images, and describing them is turned off in the settings.`);
	}
	const descriptions = await Promise.all(normalized.map(image => describe(session, model, image, signal, onUsage)));
	return { images: [], descriptions };
}

async function describe(
	session: AgentSession,
	model: Model,
	image: ImageContent,
	signal: AbortSignal,
	onUsage: (reply: AssistantMessage) => void,
): Promise<string> {
	let cache = described.get(session);
	if (!cache) {
		cache = new Map();
		described.set(session, cache);
	}
	const key = `${image.mimeType}:${Bun.hash(image.data)}`;
	const known = cache.get(key);
	if (known !== undefined) return known;

	let reply: AssistantMessage | undefined;
	let failure: unknown;
	// The describer saves its input for the main agent to read later; a side chat leaves nothing behind.
	const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "omp-side-image-"));
	try {
		const [block] = await describeAttachedImagesForTextModel(
			[image],
			{
				activeModel: model,
				modelRegistry: session.modelRegistry,
				settings: session.settings,
				localProtocolOptions: { getArtifactsDir: () => scratch },
				activeModelString: modelValue(model),
				telemetryConfig: session.agent.telemetry,
				sessionId: session.sessionId,
				completeImpl: async (visionModel, context, options) => {
					try {
						reply = await completeSimple(visionModel, context, options);
					} catch (error) {
						failure = error;
						throw error;
					}
					onUsage(reply);
					return reply;
				},
			},
			signal,
		);
		signal.throwIfAborted();
		if (failure !== undefined) throw failure;
		if (!reply) {
			throw new Error(`${modelValue(model)} cannot see images, and no vision model is available to describe them.`);
		}
		const failed = reply.stopReason === "error" || reply.stopReason === "aborted";
		if (failed || !extractTextContent(reply).trim()) {
			throw new Error(`The image could not be described${reply.errorMessage ? `: ${reply.errorMessage}` : "."}`);
		}
		// The block points at the copy removed below.
		const text = block!.text.replace(/^<image path="[^"]*">/, "<image>");
		cache.set(key, text);
		return text;
	} finally {
		await removeWithRetries(scratch);
	}
}
