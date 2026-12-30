## MCP Tools

Call: write JSON arguments to `xd://<name>`. Before first use read `xd://<name>` for docs + JSON schema.
{{#each servers}}

### {{name}}
{{#each tools}}
- {{name}}{{#if summary}} — {{summary}}{{/if}}
{{/each}}
{{/each}}
