---
name: stardust-deploy
description: Deploy a stardust cluster spec to the cloud, or roll out a change to a running one, using the stardust MCP tools. Covers getting the provider tokens with only the permissions the spec needs (never pasted in the chat), checking them, planning, showing the cost and applying only on explicit approval. Use when the user has a stardust spec (for example stardust.yaml) and wants to deploy it, create the cluster, set up its tokens or credentials, apply a change such as scaling to a cluster that is already running, or remove a cluster.
---

# Deploying with stardust

The spec in the user's repository (for example `stardust.yaml`) is what gets deployed. If there is none yet, design it first with the stardust-design skill. Every tool takes the spec as text: read the file and pass its content.

Reply in the user's language. Deploying creates real machines and costs money: never call `apply`, `rollout_run` or `destroy` without the user's explicit yes to what you showed them.

## First deployment

### 1. Credentials

Never ask the user to paste a token, key or password in the chat, and never put one in a file of the repository. They go through the page of step b, which saves them encrypted on the user's computer.

a. Call `requirements`. It lists each token and key this spec needs: what it is for, the **only** permissions to give it, where to create it, whether it is kept inside the cluster, and whether it is already set or saved. Show it to the user as a short list, one token per item, with its permissions and its link. Say plainly:
   - Create each token with exactly those permissions, never "Full Access": the ones kept in the cluster could be read by anyone who takes the cluster.
   - The tokens marked as kept in the cluster (autoscaler, volumes, backups, registry) are separate from the deploy token, never the same one.
   - Vultr with volumes: the user of `STARDUST_CSI_TOKEN` needs VFS list and read besides block storage and instances (the disk driver lists the file systems first); without it every disk stays Pending with a 403, and `check` says so.
   - Vultr with volumes: `STARDUST_CSI_TOKEN` is the key of a second Vultr user, used from inside the cluster, so its Access Control must allow the addresses of the nodes, which exist only after `apply`. `apply` (and `platform_apply`) lists them when it installs the volumes: show that list and ask the user to add each address to that Vultr user, and again whenever nodes are added or replaced. Until they do, disks are not created and a database stays Pending. If stardust made that user (`vultr_setup`) and the setup key is saved, `apply` allows them itself (its output says so); after a `rollout` or new autoscaled nodes, call `vultr_setup_plan`, show the addresses it would allow, and after their yes `vultr_setup_apply`.
   - Vultr refuses a key from an address that is not in Access Control, and some connections leave through more than one address: `check` names the address refused; the user adds it too. Until they do, `plan` and `apply` fail now and then with `Unauthorized IP address`; do not retry in a loop, ask for the address to be added.
   - Vultr: a plan that creates the Talos image says to apply within an hour (the address Vultr downloads it from expires). If the user approves later than that, plan again and show the new plan.
   - Hetzner tokens cannot be limited: suggest a Hetzner project only for this cluster. Vultr keys have the permissions of their user: suggest a Vultr user only for stardust, with Access Control limited to their address.
   - DigitalOcean: choose "Custom Scopes". The panel adds some scopes on its own (marking `create` or `update` marks `read`; `droplet: create` adds `vpc: read` and `snapshot: read`): that is expected, leave them. A token's scopes cannot be edited once generated, so a missing one means creating a new token.
   - The full reference of what each token needs, and which were tested, is in https://github.com/argenisleon/stardust/blob/HEAD/docs/tokens.md.

   - **Vultr can be done for them.** When the spec is on Vultr and requirements lists Vultr keys as missing, offer this instead of the panel: they create one service user in Vultr (Manage Organization > Users > Service User) with a policy of only the two actions requirements shows for `STARDUST_VULTR_SETUP_KEY`, and enter its key with `credentials`. Then `vultr_setup_plan` with the spec file: it says which users it would create (deploy, autoscaler, disks), each with a policy of only its permissions, and what it would allow in their Access Control (adminCidrs for the deploy user, the nodes' addresses for the others). After their yes, `vultr_setup_apply` with its id, then `check`. The setup key's own user needs Access Control too: every address this computer goes out from (if Vultr answers `Unauthorized IP address`, add the address it names). Until `apply`, `check` fails for the autoscaler and disk keys with `Unauthorized IP address`: expected, since a new service user allows no address and the nodes do not exist yet; go on to `plan`. With the setup key kept, `apply` allows the nodes itself; after a `rollout` or when the autoscaler adds nodes, call `vultr_setup_plan` again.
   - **Cloudflare can be done for them.** When requirements lists `STARDUST_CLOUDFLARE_TOKEN` or the backup keys as missing, offer this instead of the dashboard: they create one account token, `STARDUST_CLOUDFLARE_SETUP_TOKEN`, with the two permissions requirements shows, and stardust creates the rest (the Cloudflare token, an R2 bucket for the backups with a key limited to it, and the backup password). They enter that one token with `credentials` (with `STARDUST_SECRETS_PASSWORD`, unless the folder is linked to Infisical), then call `cloudflare_setup_plan` with the spec file, show what it would create, and after their yes `cloudflare_setup_apply` with its id. If the backups should go elsewhere (Spaces, S3), they create that key themselves. DigitalOcean and Hetzner tokens cannot be created this way: their APIs do not allow it. Afterwards suggest deleting the setup token in Cloudflare if no other cluster will use it.
   - If `cloudflare_setup_apply` fails with a permission error, the setup token lacks one of its two permissions: it must be an *account* token (Manage Account > Account API Tokens), not a user token. Nothing that failed was kept; tokens already created show in its output and in Cloudflare.

b. When they have created them, call `credentials`. It opens a page on their computer where they paste each one; tell them so, and wait until they say they saved. If the tool returns a link instead, show that link: it only works on their computer, once, for 10 minutes.

c. Call `check`. It tries each token against its provider, only reading: nothing is created and nothing costs money. Then:
   - `failed` or `missing`: tell the user which token, what is wrong and how to fix it (usually: create it again with the permissions requirements lists, and save it with `credentials`). Do not go on until `check` shows none.
   - `warning`: the token works but has more permissions than needed. Explain the risk in one sentence and recommend replacing it; go on only if the user prefers to.
   - Create and delete permissions cannot be checked without creating something; `apply` will tell if one is missing.

d. **Secret variables of the apps** (passwords, API keys of the app itself), when the spec has apps. They are not tokens of the cluster: they live encrypted in the repository, in the file each app names with `secrets: secrets/<app>.env`, so whoever deploys the repository gets them.
   - Call `app_secrets` with the path of the spec file. It lists the names each app holds, never the values, and which ones a `.env.example` asks for that are missing. If an app needs secrets and has no `secrets` file, add one to it in the spec first.
   - To add or change them, call `app_secrets_edit`: a page on the user's computer, like `credentials`. Tell the user they can type them, or import a `.env` they already have (for example from their current hosting) by its path; the values never pass through the chat. After importing, suggest deleting that plain `.env`.
   - When they say they saved, call `app_secrets` again to confirm, and remind them to commit the `secrets/` files (encrypted) and never a plain `.env`. Everyone who deploys needs the same `STARDUST_SECRETS_PASSWORD`; it is never in the repository.
   - If the app's variables already live in Infisical (ask; teams often keep them there), do not import them: add `infisical: { project: <id>, environment: <slug> }` to the app instead of `secrets`, and call `app_secrets` to confirm the names arrive. Warn the user before a test with another environment's variables: they carry real credentials (queues, payments, databases); set in `env` what the cluster does not give (such as `DB_HOST_WRITE`) and leave queue workers out of the test.
   - For a team, or a user tired of typing the password: suggest keeping stardust's tokens and passwords in an Infisical project only for them, linked with `infisical init` in the folder of the specs; the server takes them at start (`docs/tokens.md`, "Credenciales en Infisical"), so the user restarts Claude Code after setting it up. Its log line says which names it took. If it says it could not read them, tell the user to run `infisical login` (and check `infisical login status` shows the right organization: the browser may open another account's profile); until then the `credentials` page still works.

