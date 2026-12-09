# Remote access: the gateway and the team's tokens

> **Tested on DigitalOcean on December 8, 2026**: on another machine behind Caddy with HTTPS, with the access taken from Infisical, and with `apps_apply` and `platform_apply` done by a different person from the one who made the plan. See "Tested" at the end.

Until now, whoever operates a cluster has admin access: the `kubeconfig` and the cloud tokens, on their computer or in Infisical (`STARDUST_ACCESS_<NAME>`, [ci.md](ci.md)). It is all or nothing.

The **gateway** is stardust's MCP server over HTTP for the rest of the team. It runs on a machine that has the credentials, in a copy of the specs repository. Each person connects from Claude Code with their **own token**, which has a **role per cluster**. They see only the tools their role allows and never see the cloud tokens.

```mermaid
flowchart LR
  A[Dev in Claude Code<br/>token sdt_ · shop-test: deployer] -- HTTPS --> G
  B[Operator<br/>token sdt_ · *: operator] -- HTTPS --> G
  subgraph Gateway machine
    G[stardust gateway<br/>roles · log · plan/apply] --> R[(repository copy<br/>branch main)]
  end
  G --> K[Clusters]
  O[Owner, local MCP] -. apply · destroy · failover · credentials .-> K
```

## Roles

| Role | Tools |
|---|---|
| `viewer` | `gateway_info`, `catalog`, `validate`, `diagram`, `estimate`, `scale` (only calculates), `environment_diff`, `app_secrets` (names, never values), `apps_plan`, `platform_plan`, `database_backups`, `database_restore_plan`, `monitor_plan`, `telemetry_query` |
| `deployer` | what `viewer` has, plus `app_logs`, `apps_apply` and `database_backup` |
| `operator` | what `deployer` has, plus `platform_apply`, `database_restore` and `monitor_apply` |

`app_logs` is not a `viewer`'s: logs carry what the app writes (its users' data, and secrets the redaction may not recognize), so they are for whoever deploys the app.

These never go through the gateway, and are done only from the owner's computer:

- creating, changing or deleting machines: `plan`, `apply`, `rollout_*`, `destroy*`;
- `failover*` and `restore_state*`;
- the credentials, the `*_setup_*` and the witness;
- what writes files in the repository: `app_secrets_edit`, `environment_new` and the workflows.

The full table is in `TOOL_ACCESS` (`src/access.ts`). A test fails if a new tool is not in it.

Roles go **per cluster** (or witness), by its name: `{ shop-test: deployer, shop-prod: viewer }`. With `*` the role applies to all, and the specific name wins over `*`. The tools that take the spec as text (`validate`, `estimate`…) ask for any role.

## The repository rules

- **The gateway follows a branch** (`--branch main`). Before each call it fetches it (`git fetch`) and leaves the copy equal to it. It deploys what is in that branch and **never writes to the repository**: a change to the spec or to a secret variable goes in a pull request, as with [ci.md](ci.md).
- **Paths belong to the repository**: `specFile: prod/stardust.yaml`. Any path that leaves the repository or enters `.git` is rejected. `gateway_info` lists the specs that exist and the person's role in each one.
- **Permissions also live in the repository**, in `stardust-access.yaml`. They are changed with a pull request and git keeps who gave what to whom. The file stores the SHA-256 of each token, never the token. Since the token is a random 256 bits, the hash does not allow recovering it, so the file can be committed.
- **Revoking** is removing the person from the file and pushing. The gateway reads the permissions from the remote branch on every request, at most every 15 seconds, even if a long call is in progress.
- **If the branch cannot be read, it fails closed.** When the gateway has not been able to fetch the branch for more than 5 minutes (`--max-stale <minutes>`), or has never read it since it started, it answers every request with HTTP 503: a token revoked in the meantime would otherwise keep working. It works again as soon as it reads the branch.
- Whoever can merge into that branch can give themselves access: **protect the branch** (pull requests with review).

## Plan and apply

A `*_apply` through the gateway only accepts the id of a `*_plan` made **through the same gateway** for that tool. The usual rules also apply: it is rejected if the spec or its secrets changed since the plan, and the id expires after 15 minutes. A `viewer` can make the plan and a `deployer` apply it. The log records who made the plan (`plannedBy`) and who applied it.

The ids of the plans made by the gateway are stored in `.stardust/gateway-plans.json` of its copy of the repository (that folder is never pushed), so a gateway restart does not lose them. They still expire after 15 minutes and are used only once.

