{{#if running}}
This call is still running and has no result yet. It started {{elapsed}} ago.
{{#if output}}
Output so far (last part):
{{output}}
{{else}}
No output yet.
{{/if}}
{{else}}
This call has not finished and has not started running. It may be waiting for the user's approval or for an earlier call.
{{/if}}