e. **Images of the apps**, when the spec has apps. The cluster runs the image each app names (in ghcr.io, or a public one in Docker Hub written in full, such as `docker.io/library/nginx:1.29`) and deploys every new version pushed to that tag, so the image must exist before `apply`. The user's own code goes to ghcr.io (`apps_workflow`); Docker Hub is for public images used as they are. A private Docker Hub image cannot be used: suggest moving it to ghcr.io.
   - If the app's repository has no workflow that publishes it, call `apps_workflow` with the app's name (and `context` when the app is a folder of a larger repository). Save what it returns in `.github/workflows/` of the app's repository, which may not be the one of the spec, and ask the user to commit and push it.
   - Wait until the first run of that workflow ends well in GitHub (Actions tab) before planning: if the image is not there, the app cannot start.
   - A private package needs `STARDUST_REGISTRY_USER` and `STARDUST_REGISTRY_TOKEN` (a classic token with only `read:packages`): `requirements` lists them and `credentials` saves them.

### 2. What stardust does not do yet

Before planning, make sure of these and tell the user what is missing:

- **Hetzner:** a Talos snapshot labelled `os=talos` in the project (Hetzner cannot import an image from a URL).
- **DigitalOcean:** an SSH key in the account, listed in `providers.digitalocean.sshKeys`.
- **Google Cloud:** the Talos image uploaded once to the project (named `talos-v1-14-7` for Talos v1.14.7, or set `providers.gcp.image`).
- OpenTofu installed where the MCP server runs, and kubectl for rollouts.

