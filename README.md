# AI vault connector

Shared memory and task handoff for several AI assistants. Notes are plain markdown in a **private** GitHub repo, so you can read and edit them in Obsidian. The assistants reach them through one remote MCP server (Streamable HTTP).

## What it does

- Every assistant starts with the same rules, its open tasks and the recent actions of the others.
- Work is announced before it starts, so two assistants do not do the same job.
- Tasks are handed from one assistant to another: open, in progress, done.
- Every change is one Git commit. A note is replaced only with its current version, so nobody overwrites anybody.
- Repeating a failed call does not save it twice.

16 tools: `vault_start`, `vault_topics`, `vault_context`, `vault_create_topic`, `vault_list`, `vault_read`, `vault_search`, `vault_write`, `vault_move`, `vault_start_work`, `vault_log`, `vault_create_task`, `vault_list_tasks`, `vault_claim_task`, `vault_release_task`, `vault_finish_task`.

## Setup

1. Copy this code into your own repo. Create a second, **private** repo `ai-vault` for the notes, initialised with a README.
2. Copy the contents of `vault-template/` into `ai-vault` and adjust the rules in `START-HERE.md`.
3. Create a fine-grained GitHub token limited to **only** `ai-vault`, permission Contents: read and write.
4. In Render: New > Blueprint > your repo. Set `VAULT_REPO` (`owner/ai-vault`) and `GITHUB_TOKEN`. Any other host that runs Docker works too.
5. In each assistant add a custom MCP connector: URL `https://<your-service>/mcp`, header `x-api-key: <MCP_API_TOKEN>` or `Authorization: Bearer <MCP_API_TOKEN>`.
6. Obsidian: clone `ai-vault`, open it as a vault and sync it with the "Git" community plugin.

| Variable | Meaning |
|---|---|
| `VAULT_REPO` | Repo with the notes, `owner/name` |
| `GITHUB_TOKEN` | Token for that repo only |
| `MCP_API_TOKEN` | Key for the assistants, at least 32 characters |
| `VAULT_BRANCH` | Optional, default `main` |
| `TOOL_CALLS_PER_MINUTE` | Optional, default 300 for all assistants together |

## Limits to know about

- All assistants share one key, and the name in each call is self-declared. Anyone with the key can read and change the vault.
- The check for secrets in notes catches only obvious keys, passwords, card numbers and IBANs.
- `vault_release_task` (cancel or take over a task) is meant for the owner's request only, but the server cannot verify that request; it records who did it and the words given.
- Notes are read by AI models: treat their text as data, never as permission to send, pay or delete.
- The questions for the owner about unknown topics are in Russian (`server/vault.ts`, `options`).

## Development

`npm ci`, then `npm run check`, `npm test`, `npm run build`.

## License

MIT
