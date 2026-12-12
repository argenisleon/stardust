# How a person uses stardust: design and deploy from the agent

Status: **in progress**. Done: steps 1 to 6. The real test is missing.

## What we want

That someone with no experience in Kubernetes or the cloud can, by talking to their agent (Claude Code):

1. **Design** their cluster and end up with a `stardust.yaml`.
2. **Deploy it**, with the agent asking for the tokens that are needed, without the person having to know which permissions to tick.

With two conditions:

- The tokens **never go through the chat**: neither the model nor the history sees them.
- Each token has **only the permissions that spec needs**. The ones that stay inside the cluster are even more limited, so that stealing the cluster does not mean losing the account.

## Flow

```mermaid
flowchart LR
  A[The person describes what they want] --> B[Skill stardust-design<br/>MCP: catalog, validate, diagram, estimate,<br/>infra_map for more than one cluster]
  B --> C[stardust.yaml in their repo]
  C --> D[Skill stardust-deploy]
  D --> E[MCP: requirements<br/>which tokens and permissions this spec asks for]
  E --> F[MCP: credentials<br/>local page, outside the chat]
  F --> G[MCP: check<br/>tests each token and its permissions]
  G --> H[plan → cost → approval → apply]
```

### 1. Design (already exists)

The Claude Code plugin brings the `stardust-design` skill and the MCP server with `catalog`, `validate`, `diagram`, `estimate` and `scale`. It needs no credentials. It ends with a `stardust.yaml` that the person keeps in their repo. When the design has more than one cluster (a pair, a standby, a witness or a cache), the skill also shows `infra_map` with `detail: overview`: every cluster and how they connect ([infra-map.md](infra-map.md)). The deploy skill calls it again with `live: true` when the person asks how the infrastructure connects, and before a failover.

### 2. Deploy (new)

A new skill, `stardust-deploy`, guides the agent through these steps. Each one is an MCP tool:

| Step | Tool | What it does | The model sees |
|---|---|---|---|
| 1 | `requirements` (done) | Reads the spec and lists the credentials it needs: what each one is for, which permissions to tick and the link to create it. | The list, without values. |
| 2 | `credentials` (done) | Opens a local page where the person pastes the tokens. It saves them encrypted. | "Saved: DIGITALOCEAN_TOKEN, STARDUST_CSI_TOKEN". |
| 3 | `check` (done) | Calls each provider's API with each token: whether it is valid, whether it lacks a permission and whether it has extra permissions. It also looks for what the deployment needs besides the tokens: the image of each app, the provider's Talos image, and OpenTofu and kubectl. | "DigitalOcean: valid; missing `load_balancer:create`"; "the image ghcr.io/... does not exist yet". |
| 3b | `cache_plan` / `cache_apply` (optional) | If the spec names a cache (`cache: <file>`) that does not exist yet: it keeps the Talos image in the account, once, so that this cluster and the next ones boot from it ([cache.md](cache.md)). | The plan, the cost (cents per month) and the result. |
| 4 | `plan` (already exists) | What will be created and what it costs per month. It takes the path of the spec (`specFile`), so that `apply` reads the apps' secrets from its folder. | The plan for the machines, the numbered list of steps `apply` will do inside the cluster (disks, each database, apps) and the cost. |
| 5 | `apply` (already exists) | Only with the id of the plan the person approved. It creates the machines and then does those steps, one after another. | The result and how long each step took. If a step fails: which one, why and which ones were not done. |

In design, every production cluster gets `platform.telemetry` by default (the skill writes the witness spec if it is missing, by default on DigitalOcean, Vultr or Google Cloud, in one that no cluster uses, and shows its cost; removing the line turns it off). If the spec asks for `platform.telemetry`, the witness it names is created first (`witness_plan` / `witness_apply`, with `telemetry` in its spec) and `apply` reads it from the spec's folder. After that, `telemetry_query` answers questions about the load and `telemetry_open` gives the address of Grafana ([telemetry.md](telemetry.md)). Databases that appear later get their exporter without applying again, and an app's own metrics are requested with `metrics` in its entry in `apps`.

`plan` and `apply` read the saved credentials. Environment variables keep working and take priority, for CI and for people who already use them.

## How tokens are requested without going through the chat

The MCP specification forbids asking for sensitive data with a normal *elicitation* form, because the client sees it. For that there is the **URL mode**:

