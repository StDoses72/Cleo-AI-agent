# Local skills

[Documentation](../README.en.md) · [简体中文](skills.md)

Type `/` in a Claude Code or Codex task to search and use the skills on your machine. Choose with the arrow keys and Enter, add arguments, and send:

```text
/eli5 Explain this module's caching strategy
```

Cleo reads the skill's `SKILL.md`, sends it to the client with your message, and keeps the call and its source path in the conversation. The same menu lists [Cleo commands](../reference/commands.en.md) and saved [workflows](workflows.en.md).

## Where Cleo looks

| Client | User | Project |
| --- | --- | --- |
| Claude Code | `~/.claude/skills` | `.claude/skills` |
| Codex | `~/.codex/skills`, `~/.agents/skills` | `.codex/skills`, `.agents/skills` |

If `CLAUDE_CONFIG_DIR` or `CODEX_HOME` is set, Cleo uses the `skills` folder there. Project folders are searched from the working directory up to the Git root.

Each skill is a folder with a `SKILL.md`. The menu lists skills a user can call; the client triggers those with `user-invocable: false` itself. Skills with the same name appear as `/skill:name:id`, and hovering shows the path.

After installing a skill, reopen the conversation to see it. Skills run with the task's current [permissions](../reference/permissions.en.md).
