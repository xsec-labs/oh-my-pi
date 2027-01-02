{{#if quote}}
The question is about this quote from the conversation:
<quote>
{{quote}}
</quote>

{{/if}}
{{question}}
{{#if imageDescriptions}}

The images attached to this question, as a vision model described them:
{{#each imageDescriptions}}
{{this}}
{{/each}}
{{/if}}