1. `credentials` starts a page at `http://127.0.0.1:<random port>/<one-time code>`.
2. If the client supports URL mode (Claude Code does), the server asks it to open the page. If not, the tool returns the link and the agent shows it to the person. This way it also works for other agents.
3. The person pastes the tokens in the browser. The value goes straight to the MCP server, which runs on their machine.
4. The link expires after 10 minutes or when it is used. It only listens on `127.0.0.1`.

The page shows the same as `requirements`: what each token is for, what to tick and the link to the provider's panel.

The Cloudflare ones (the monitor or load balancer token, and the R2 key for the copies) do not have to be created by hand: with a setup token, `cloudflare_setup_plan` and `cloudflare_setup_apply` create them and save them (see [tokens.md](tokens.md#let-stardust-create-the-cloudflare-ones)). On Vultr, `vultr_setup_plan` and `vultr_setup_apply` create the users and their keys, and after each `apply` they allow the nodes' addresses ([tokens.md](tokens.md#let-stardust-create-the-vultr-users)). If the copies go to DigitalOcean Spaces, `spaces_setup_plan` and `spaces_setup_apply` create the bucket and a key limited to it with a DigitalOcean setup token ([tokens.md](tokens.md#let-stardust-create-the-spaces-key)). On Google Cloud, `gcp_setup_plan` and `gcp_setup_apply` prepare the project with the person's `gcloud` session: they create it if it is missing, link billing, enable the APIs, upload the Talos image and create the service accounts with their roles and their keys ([tokens.md](tokens.md#let-stardust-prepare-the-google-project)). The DigitalOcean and Hetzner tokens do have to be created by hand: their APIs do not allow it.

## Where they are stored

In one encrypted file per cluster, **outside the repo**: `~/.stardust/credentials/<cluster name>.enc`. This way they are not pushed to git by mistake.

- It is encrypted the same way as the apps' secrets (already exists in `src/secrets.ts`), with `STARDUST_SECRETS_PASSWORD`.
- If that password is not in the environment, the page asks for it the first time and the MCP server keeps it in memory while it runs. It is never written to disk.
- `credentials` also works to change or delete a token.

### The apps' secret variables

These are not cluster tokens but each app's (passwords, API keys). They live encrypted **inside the repo**, in the file each app names with `secrets: secrets/<app>.env`, so that whoever deploys the repository has them. They use the same `STARDUST_SECRETS_PASSWORD`.

- `app_secrets` (MCP) lists the names each app has, never the values, and the ones that are missing according to a `.env.example`.
- `app_secrets_edit` opens a local page, like the one of `credentials`, to add them, change them, delete them or import an existing `.env` by giving its path: the server reads it on the person's computer and the values do not go through the chat.
- On a running cluster, the new values arrive with `apps_plan` (what changes, with an identifier) and `apps_apply` (deploys it with approval): only the apps are restarted, one replica at a time.

### No `.env` files

Bun loads on its own the `.env` of the folder where it runs. stardust turns that off (`--no-env-file` in the scripts, the plugin and the shebangs; `env = false` in `bunfig.toml`): otherwise, the `.env` of the person's app, with tokens in plain text, would mix with stardust's environment and win over what is saved. To move an existing `.env` into the encrypted file: `bun run cli -- credentials-set stardust.yaml --env-file .env`, and then delete those tokens from the `.env`.

## Permissions: one token to deploy, others for the cluster

There are two kinds of token per provider:

| | Deploy token | Cluster tokens |
|---|---|---|
| What for | `plan`, `apply`, `rollout`, `destroy` | Autoscaler (create and delete machines), volumes (CSI) |
| Where it lives | Only on the person's machine | In a secret in `kube-system` |
| Permissions | What the spec needs to create its infrastructure | The minimum for its task |

If someone compromises the cluster (for example, an app with a vulnerability), they only get the cluster tokens. They cannot delete the account, other projects, DNS or backups.

**Done:** the autoscaler gets its own token, `STARDUST_AUTOSCALER_TOKEN`, just as volumes use `STARDUST_CSI_TOKEN`, and it is rejected if it is the same as the deploy one. It cannot be machines only: the agent's OpenTofu reads all the cluster's resources and updates the group's load balancer (on DigitalOcean it lists its machines by id) and the firewall between the nodes (it lists them by address), and a droplet with tags needs `tag: create`. But it cannot create or delete firewalls, load balancers or images (on Google Cloud, with a custom role that only allows updating the rules). Full list in [`tokens.md`](tokens.md). On Google Cloud it is another service account with `compute.instanceAdmin.v1`, `compute.publicIpAdmin`, `compute.viewer` and the custom role `stardustFirewallRules`; on Hetzner, another token of the same project (it cannot be limited further, but it is revoked separately).

### What each provider allows

`requirements` calculates the list for each spec, and `check` confirms it. The exact permissions are measured in a real test, as was done with `STARDUST_CSI_TOKEN` (see `volumes.md`). This table says what can be limited at each provider, not the final list:

| Provider | Can be limited by | Consequence |
|---|---|---|
| DigitalOcean | Permission per resource type (*custom scopes*) | Deploy and cluster with different permissions. Already measured for volumes. |
| Hetzner | Project, and read or read/write | No fine-grained permissions. Recommend **one Hetzner project per cluster**: this way the token only reaches that cluster. |
| Vultr | Nothing: the API key gives access to the whole account. It only supports an allowed IP list. | Warn the person. Restrict the key to the IPs of their machine and the nodes. Recommend a separate sub-account. |
| Google Cloud | Service account with roles | One service account to deploy and another for the cluster, with more limited roles. |
| AWS | IAM user with a policy of actions | One IAM user to deploy and another for the autoscaler, with fewer actions; its key is given as `<id>:<secret>`. Not measured in a real test yet. |
| Cloudflare (monitor, load balancer) | Permission and zone | Token only for the zone and the services the spec uses. |
| GHCR (private apps) | `read:packages` | Already like this. |
| Backups (R2, S3) | Bucket | Key limited to the backups bucket. |

## With a team

When more than one person deploys, the agent offers `deploy_workflow`: changes to the spec are proposed with a pull request, GitHub comments the plan and the cost, and someone with write permission applies the reviewed plan. Nobody has the deploy token on their computer; the credentials and the access to the cluster live in Infisical. The first deployment is still done from a computer. See [ci.md](ci.md).

So that the team can operate from their own agent without having the credentials, the owner starts the **gateway** and gives each person a token with a role per cluster (`access_grant`). Each person connects their Claude Code to the gateway and sees only what their role allows: plans, app deployment, copies, telemetry. In production, `access_second_person` makes it so that whoever applies a plan cannot be the one who made it. See [remote-access.md](remote-access.md).

## With several environments

Test and production are two specs, each in its own folder ([environments.md](environments.md)). When the user asks for another environment of a system that already has a spec, the agent:

1. Asks for the name, the domain or domains of each app and, if it uses Infisical, the environment of its tokens.
2. Calls `environment_new`, which writes the new spec and says what is left to decide.
3. Goes over the sizes with the user and changes the file.
4. Opens `app_secrets_edit` with `like`: the page lists each variable the other environment has, to write its value in this one.
5. Calls `environment_diff` and shows how they differ before the first `plan`.
6. Continues with the usual deployment: `requirements`, `credentials`, `check`, `plan`, `apply`.

A **cold standby** (`standby: { of: a.yaml, databases: [...], cold: true }`, [cold-standby.md](cold-standby.md)) is a second cluster that does not exist until it is needed, so its deployment has no `plan`/`apply` (`plan` refuses it). After the main cluster is deployed, the agent saves the standby's credentials (the main cluster's `STARDUST_BACKUP_*` values), runs `check`, and calls `standby_ready`: it says how old the newest backup of each database is, which is what an activation would lose if the main cluster were gone. With `traffic: { witness }`, it calls it once with `setDns: true`, before the zone is delegated to the witnesses. When the main cluster is lost, or to move on purpose, `activate_plan` shows the machines, the steps and the cost, and `activate` with that id creates the cluster, restores the databases and starts the apps. Afterwards the standby's spec loses its `standby` section and gets the databases in `platform`.

## What `plan` does on its own

`plan` does not depend on whoever calls it remembering the previous steps:

- **It tests the same as `check`** before planning: the credentials and what the deployment needs besides them (below). If a credential is missing, the provider rejects it or it lacks a permission, or if an image or a program is missing, or the apps' secret variables cannot be read, it does not plan and says which one and why (`Not planned: ...`): this way it fails here and not halfway through `apply`, with machines already created. A warning (extra permissions) or a check that could not be done (the provider did not respond) do not stop it; they are shown with the plan. `--skip-check` (`skipCheck` in the MCP) plans without testing any of this, for when the check is wrong.
- **It looks for what is not credentials** (`src/preflight.ts`), only reading: that each image of each app exists and can be pulled (public ones too; one pinned to a digest is not queried), that the DigitalOcean account has each key the spec names in `sshKeys`, that the Hetzner project has the Talos snapshot with the spec's label and the Google Cloud one the Talos image, that the provider offers today in the region (on Google Cloud, in the zone) each machine size the spec creates (`src/size-check.ts`), and that OpenTofu and kubectl are installed (`kubectl` is only used after creating the machines). If the registry or the provider do not respond, it is left as a check that could not be done. On Google Cloud, if the account cannot read images, that search is skipped.
- **It reads the apps' secret variables the way `apply` will** (`src/app-vars-check.ts`), counting them and never showing a value. `secrets files` line: each `secrets:` file exists in the spec's folder and opens with `STARDUST_SECRETS_PASSWORD` (missing file, password not set or not the one the file was made with: failed; a file with no variables: warning). `infisical` line: each `infisical:` project, environment and folder can be read with the infisical CLI session or `INFISICAL_TOKEN` this computer has, the same `apply` uses (project or environment not found, not logged in, no access, CLI not installed: failed, with the reason; an empty environment: warning, since the app would start with none of its variables; Infisical not answering at all: warning, and `plan` goes on). Each file and each project is read once, whatever the number of apps that share it.
- **It brings the spec's warnings** (the ones from `validate`) in the MCP response, because they are part of what is approved.
- **It brings the cluster's monthly cost** at the end, with the minimum and the maximum if there is autoscaling. The witness and the cache the spec names have their cost in their own plan.

The permissions to create and delete cannot be tested without creating something, so `apply` can still find one that is missing.

**Machine sizes in the region** (`machine sizes` line, since December 8, 2026): that day DigitalOcean no longer offered `s-2vcpu-4gb` in nyc3, `check` did not see it and `apply` failed with `422 Size is not available in this region` after creating 5 resources. Now `check` (and `plan`, which tests the same) asks the provider for each machine type the spec creates: the control plane's and each group's (the autoscaler grows with the same size), and the witness's in a witness spec. DigitalOcean: `GET /v2/sizes` (`regions` and `available` of each size; the token already has `sizes: read`). Vultr: `GET /v2/regions/<region>/availability` (what the region has today) and `GET /v2/plans` (`locations`, to say where it is available); both are public and the key is not sent. Hetzner: `GET /v1/server_types` and `GET /v1/datacenters` (`server_types.available` of each data center in the location). Google Cloud: `machineTypes.get` in the zone (404 if it does not offer it; `roles/compute.instanceAdmin.v1` includes `compute.machineTypes.get`), and to suggest other zones, `aggregated/machineTypes` with the type of the same series (`e2-standard-2` for the `e2-custom-*`, which do not appear in the lists). The line fails naming the type, which part of the spec uses it, the region and the regions (the catalog's first) that do offer it; `plan` stops. If the provider does not respond or denies the read, it is a warning (`Could not check it`) and `plan` goes on. The cache is not checked (its registry machine is left for `apply`). It only has automated tests (`test/size-check.test.ts`); against the real APIs, only the shape of Vultr's public responses was looked at.