### 3. Plan and cost

Call `validate`, then `plan` with `specFile`, the path of the spec file (not its text): `apply` reads from its folder the apps' secrets files and, for a standby, the spec of the main cluster. Summarize what will be created, and call out anything replaced or deleted. Call `estimate` and show the monthly cost; with autoscaled pools, show it at the minimum and at the maximum.

### 4. Apply only on explicit approval

Ask the user to approve that plan and that cost. Only after a clear yes, call `apply` with the cluster name and the plan id from that same plan. If the spec changed since, plan again and ask again.

After `apply`, report what it says, including every warning (for example, autoscaling not set up because `STARDUST_AUTOSCALER_TOKEN` is missing: run `requirements` and `credentials` for it, then roll out).

When `apply` fails:

- **A permission is missing** (for example `You are missing the required permission tag:create`): say which token lacks it. The user creates a new token with the permissions `requirements` lists, saves it with `credentials`, and you run `check`, `plan` and ask for approval again. What was already created stays and keeps costing; the next `apply` continues from there.
- **The API does not answer** (`connection ... timed out` on port 6443 or 50000): the user's public address is probably not in `adminCidrs`. Some connections change address (mobile data, some providers alternate two): ask them to check theirs, add every address they use to `adminCidrs`, and plan again.
- **`the state could not be moved into the cluster and stays on disk`** after `apply`: the cluster works, but its state is only in `.stardust/<cluster>` on this computer, and the autoscaler (which reads it from the cluster) cannot change machines. Tell the user not to delete that folder, and run `plan` and `apply` again a few minutes later: the next `apply` moves it. If it fails again, show the reason in the parentheses.
- **An apply that was cut off** (the session or the computer stopped mid-apply): the machines may already exist. Do not delete anything by hand; call `plan` again with the same `specFile`. It picks up where apply stopped (it also finishes moving the state into the cluster if that was cut off), shows what is left, and a new `apply` with its id installs the rest; a plan with nothing to create still installs the platform and the apps.
- **The state cannot be read** (`could not be read`, `error loading state`, or the hint to run restore_state): the cluster keeps its own state, so when its machines are gone (deleted in the provider's panel, a lost region) stardust cannot see what exists. Call `restore_state_plan`: it says how old the copy on this computer is and whether the cluster answers. If it answers, do not restore; the problem is elsewhere (often `adminCidrs`). If not, after approval `restore_state`, then `destroy_plan` to clean up what is left, or `plan` to build it again.
- **"planning again gives other changes":** node autoscaling changed the cluster after the plan. `apply` already plans again on its own and goes on when the changes are the same; when they differ it stops. Plan again, show it and ask again.

## Changing a running cluster

**The apps only** (new secret variables after `app_secrets_edit`, a new image tag, an app added or removed in the spec): call `apps_plan` with the path of the spec file and show what it lists, including any app it would delete. After the user approves, call `apps_apply` with that id: running apps restart one replica at a time, and no machine is touched. Pass `email` the first time an app publishes a domain (Let's Encrypt registers its certificate with it).

**The platform only** (a `platform` section added to a cluster already deployed: volumes, databases, Redis): call `platform_plan`, show it, and after approval `platform_apply`. It installs only what is missing and never deletes a database or a Redis. Credentials it needs (the volumes token, the backup storage) must be saved first: `requirements` and `credentials`. Then `apps_plan`/`apps_apply` so the apps that name it get its variables.

**Redis** (`platform.redis`, for queues and caches): an app with `redis: <name>` gets `REDIS_URL`, `REDIS_HOST`, `REDIS_PORT` and `REDIS_PASSWORD`. Tell the user what their framework must read: Laravel needs `QUEUE_CONNECTION=redis` (older apps read `QUEUE_DRIVER`) in the app's secrets (`app_secrets_edit`), and its `predis` package or the `redis` PHP extension (`REDIS_CLIENT=predis` for the first). When it is full it refuses new jobs with an `OOM command not allowed` error instead of dropping old ones: the fix is more `memory` in its line of the spec, applied with `platform_plan`/`platform_apply` (it restarts for a few seconds and keeps its jobs; a cluster too small for it shows the pod Pending), or more workers that keep up. Its disk `size` is not changed after it is created. If its node goes down, it comes back on another node keeping every job written: in under a minute when it stopped before the node went down (measured 46 to 54 s), and in about a minute and a half when the node went first (the node guard lets its disk go once the machine is off); meanwhile the apps cannot enqueue, so tell the user their app must retry the connection instead of failing the request. A node that hangs without powering off has not been tested. It has no backups and no copy in a standby: a failover starts with an empty queue, so jobs waiting at that moment are lost; say so when the user relies on a queue.

**Databases** (PostgreSQL or MySQL of the platform section):

- To see which copies exist, or check that backups happen: `database_backups`. For PostgreSQL it lists one archive per database (named after the database and when it was created), not each copy: a restore names the database in `from` and, to go back to a moment, `at`.
- Before a risky change (a migration, a big import): offer `database_backup`, which saves a copy now.
- To recover data (a bad migration, rows deleted, a cluster lost): `database_backups` to find the copy and moment, then `database_restore_plan` into a **new** database, never the same name; show it and, after approval, `database_restore`. Then point the app at the new database (its `database` in the spec, or its secrets) with `apps_plan`/`apps_apply`, and add the new database to the `platform` section so the spec says what runs. A restore never writes over a database.
- **When the node of a database goes down**: a PostgreSQL with 2 instances (the default) switches to its replica in 8 to 25 s; a database with 1 instance, or MySQL, comes back on another node with its data in about 80 s when the machine is off (measured with MySQL and PostgreSQL, no committed write lost): the node guard of the platform (`stardust-node-guard`, agent 0.1.8) sees the machine off in DigitalOcean and makes Kubernetes let go of its disk. If the machine is on but does not answer, the guard leaves it, and the disk is released after about 6 minutes. A cluster whose volumes were installed before agent 0.1.8 has no guard: offer `platform_plan`/`platform_apply`, which adds it. Tell the user that is the outage to expect, and that a standby in another cluster is what avoids it. A Laravel `queue:work` exits when it loses the database and Kubernetes restarts it with growing pauses, which stardust caps at 30 s, so the queue resumes at most half a minute after the database (up to 5 minutes on a cluster pinned to Kubernetes older than 1.35); jobs wait in Redis and are not lost.
- Creating a database is not a restore: add it to `platform` and use `platform_plan`/`platform_apply`. Copies in another cluster that take over when this one is lost are the `standby` section of that cluster.

**Watching a cluster and taking over** (clusters with database copies in another cluster, the `standby` section):

- **A witness** (a small machine on a third provider that the clusters report to): its spec starts with `witness:`. `requirements`, `credentials` and `check` take it like a cluster spec (its token is saved apart). Then `witness_plan`, show it and its cost, `witness_apply` after approval, and `witness_test` so the user sees an alert arrive. To delete it, `witness_remove_plan` and `witness_remove`. With DNS on the witnesses, recommend two in different providers: with one, losing it takes the domains down. If `apply` or `failover` says a witness "did not take the zone", tell the user it catches up from the other witnesses within a minute of being back, and check it answers (a witness created before 2026-12-07 does not: apply its spec again, which replaces the machine and keeps its address).
- **Telemetry** (metrics of the clusters kept on the witness and shown in Grafana, docs/telemetria.md; DigitalOcean witnesses only): add `telemetry: {}` (or `{ disk, retention }`) to the witness spec, run `requirements` for it again (its token now also needs `block_storage`), then `witness_plan` (the machine grows to 2 GB and a volume is added: show the new cost) and `witness_apply`. Apply the witness before any cluster names it. Then in each cluster's spec `platform: { telemetry: { witness: <file> } }` and `platform_plan`/`platform_apply` with the `specFile` (it reads the witness spec next to it). To answer questions about load, memory, disks, restarts or the databases, call `telemetry_query` with PromQL; every series has a `cluster` label. When the user wants to see the dashboards, `telemetry_open` and give them the address (it only works on their computer, for 2 hours). "No data" right after apply is normal for a minute or two (new series take that long to show); if it lasts, vmagent cannot reach the witness (`kubectl -n stardust-telemetry logs deploy/vmagent`). Taking `telemetry` out of a cluster's spec and applying removes it from the cluster; the metrics already sent stay on the witness. If the witness plan would delete `digitalocean_volume.telemetry`, every metric is lost: warn the user and do not apply without an explicit yes.
- **Creating a standby** (a cluster whose spec has `standby: { of: <main spec>, databases: [...] }`): `plan` with its `specFile` and `apply`, from the same folder as the main cluster. The first `apply` creates the machines and then says the main cluster's firewall does not let them reach the database port, printing the `inbound` lines. Add them to the main cluster's spec, change it with `rollout_plan` and `rollout_run` (it keeps running), then `plan` and `apply` the standby again: this time it copies the databases and deploys its apps, with the background ones stopped until failover.
- **A certificate that does not come** on a domain used in many tests or redeployed often: Let's Encrypt issues 5 per week for the same name; `apply` of a standby says the main cluster has no certificate yet. Tell the user when the limit lifts (the order's message says it) or use another host name.
- **In another cloud**: the main cluster on DigitalOcean and the standby on Vultr is tested with PostgreSQL (docs/standby.md). Apply the main cluster first and wait until it ends; its database needs 2 instances from the start, since stardust does not change them later. On Vultr the copy waits until the addresses of its nodes are allowed for the key of the disks.
- **The monitor** of a cluster (`monitor: cloudflare` or `monitor: { witness: <file> }` in its spec): `monitor_plan` and, after approval, `monitor_apply`; with `remove: true` to stop watching. If `monitor_apply` fails with a network error (such as `ECONNRESET`), call `monitor_plan` again and retry; repeating it is safe.
- **Failover** makes the standby cluster the main one when the main is lost, or on purpose. It has no undo: call `failover_plan` with the standby's spec, show all of it, and ask for an explicit yes naming the cluster. Then `failover` with that id. Afterwards take `standby` out of that cluster's spec and put its databases in its `platform`, so the next plan matches what runs; the old main cluster must not be used as it is again.
- **Protected again** after a failover: when the old main cluster answers, it can stand by for the new one instead of being destroyed. In the new main's spec, open each database port to the old main's nodes (`inbound`; its apply says what is missing) and change it with `rollout_plan` and `rollout_run`. In the old main's spec, take those databases out of `platform` and add `standby: { of: <new main spec>, databases: [...] }`, then `plan` with its `specFile` (it must change no machines; if it would, stop and ask) and `apply`. Before that `apply`, tell the user plainly: its databases from before the failover are **deleted with their disks** and copied again from the new main; anything it wrote after the failover (only if its apps ran meanwhile) is lost. It only deletes databases the new main marked as taken over from it. If apply says a database "accepts writes" and was not marked, do not delete it yourself without the user's explicit yes.

For any other change, never use `plan` and `apply` on a running cluster: they resize or delete all the nodes of a group at once. Everything must stay online, so use the rollout tools:

1. Get the new spec (with the stardust-design skill, or `scale` for more nodes or bigger nodes), and show the cost before and after with `estimate`.
2. Call `check` if the change needs new credentials (for example the first autoscaled pool, or volumes): `requirements` tells.
3. Call `rollout_plan`. It returns the ordered steps (nodes added first, resized one at a time behind a temporary node, drained before removal) and a rollout id, or the reasons the change cannot be made online.
4. Show the steps. Call `rollout_run` with that id only after the user approves them. It takes several minutes per node.
5. Save the new spec to the user's file once the rollout completes.

When a rollout is refused, explain the reason and the way out; never bypass it on your own:

- **A workload has a single replica:** ask the user to run it with at least 2 replicas. Set `allowDisruption` only if they accept that workload being briefly offline.
- **Single control plane node being resized:** the Kubernetes API is offline while it reboots; workloads keep running. Set `allowControlPlaneOutage` only if the user accepts that.
- **Moving the cluster to another provider or region:** create a new cluster there with its own spec, move the workloads, then remove the old cluster.
- **Changing the control plane count or the Talos or Kubernetes version:** not supported online yet; say so.
- **Resizing down on Vultr:** Vultr only resizes up. Suggest a new pool of the smaller size, moving the workloads, then removing the old pool.

Resizing down on Hetzner and DigitalOcean works only down to the size each node was created with (resizes keep the disk); pass on the warning `scale` returns. Google Cloud can resize to any size.

## Another environment (test and production)

An environment is a cluster of its own with its own spec, in a folder of its own of the same repository (`test/stardust.yaml`, `prod/stardust.yaml`; docs/ambientes.md). When the user wants another environment of a system that already has a spec, do not copy the file by hand:

1. Ask the name of the new cluster (such as `shop-prod`), its folder, the domain of each app that has one, and, when the folder is linked to Infisical, the Infisical environment that will hold its tokens (such as `prod`).
2. Call `environment_new`. It writes the new spec and creates nothing in any provider. It refuses what would make the two share a name, a folder, a domain or their tokens: pass on what it asks for.
3. It copies the sizes of the other environment. Go through the list it returns with the user (nodes, replicas, disks) and edit the new file; show the cost with `estimate`.
4. Secret variables are never copied: production gets keys of its own. Call `app_secrets_edit` with the new spec and `like` set to the spec it was copied from: the page shows a field for each variable the other environment has, so the user only types the values. Confirm with `app_secrets` and the same `like`.
5. Call `environment_diff` and show the user how the two differ, and anything under "Shared by both", before the first plan.
6. Continue with "First deployment" for the new spec: its own `requirements`, `credentials` and `check`. Tell the user to make tokens for this environment, not to reuse the other's. Say plainly that a DigitalOcean token reaches the whole account, so to keep test from ever touching production they need a separate DigitalOcean team for it.

Tokens never cross: each spec names its Infisical environment in `credentials.infisical`, and credentials saved on the computer are per cluster. If a tool says a token is missing right after working on another environment, that is why: this environment has none of its own yet.

**Promoting a version.** The cluster deploys what reaches the image tag an app names. Test names the tag of the branch (`:main`), which moves on each push. Production names the tag of a commit (the app's workflow pushes one per commit, the full commit id), which never moves. To promote, change that tag in the production spec and run `apps_plan` and `apps_apply`, or open a pull request when the team deploys from GitHub. To go back, put the earlier tag. If `environment_diff` says both run the same moving tag, warn the user that every push reaches production at once.

**A branch per environment.** When the user wants each branch of the app's repository to reach its environment by itself (`develop` to test, `main` to production), give each spec its own image tag (`:develop` in test, `:main` in production) and call `apps_workflow` once per environment, with that spec and its `branch`. It returns a different file name for each (`build-<app>-develop.yml`, `build-<app>.yml`); both go in the app's repository, and each must be in the branch it builds, since GitHub runs a workflow from the branch that is pushed. Promoting is then merging `develop` into `main`. Tell the user what they give up: production deploys without a plan to review, and its image is built again instead of being the one that was tested; suggest protecting `main` in GitHub (pull requests and reviewers). The `branch` of `deploy_workflow` is another thing: the branch of the repository of the specs whose changes are planned.

Always pass each spec by its path from the folder the agent runs in, and keep running from that folder: the local state of every cluster is kept in `.stardust/<name>` there.

## Deploying from GitHub (a team)

When more than one person deploys, or the user does not want the deploy token on anyone's computer, offer `deploy_workflow` (docs/ci.md). It needs a cluster already created from this computer, whose spec folder is linked to an Infisical project holding stardust's credentials (`infisical init`); DigitalOcean only.

1. Call `deploy_workflow` with the spec file. It saves the access to the cluster in that Infisical project as `STARDUST_ACCESS_<NAME>`. Tell the user it is administrator access to the cluster: that project must be given only to who deploys, never to every developer.
2. Save the workflow it returns as `.github/workflows/stardust-<name>.yml` in the spec's repository, with `.infisical.json`, and ask the user to commit and push them.
3. Tell the user to create a machine identity in Infisical with Universal Auth and the Member role in that project, and to add its Client ID and Client Secret to the repository as the secrets `INFISICAL_CLIENT_ID` and `INFISICAL_CLIENT_SECRET`. Never ask for them in the chat.
4. Explain the flow: each pull request that changes the spec gets its plan and cost as a comment; each push to the branch is planned; someone with write access applies it with Actions → Run workflow and the id of that run. It applies only if the cluster has not changed since that plan; otherwise it refuses, and the newer plan must be reviewed.

With several environments, call `deploy_workflow` once per spec: each gets its own workflow, which reads the Infisical environment its spec names.

If the run says there is no access to the cluster, `deploy_workflow` was not run, or the workflow reads another Infisical environment (`credentials.infisical` in the spec, else `STARDUST_INFISICAL_ENV`). If a first plan fails with `Project ID is required`, the stardust commit in the workflow is older than the fix: generate it again. A cluster is never created from the workflow: create it from a computer first.

## Removing a cluster

Only when the user asks to remove, delete or destroy a cluster:

1. Call `destroy_plan` with the cluster name. Show its whole text: what will be deleted, that every app in it stops, and its disks.
2. If it lists disks, ask what to do with them: **keep** (they stay, still charged, and can be used again) or **delete** (they and the data of the apps and databases are gone). If it could not list them, say so; the only way on is keep. Never choose for the user.
3. Ask for an explicit yes to destroy that cluster by name. Only then call `destroy` with the id from that same `destroy_plan` and, if there were disks, their choice. The id is valid for 15 minutes and only once; if it expired, call `destroy_plan` again and show it again.
4. Report what `destroy` says, including disks kept and still charged. The tokens of the cluster stay saved on the user's computer and in their provider account: suggest deleting them in the provider's panel if the cluster will not come back.