### Two people

In production you can require that **whoever applies is not whoever made the plan**: one person prepares the change and another reviews it and applies it with the same id. It is turned on per cluster in `stardust-access.yaml`:

```yaml
secondPerson: [shop-prod]   # or [*] for all
access:
  - ...
```

From the agent, with `access_second_person` (`{ cluster: shop-prod }`, and `on: false` to remove it); from a terminal, `stardust access stardust-access.yaml second-person --cluster shop-prod` (`--off` to remove it). Then commit and push, as with the tokens. On that cluster, if `ana` does `apps_plan` and then `apps_apply` with her own id, the gateway rejects it; `olga`, with whatever role is needed, applies it with that id. `gateway_info` and `access_list` say on which clusters it is active.

It only applies to what goes through the gateway: on the owner's computer, plan and apply are still done by one person.

## Log

Every call, accepted or rejected, leaves a JSON line on the gateway's standard output, with these fields:

- `who` and `token` (the public part of the token);
- `tool`, `targets` (clusters) and `args` (a spec given as text appears only with its size);
- `plannedBy`, `commit`, `ok` and `error`.

`gateway_info` also leaves its line. A request with a token that is not valid leaves one with `address` (where it came from), the public part of the token (or `malformed`) and `error: "token not valid"`.

**Attempt limit.** After 10 requests with a token that is not valid from the same address in 15 minutes, that address gets HTTP 429 (with `Retry-After`) until the 15 minutes pass, even if it then brings a good token. Other addresses are unaffected. Behind a proxy on the same machine (Caddy) all requests arrive from `127.0.0.1`, so the gateway takes the address the proxy adds at the end of `X-Forwarded-For`; that header is only trusted if the request comes from the machine itself.

Calls go **one at a time**, because each one loads its cluster's credentials into the process.

## How to install it

1. **A machine with the credentials**, like a workflow runner: stardust (Bun), `kubectl` and `tofu`, and access to Infisical with a machine identity, or the tokens in `~/.stardust`. Its IP must be in each cluster's `adminCidrs`: the cluster API only answers those addresses. A 2 GB one (`s-1vcpu-2gb`) is enough.

   Which tokens it needs depends on what it offers. `apps_*` and `database_backup` only need access to the cluster. `platform_apply` needs the tokens of what it installs, such as `STARDUST_CSI_TOKEN` for volumes. No gateway tool uses the deploy token, because they do not create or delete machines, so **the gateway never holds it**: it drops `DIGITALOCEAN_TOKEN`, `HCLOUD_TOKEN`, `VULTR_API_KEY`, `GOOGLE_CREDENTIALS` and the `*_SETUP_*` tokens from its environment, at start and after each read from Infisical, and says so on its standard error. If it says so, take them out of where they came from: its machine identity could still read them. Give the gateway its own Infisical environment with only what it needs.
2. **A copy of the specs repository** on that machine, with a read-only deploy key. The access to each cluster comes from Infisical (`STARDUST_ACCESS_<NAME>`, which `deploy_workflow` saves) or from the `.stardust/<name>` folder copied by hand.
3. **Start it**:

   ```bash
   stardust gateway /srv/specs --branch main --port 8787
   ```

   It listens on `127.0.0.1` and is published **behind HTTPS**. Tokens travel in every request, so it must never go over plain HTTP. With a DNS name that points to the machine, Caddy gets the certificate by itself and redirects HTTP to HTTPS:

   ```bash
   caddy reverse-proxy --from stardust.example.com --to 127.0.0.1:8787
   ```

   To keep it running, as a service (for example `systemd-run --unit stardust-gateway --property=EnvironmentFile=/root/gw.env --working-directory=/srv/specs bun --no-env-file /opt/stardust/src/cli.ts gateway /srv/specs --branch main`, with the tokens in `gw.env`, with `600` permissions).
4. **Give access**. There are two ways:
   - From the agent, with `access_grant`: it writes the hash in `stardust-access.yaml` and opens a local page that shows the token **only once**. If the user does not open the page, the grant is undone.
   - From a terminal: `stardust access stardust-access.yaml grant --name ana --role shop-test=deployer --role shop-prod=viewer --days 90`. It refuses if its output is not a terminal.

   Then commit and push the file.
5. **The person adds it to Claude Code**:

   ```bash
   claude mcp add --transport http stardust https://stardust.example.com/mcp --header "Authorization: Bearer sdt_…"
   ```