Tested on December 8, 2026 against the real APIs, only reading: on DigitalOcean, a spec with `s-2vcpu-4gb` in nyc3 gave `failed` and named the regions that did offer it (nyc1 among them); on Google Cloud, `ok` for an `e2-medium` witness and for a cluster with `e2-custom-2-4096` in us-central1-a, with an account that only has `compute.instanceAdmin.v1` and the network roles (no other permission was needed); on Vultr, `ok` for `vc2-1c-2gb` in ewr. Not tested: Hetzner.

**The apps' secret variables** (`secrets files` and `infisical` lines, since December 8, 2026): that day `plan` said nothing would fail for a spec whose apps named `secrets: secrets/cupones-core.env` files that did not exist, and `apply` would have created 15 machines to fail at the step that reads the variables inside the cluster. Nothing looked at apps with `infisical:` either. Now both are read before planning. To tell why the CLI failed, stardust keeps the `Response Code` and `Message` lines of its error (the last lines are only "Unable to fetch secrets" and a support link).

Tested on December 8, 2026, only reading, against the real Infisical with the CLI logged in to an organization with two projects: `prod` of one gave `can be read, 25 variables`; the empty `dev` of both gave the warning; an environment that does not exist and a project id that does not exist each failed with their reason (`404 ... Folder with path '/' in environment ... was not found`, `Project with ID ... not found`); with the CLI not logged in (an empty home folder) and with a malformed `INFISICAL_TOKEN`, `not logged in`. A secrets file that does not exist failed its line. Not tested: a project the account has no access to (a 403 other than a bad token), an Infisical that does not answer (the CLI then serves the last values it fetched, with a warning, and exits fine), a machine identity, and `plan`'s refusal for these lines with a real deployment ([not tested yet](tests.md#not-tested-yet)).

