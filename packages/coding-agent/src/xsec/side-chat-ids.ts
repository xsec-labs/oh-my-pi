/** Marks a side chat's tool call ids: the host and the tool wrapper tell its calls from the main turn's. */
export const SIDE_CALL_PREFIX = "xsec-side:";

export function isSideChatCall(toolCallId: string): boolean {
	return toolCallId.startsWith(SIDE_CALL_PREFIX);
}
