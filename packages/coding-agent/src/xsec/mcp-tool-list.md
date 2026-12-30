## MCP Tools

Call: write JSON arguments to `xd://<name>`. Before first use read `xd://<name>` for docs + JSON schema. In `eval`: `tool.<name>(args)`.
{{#unless showSummaries}}
Names only. Read `xd://` for one-line summaries.
{{/unless}}
{{#each servers}}

### {{name}}
{{#if ../showSummaries}}
{{#each tools}}
- {{name}}{{#if summary}} — {{summary}}{{/if}}
{{/each}}
{{else}}
{{#each tools}}{{name}}{{#unless @last}}, {{/unless}}{{/each}}
{{/if}}
{{/each}}