`access_list` (or `stardust access <file> list`) shows who has access, with which roles and until when. `access_revoke` (or `… revoke --name ana`) removes the access. To change someone's roles, revoke their token and give them a new one.

## Keeping it safe

The gateway keeps the cloud tokens away from the team, but its machine holds the access to every cluster it serves: the `kubeconfig` (administrator) and `backend.json` (the OpenTofu state, which has the cluster's secrets). Whoever takes that machine can read and change everything inside those clusters, though not create or delete machines. So:

- **Protect the branch**: pull requests with review, no direct pushes, and a `CODEOWNERS` entry for `stardust-access.yaml`, so a grant needs the owner's review.
- **A machine of its own**: only ports 443 and SSH with a key open, nothing else running on it, and its IP the only one in `adminCidrs` besides the owner's.
- **Its own Infisical environment and machine identity**, with the access of the clusters it serves and the tokens of what it installs; never the deploy token.
- **A second person on production** (`access_second_person`).
- **The log off the machine**: it goes to standard output, so whoever takes the machine can delete it. Send the journal of the service somewhere else (for example `systemd-journal-upload`, or the log agent of the provider).
- **Short tokens**: `--days 30` for people who come and go, and revoke at once when someone leaves.

## Errors

| What the person sees | What it means |
|---|---|
| HTTP 401 | The token does not exist, was revoked or expired (tokens last 90 days by default) |
| `X on 'shop-prod' needs the role deployer` | Their role is not enough on that cluster |
| HTTP 429 | Too many invalid tokens from that address: wait the seconds in `Retry-After` |
| HTTP 503, `cannot know who was revoked` | The gateway has not been able to read its branch for too long (GitHub down, its deploy key removed, no network): its owner checks `git fetch` in the checkout |
| `was not given by a plan made through this gateway` | The id comes from a plan made elsewhere, was already used, or more than 15 minutes passed: the `_plan` must be repeated |
| `On 'shop-prod' a second person applies` | On that cluster another person applies: pass them the plan and the id |
| `not deployed from here … the owner gives it one` | The gateway machine does not have the access to that cluster: `STARDUST_ACCESS_<NAME>` is missing in Infisical or the `.stardust/<name>` folder |
| `is not in the repository at this commit` | That path does not exist in the branch the gateway follows (for example, the PR has not been merged yet) |

## Tested

Locally, on December 8, 2026, without a cluster:

| Step | Result |
|---|---|
| `stardust gateway` on a test repository | Served on `127.0.0.1`; `/healthz` answers 200 |
| Request without a token | 401 |
| MCP client with a `viewer` token for `shop-prod` | Receives 13 tools and `gateway_info`, without `apps_apply`, `apply` or `credentials` |
| `estimate` and `apps_plan` | `estimate` answered. `apps_plan` replied "not deployed from here", because there was no cluster |
| `apps_apply` called by name | "Tool apps_apply not found" |
| `--branch master` on a clone; revoking at the origin and committing | The token stayed valid during the 15 s of the fetch and then answered 401 |
| `stardust access … grant` from a process without a terminal | It refused to print the token |
| December 9: `--branch main` on a clone whose origin was moved away | Every request got 503 "cannot know who was revoked", logged as `branch not read`; with the origin back, it answered again (401 to a fake token) at the next fetch |
| December 9: started with `DIGITALOCEAN_TOKEN` and `HCLOUD_TOKEN` in its environment | It dropped them, and said so on its standard error |

The tests (`test/gateway.test.ts`) also cover:

- expiry, revocation and fake tokens;
- paths outside the repository;
- roles per cluster and `*`;
- plan ids that do not come from the gateway;
- the log of rejected calls;
- the 503 when the branch cannot be read, before the first read and after 5 minutes;
- dropping the credentials that create or delete machines.

### With a real cluster

On DigitalOcean (nyc3), on December 8, 2026. The cluster `gw-do` had 1 control plane node and 1 `web`, both `small` (48 USD per month), and an app `hello` with `env: { GREETING: v1 }`. The specs repository was a git repository with its `main` branch. The owner used it from one copy and the gateway from another, with `--branch main`, on the same computer. There were two tokens: `ana` with the `viewer` role on `gw-do` and `bob` with the `deployer` role.

| Step | Result |
|---|---|
| `apply` from the owner's copy | Cluster and app running in about 4 min |
| Tools each token sees | `ana`, 14; `bob`, also `apps_apply` and `database_backup` |
| `apps_plan` by `ana` before giving the gateway the access | "not deployed from here", with the hint that the gateway machine's access is missing |
| Copying `kubeconfig`, `backend.json` and `applied.yaml` to `.stardust/gw-do` of the gateway's copy | `apps_plan` answered with its id |
| Push of `GREETING: v2` to `main`, wait 16 s | The gateway moved to that commit (`gateway_info`) |
| `apps_apply` by `bob` with a made-up id | Rejected: "was not given by a plan made through this gateway" |
| `apps_apply` by `bob` with the id of `ana`'s plan | Applied; the Deployment had `GREETING=v2`. The log kept `plannedBy: "ana"` |
| The same id again | Rejected |
| Two calls from `ana` at the same time (`apps_plan` and `platform_plan`) | Both answered, one after the other |
| Revoking `bob` and pushing | Still valid until the next fetch; after 16 s, 401. `ana` kept getting in |
| `destroy --yes` from the owner's copy | Nothing was left billing |

What it found: `apps_plan` did not say that an `env` variable changed. With `GREETING` from `v1` to `v2` it showed the same as with no changes, even though `apps_apply` did apply it. Now it adds an `env changes:` line per app (for example `GREETING: v1 -> v2`, `adds X=1`, `removes Y`), with the values, which are in the spec and are not secrets. Tested with tests, not on a real cluster.

### On another machine, behind Caddy, and with Infisical access

On December 8, 2026, with the same cluster `gw-do` created again and the app `hello`. There were two tokens: `ana` with the `viewer` role and `olga` with the `operator` role.

**Access from Infisical.** The owner ran `deploy-workflow` from their copy, linked to a test Infisical project, and that saved `STARDUST_ACCESS_GW_DO`. Then a gateway was started on this computer, on a freshly cloned copy, without the `.stardust` folder and without that variable in the environment. On the first `apps_plan` it printed `Took the access to cluster 'gw-do' from Infisical` and answered with its id.

**On another machine.** A DigitalOcean droplet `gw-host` (`s-1vcpu-2gb`, Ubuntu 24.04) was used, with:

- stardust (Bun 1.4.5), `kubectl`, `tofu` and Caddy 2.11;
- its IP in `adminCidrs` (an `apply` that only changed `digitalocean_firewall.base`);
- a test DNS name pointing to it;
- the specs repository as a git repository on the machine itself, which the owner pushed to over SSH;
- `STARDUST_CSI_TOKEN` as the only token.

The gateway and Caddy ran as systemd services.

| Step | Result |
|---|---|
| `https://…/healthz` | 200, with the Let's Encrypt certificate that Caddy obtained by itself |
| `POST /mcp` without a token | 401 |
| `http://…/mcp` | 308 to HTTPS |
| Tools of `olga` (`operator`) | 18 plus `gateway_info`; `ana`'s has no `platform_apply` |
| Push that adds `platform: { storage: true }`, wait 16 s | `ana`'s `platform_plan` saw it in the new commit and gave its id |
| `platform_apply` by `ana` | "Tool platform_apply not found" |
| `platform_apply` by `olga` with `ana`'s id | "Volumes: ready." in 15 s; the CSI controller running and the `StorageClass` `stardust` created |
| Log (`journalctl -u stardust-gateway`) | The three calls, with `plannedBy: "ana"` in `olga`'s; the volumes token does not appear |
| `destroy --yes`, deleting the droplet, the DNS record and `STARDUST_ACCESS_GW_DO` | Nothing was left billing |

What it found:

- **Expired root password.** DigitalOcean creates a droplet without an account SSH key with the root password expired. That way SSH does not let you in without a terminal, even if the key was set with `cloud-config` and `chpasswd: { expire: false }`. A `runcmd` with `chage -d $(date +%F) root` solved it, because `runcmd` runs after DigitalOcean expires the password. A token that can register SSH keys in the account also works.
- **Repeated Infisical messages.** If the repository has `.infisical.json` and the gateway machine does not have the Infisical CLI, every call printed "Could not read the credentials from Infisical". It affected nothing. Now the gateway prints each warning only once.
- **What was not in the log.** It did not log `gateway_info` or the tool list. Now `gateway_info` is logged; the tool list is not, because it does nothing.

**Not tested:**

- an Infisical machine identity on the gateway server (here Infisical was used with a person's session, on the owner's computer);
- `database_restore` and `monitor_apply` through the gateway;
- with a real cluster and behind Caddy (only with tests): the ids stored after restarting the gateway, the attempt limit, the two-person option and the `env changes` line of `apps_plan`.