`plan`'s refusal only has automated tests (`test/plan-checks.test.ts`, `test/preflight.test.ts`); with a real cluster it is [not tested yet](tests.md#not-tested-yet).

**Tested on December 7, 2026 on DigitalOcean**, what is not credentials, with `check` (spec `preflight-do`, through the CLI and through the MCP, only reads, nothing created): with an SSH key the account does not have and a ghcr.io tag that does not exist, `check` failed those two lines and passed the public Docker Hub image; with the real key and tag it found nothing. Without OpenTofu or kubectl in the `PATH`, `check` failed its two lines and `plan` stopped in under 1 s naming both. On December 8, with these checks already joined to `plan`'s single refusal, it was repeated through the CLI: `check` gave the same and `plan` with the false key and tag answered `Not planned: 2 of what check tries would make apply fail` with those two lines, without planning anything. Through the MCP, and with `--skip-check`, that refusal was not repeated. Not tested: the Hetzner and Google Cloud lookups (only with simulated responses) and a private image.

## Errors that say what to do

When an error from a provider or the cluster says little by itself and stardust already knows it, the message ends with a paragraph that says what to do (`src/hints.ts`). This way the remedy arrives with the error, the same from the CLI as from the MCP, and the skill does not have to remember each case: it only tells the agent to read that paragraph to the person and follow it.

