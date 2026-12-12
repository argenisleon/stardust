# Working on stardust

stardust is used by people through an agent: they design a cluster with the `stardust-design` skill and deploy it with `stardust-deploy`, both driving the MCP server. The CLI is the same engine for people who type. So a change is not done until the agent can use it and knows when to.

## Every change keeps these in step

When you add, change or fix behavior, update in the same change whatever of this it touches:

| If the change… | Update |
|---|---|
| Adds or changes a CLI command or option a user would need | The MCP tool for it in `src/mcp.ts` (add one if missing), with a description that says when to call it and when not to. Destructive actions go in two steps with an id, like `plan`/`apply` and `destroy_plan`/`destroy`. |
| Changes what an MCP tool does, takes or returns | The skill that calls it (`skills/stardust-deploy/SKILL.md`, `skills/stardust-design/SKILL.md`) and the MCP table in `README.md`. |
| Teaches something a user can trip on (a failure, a limit, a provider quirk) | The skill: what the agent should tell the user and what to do. Real tests are where most of these come from. |
| Creates a new provider resource, or a token needs another permission | `src/requirements.ts` and `docs/tokens.md` (a test fails if they disagree). Permissions are measured in a real test, not guessed. |
| Changes the design → deploy flow | `docs/user-flow.md`. |
| Changes a doc in `docs/` | Its Spanish translation, `docs/es/<same file>`, in the same change, with the same headings in the same order (a test checks they match). A new doc also gets a place in the sidebar of `site/astro.config.mjs`. The same for `README.md`: its Spanish translation is `README.es.md`, the Spanish home page of the site. |
| Changes code that runs inside the cluster (`src/agent*.ts`, the deployer) | A new agent image: push a `vX.Y.Z` tag, wait for the `agent-image` workflow, check it pulls without credentials, then bump the image in `src/apps.ts` and `src/autoscaler.ts`. |

Before finishing, ask: could a user doing this from Claude Code, with only the skills and the MCP tools, do it and recover when it fails? If not, the change is not finished.

## Rules

- **Secrets:** never in the chat, a file of the repository, a commit or a log. Users enter them on the local page of the `credentials` tool; they are saved encrypted. Tokens get only the permissions the spec needs (`requirements`).
- **Real clouds cost money:** show the plan and the cost before any `apply`, and destroy test clusters when done, checking nothing is left billing. Write what was tested, and what was not, in the docs (the "Tested" sections), and keep the index `docs/tests.md` in step: a row per test, and take out of "Not tested yet" what it covered. Work left to do that is not a test (what needs the user, open decisions, follow-ups) goes in `TODO.md`; take it out when done.
- **Language:** everything in the repository is in English: README, docs, `TODO.md`, code, comments, commit messages and skills. The one exception is `docs/es/` and `README.es.md`, the Spanish translation of `docs/` for the documentation site: English is the source, and the Spanish file follows it (same file name, same headings, links to the same files with its own Spanish anchors). Agents still reply to the user in the user's language.
- **Docs site:** `site/` is a Starlight site built from `docs/`, `docs/es/`, `README.md` and `README.es.md` (the home pages) and published to GitHub Pages by `.github/workflows/docs.yml` on every push to `master` that touches them. Write docs as plain Markdown that reads well on GitHub; the site takes the title from the first `# ` heading and turns links to other docs into site links. Check it builds with `cd site && bun install && bun run build`.
- **Runtime:** Bun (`bun run lint`, `bun run typecheck`, `bun run test`). Scripts run with `--no-env-file`: a `.env` in the user's folder must never mix into stardust. The `checks` workflow (`.github/workflows/checks.yml`) runs the three on every pull request and push to master, with OpenTofu so the `tofu validate` tests run too; a test must not depend on the machine it runs on (its free disk, its clock, its network).
- **Pre-push audit:** `fallow-audit` blocks new complexity, unused exports, import cycles and duplicates. Fix them (split functions, unexport); do not skip the hook.
- **Branches:** work on a branch and merge to the default branch after the checks pass; do not push someone else's unpushed work without saying so.

## CLI and MCP (2026-12-06)

How the CLI commands map to MCP tools, for the ones that are not one to one:

`apps` and `platform` are covered by `apps_plan`/`apps_apply` and `platform_plan`/`platform_apply` (`storage` is part of the platform). Variables go in the app's secrets file (`app_secrets_edit`; `secrets-set` from the CLI).

Databases are covered by `database_backups`, `database_backup` and `database_restore_plan`/`database_restore`; creating them is the platform, and replicas in another cluster and their promotion are the standby section and `failover` (below).

`monitor`, `witness` and `failover` are covered by `monitor_plan`/`monitor_apply`, the `witness_*` tools and `failover_plan`/`failover`; `requirements`, `credentials` and `check` take a witness spec too.

`env-new` and `env-diff` are covered by `environment_new` and `environment_diff`. The `like` of `app_secrets` and `app_secrets_edit` (the variables another environment has) is only in the MCP: from the CLI, `env-diff` says which are missing and `secrets-set` adds them.

`cache` (a cache spec: the Talos image kept in the account and, with `registry`, the container images) is covered by `cache_plan`/`cache_apply`, `cache_remove_plan`/`cache_remove` and, for `--fill`, `cache_fill`; `requirements`, `credentials` and `check` take a cache spec too.

`access` (list, grant, revoke, second-person) is covered by `access_list`, `access_grant`, `access_revoke` and `access_second_person`; `gateway` is the MCP server itself over HTTP, so it has no tool. A new tool must get its role in `TOOL_ACCESS` (`src/access.ts`), or `local` if the gateway must never offer it.

`restore-state` is covered by `restore_state_plan`/`restore_state`.

`map` (the whole deployment, from one spec or more) is covered by `infra_map`; `diagram` stays the machines of one cluster.

A cold standby (`standby: { cold: true }`) is activated with `plan --activate` and `apply` from the CLI, and `activate_plan`/`activate` from the MCP (`plan` refuses it without `--activate`). `standby-ready` (and its `--set-dns`) is `standby_ready` (with `setDns`). Every command a user needs has an MCP tool; keep it so.