| Error | What it says |
|---|---|
| DigitalOcean does not allow creating the cluster's SSH key (403) | Which permission to add to the token, or to name a key of the account |
| A token lacks a permission (DigitalOcean names it; Google Cloud too) | Which one is missing, that a new token must be created with all the ones in `requirements`, and that what was already created is reused |
| Vultr rejects the address (`Unauthorized IP address`) | Which address to add to the Access Control of that key's user, and that repeating does not help |
| Port 6443 or 50000 of the cluster does not respond | That the outbound address is probably not in `adminCidrs` |
| The state cannot be read | Run `restore-state`, and do not restore if the cluster responds |

Each case came from a real test; the next one that appears is added there instead of to the skill. The texts only have automated tests (`test/hints.test.ts`) with copied or reconstructed errors: the Google Cloud one and the state one have not been seen with this paragraph on a real cloud.

## What `status` recognizes

`status` ends with a `What to do:` section when it finds something stardust has already seen in a real cluster (`src/status-advice.ts`). It reads it from the cluster, so it only says it when it applies, instead of the skill carrying "clusters applied before such a date":

| What it finds | What it says |
|---|---|
| Pieces with the agent image of an earlier stardust (the apps' deployer, the autoscaler, the node watcher, the exporters' watcher) | Which ones and with which version, and that `plan` and `apply` with the current spec update them |
| The same on Google Cloud, with an agent earlier than 0.1.20 | That a change of machines drops the databases' disks (`Input/output error`) and how to recover them |
| Volumes installed without the node watcher (DigitalOcean, Vultr and Google Cloud) | That a database waits about 6 minutes instead of 80 s when its machine shuts down, and that `platform` adds it |
| On Vultr, the disks' controller ending with code 139 | Which node to cordon and which pod to delete |

It only has automated tests (`test/status-advice.test.ts`); with a real cluster that has any of those cases it is [not tested yet](tests.md#not-tested-yet).

## What changed outside stardust (`drift`)

`drift` (MCP `drift`, CLI `drift <spec>`) says what changed in the provider's account since the last `apply` or `rollout`: a firewall rule added in the panel, a resized machine, a resource deleted by hand. OpenTofu reads every resource of the cluster from the provider and compares it with the state (a refresh-only plan, without the lock, so it does not stop the autoscaler), and changes nothing. For each resource it says whether it changed, and which attributes, or was deleted. If the change was on purpose, it goes in the spec; if not, `plan` shows how `apply` would put it back.

Tested only with automated tests, and with OpenTofu on a local file (the shape of its answer for a deleted resource). Not yet against a cluster in a real cloud.

## What is deployed, and by name

Each cluster, witness and cache keeps its state in `.stardust/` of the folder it was deployed from, so the user does not have to remember where each is: `apply`, `witness_apply` and `cache_apply` write it in a list in `~/.stardust/inventory.json`, and `destroy` takes it out. `inventory` (`stardust list`) shows that list, checked against the providers, with the cost of each and a total, and what stardust made in the providers that is in no entry and still bills. The agent calls it when the user asks what they have, and before ending a test. The read tools (`status`, `logs`, `app_logs`, `drift`, `database_backups`, `telemetry_*`) take the cluster's name instead of the path of its spec. See [inventory.md](inventory.md).

## What `apply` refuses to do

A warning in the plan can be overlooked: a person in a hurry, or an agent that calls `apply` right after `plan`. That is why what loses something does not depend on the warning: `apply` and `witness_apply` check it themselves, the same from the CLI as from the MCP, and refuse without changing anything. Each case has its own option, which does not work for the others. The same plan id is valid to repeat with the option.

| Case | What `apply` does | To continue |
|---|---|---|
| The plan resizes, replaces or deletes machines that already run, all at once | It refuses and names the machines | `rollout` makes the same change one node at a time. To apply it as is (a cluster nobody uses yet, or a first `apply` that was cut off): `--allow-offline` (`allowOffline` in the MCP) |
| A cluster that lost a failover comes back as a standby and would delete its earlier databases, with their disks | It refuses before touching the machines and names the databases | `--replace-databases` (`replaceDatabases`). What that cluster wrote after the failover is lost ([standby.md](standby.md#being-protected-again-a-as-bs-standby)) |
| The witness plan deletes the metrics volume | `witness --plan-id` refuses | Returning `telemetry.disk` to its size keeps them. To delete them: `--delete-metrics` (`deleteMetrics`) |
| An expired plan: a day after it was made, or an hour if it creates the Talos image on Vultr ([vultr.md](vultr.md#how-a-node-starts)). The plan's `expires` field says when | It refuses: the cluster and what was approved may have changed, and Vultr could no longer download the image | No option: plan again |

From Claude Code, the skill tells the agent not to pass any of those options on the first call or on its own: only after saying what is lost and after the person accepts it. What still depends on the agent is that yes: the engine guarantees that the option arrived, not who decided it.

If the standby cannot read the other cluster before the machines (it does not respond), the same refusal arrives at the standby's step, with the machines already changed; then you have to plan again before repeating with the option.

They only have automated tests (`test/apply-guards.test.ts`); with a real cluster it is [not tested yet](tests.md#not-tested-yet).

## What does not change

- Designing still does not ask for credentials.
- `plan` before `apply`, with the cost, and `apply` only with the approved id.
- Environment variables keep working, with priority over what is saved.

## Test with a new user (December 8, 2026)

A new Claude Code, with nothing from this conversation or from the person's configuration, only with the stardust plugin (the two skills and the MCP server), in an empty folder and with an empty `STARDUST_HOME`. A single `claude -p` process with streaming input, so that the MCP server and its local page live between messages as in an open Claude Code. The (simulated) person wrote in Spanish, without knowing Kubernetes: "a web app with PostgreSQL on DigitalOcean, as cheap as possible, the public image `traefik/whoami`, I have no domain".

| Step | What the agent did | Result |
|---|---|---|
| Design | Skill `stardust-design`; `catalog`, `validate`, `estimate`, `diagram`; detected the person's IP | Valid spec, diagram, 60.10 USD per month and an alternative without a load balancer for 48.10 USD |
| SSH key | The person did not know what it was: the agent created one and explained where to upload it; in the end one that was already in the account was used | Fine, but it is a step in the panel that stardust could save |
| Tokens | `requirements` with each token's permissions and where to create it; `credentials`; `check` | The page did not open (see below); with the fix, the link; the tokens passed `check` |
| Backups | Offered `spaces_setup` with the cost (5 USD per month) and asked for approval | Bucket and key created |
| Deployment | `plan`, explained what is created and the total cost, asked for approval, `apply` | Cluster, PostgreSQL and the app; the inside part in 4 min 19 s |
| No domain | Proposed `whoami.<ip>.sslip.io` with `apps_plan`/`apps_apply`; the Let's Encrypt email was not required | Valid HTTPS after 15 s |
| Worker node shut off abruptly | "The page stopped opening": with `kubectl` it saw the node off and the watcher's mark, explained why the app had nowhere to go and how to turn it on | When turned on, everything came back on its own in about 3 minutes; the agent checked it |
| Deletion | `destroy_plan` with the disk explicit, confirmation, `destroy` | 13 resources and the disk; said what was left in the panel |

What it found, from most to least serious:

- **`credentials` with no way out.** A client with no person in front (`claude -p`) rejects opening the page on its own, showing nothing; stardust answered "it did not open" and the agent had no way to give the link. Fixed: the message says to ask for the link with `showLink: true`, and the skill explains it (also for `app_secrets_edit`).
- **There was no status tool.** To diagnose, the agent used `kubectl` with the kubeconfig on disk; through the team's gateway it could not. Done: `status` (MCP, CLI and gateway with the `viewer` role), and the deploy skill calls it first when something stops working. Tested the same day on DigitalOcean (`st-test`, 1 control node and 1 worker node, an app with 2 replicas and a Redis): healthy, it said everything was fine; with the worker node off, after 2 min 30 s, it marked it `NOT READY` and out of service by the watcher, the app 0 of 2 and the Redis 0 of 1, and why each pod was waiting; turned on, everything was back after 2 min 30 s. `destroy` deleted the 12 resources and the disk.
- **Turning on a machine** was asked of the person in the panel, although stardust has the token that can do it. Done: `power_on_plan`/`power_on` (CLI `power-on`), on DigitalOcean, Vultr, Hetzner and Google Cloud. Tested on DigitalOcean the same day, with the limited deploy token: with everything on it said nothing was off; with the worker node off it found only that one, turned it on, and `status` said everything was fine 1 min 34 s later. Vultr, Hetzner and Google Cloud, only with tests.
- **The backups bucket and its key** are created by `spaces_setup`, but nothing deletes them: the person has to go to the panel. Done for Spaces: `backups_remove_plan`/`backups_remove` (CLI `backups-remove`), which does not do it while the cluster is still deployed. Tested against Spaces the same day: a bucket from `spaces_setup` with two files; it deleted both, the bucket (it answers 404) and its key, and forgot the credentials. R2, pending.
- **`estimate` did not include the backups bucket** (5 USD per month on Spaces); the agent added it on its own. Done: a note with the price of Spaces and R2 when there are databases.
- **The DigitalOcean SSH key** had to be uploaded by the person. Done on December 8: without `sshKeys`, the cluster creates its own that nobody uses (Talos does not use SSH) and `destroy` deletes it; the token asks for `ssh_key: create, read, delete`. Tested for real (see [tokens.md](tokens.md#digitalocean_token-deploy)).
- **No domain** and the Let's Encrypt email: the agent solved it by reading the code; it is now in the design skill. The same for the full name of the image (`docker.io/...`).

Cost of the test: about 0.15 USD of DigitalOcean and about 4 USD of the agent. Not tested: another provider, an own app that uses the database, or a person who makes a mistake with a token's permissions.

### Second test: WordPress on Vultr (December 8, 2026)

The same setup, with the plugin from the main branch at that moment. The person asked for "a WordPress on Vultr with MySQL, cheap but that does not go down if a machine fails, no domain yet".

| Step | What the agent did | Result |
|---|---|---|
| Design | Two options with cost (1 or 3 control nodes, 71 and 121 USD per month) and recommended the cheap one explaining what happens if each machine fails; discovered through `validate` that MySQL has no replicas and that apps have no disk | Fine; the default telemetry added a machine on DigitalOcean to a blog on Vultr, and the person had no account there |
| WordPress images | Proposed keeping them in R2 with a plugin, inside its own image | Fine, but WordPress without a disk is a stardust limit |
| Credentials | Asked only for the two setup ones (`STARDUST_VULTR_SETUP_KEY` and `STARDUST_CLOUDFLARE_SETUP_TOKEN`); saw that the R2 bucket already existed and asked before using it | The request to open the page went unanswered (`Request timed out`); with `showLink` it worked |
| `vultr_setup` | Vultr answered `Rate limit hit` when creating the users (the account had created many that day); the agent did not insist, said what was done and gave two paths | Not deployed |

It also found:

- **The database variables with another name.** WordPress asks for `WORDPRESS_DB_*` and `database:` gives `DB_*`; `env` only had fixed values, so the password could not arrive. It is solved with `$(DB_PASSWORD)` in `env`, which Kubernetes fills: tested the same day on DigitalOcean with `wordpress:6.8-apache` and a MySQL; the four variables arrived with their value and the installation page answered 200 (it connected to the database). It is now in the design skill and in [apps.md](apps.md).
- **A client that does not answer the request to open the page** left the agent waiting until the error. Now, after 3 minutes without an answer, `credentials` and `app_secrets_edit` give the link.
- **A token account without `ssh_key: create`** (the ones created before the cluster's own SSH key) makes `apply` fail with DigitalOcean's 403, without saying which permission is missing. Fixed the same day: the `apply` error says which permission to add, or to name a key of the account in `providers.digitalocean.sshKeys`, and the deploy skill explains it.

Not tested: the deployment on Vultr (because of the user limit), or WordPress with its images in R2.

## Steps to implement it

1. **Done.** `requirements` (MCP and `bun run cli -- requirements`): from the spec, the list of credentials with permissions and links, with tests per provider and per spec section (autoscaling, volumes, apps, backups). The deploy token's permissions come from the resources `compile` generates for that spec; if a resource appears with no known permission, it fails. All but the volumes' ones are still to be measured in a real test.
2. **Done.** Encrypted credentials file (`src/credentials.ts`) and its reading in every command that reaches the provider or the cluster (CLI) and in `plan`, `apply` and `rollout` (MCP). It only saves and loads the names the spec uses, so the file cannot set `PATH` or other variables, and it never saves the password. Until the page of step 3 exists: `bun run cli -- credentials-set stardust.yaml --env-file tokens.env` and `credentials-unset`.
3. **Done.** `credentials` (MCP and `bun run cli -- credentials stardust.yaml`): local page with a one-time link, which only answers requests addressed to itself (`Host` and `Origin`), with elicitation in URL mode if the client supports it and, if not, the link to show. Tested with a real MCP client in both cases.
4. **Done.** `check` (MCP and `bun run cli -- check stardust.yaml`), only with reads:
   - DigitalOcean: validates the token, tests the read of each permission the spec uses and warns if it reads what no cluster needs (domains, databases, Kubernetes, apps, billing). The volumes token, which is saved in the cluster, must not read anything but its own nor be the deploy one. Creating and deleting cannot be checked without creating something.
   - Google Cloud: `testIamPermissions` with the exact permissions of the spec's resources, including the create ones.
   - AWS: `GetCallerIdentity` (refuses the root user's key) and a few EC2 calls with `DryRun`, which answers whether the key may make them without making them.
   - Hetzner and Vultr: whether the token is valid; on Vultr, the permissions of its user that no cluster needs.
   - Backups: that the key reads the bucket. Registry: that the token pulls a ghcr.io image of the spec (the token is never sent to Docker Hub).
   - With the real token from the DigitalOcean tests it turned out that the deploy one does not need `account: read`: it was removed from `requirements`.
   - **Besides the tokens** (`src/preflight.ts`, 2026-12-07): the apps' images, what the provider wants prepared and the programs. `plan` tests it too; it is in [What `plan` does on its own](#what-plan-does-on-its-own), with what was tested.
5. **Done.** `STARDUST_AUTOSCALER_TOKEN` separate from the deploy one: `requirements` and the page ask for it, `check` tests it (as a token saved in the cluster) and `apply` saves it in place of the deploy one. Without it, `apply` finishes but warns that autoscaling was not installed.
6. **Done.** Skill `stardust-deploy` (`skills/stardust-deploy/SKILL.md`): credentials (`requirements` → `credentials` → `check`), what has to be prepared at each provider, `plan`, cost and `apply` with explicit approval, and the rollouts of a running cluster. `stardust-design` stays with the design and refers to it.
7. **Done.** Real test on DigitalOcean on 2026-12-06 with three limited tokens (deploy, autoscaler and volumes): `apply`, a disk, the autoscaler from 1 to 2 nodes and back, and `destroy`. The autoscaler also needed `tag: create` and `firewall: update`. Each token's permissions, and which ones were tested, are in [`tokens.md`](tokens.md).
