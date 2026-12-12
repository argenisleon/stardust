# stardust

**Talk to your AI agent. Get multi-cloud Kubernetes that survives a provider outage.**

Infrastructure that survives losing a whole cloud, for a small team, on cheap machines, run by talking to your AI agent.

stardust turns a YAML file into your own Kubernetes cluster on Hetzner, Vultr, DigitalOcean, Google Cloud or AWS. It can keep a second cluster in another provider, with your databases replicated and your apps running, and move your traffic there in about a minute when the first one goes down. A small machine in a third provider watches both, keeps your metrics and wakes you up.

It ships as an MCP server and two skills, so you design, deploy and operate all of it from an AI agent. The same engine is a CLI for people who prefer to type.

> Detailed guides are in [`docs/`](docs), and on the [documentation site](https://argenisleon.github.io/stardust/) in English and Spanish. For agents without the MCP server, the site also has [`llms.txt`](https://argenisleon.github.io/stardust/llms.txt) and [`llms-full.txt`](https://argenisleon.github.io/stardust/llms-full.txt). [Este README en español](README.es.md).

## Why stardust

Setting up the infrastructure a large company has (autoscaling, databases replicated to another cloud, failover, monitoring from the outside, least-privilege credentials) usually takes weeks of an SRE's time, or locks you into one provider's managed services. stardust gives a small team that setup from a spec file:

- **It survives losing a cloud.** A standby cluster in another provider keeps a synchronous copy of your PostgreSQL or MySQL databases and the same apps. `failover` promotes it in 1 to 3 minutes, with no confirmed write lost in the tests. With `pair`, neither spec says which cluster is the primary, so nothing has to be edited after a failover, and the old primary comes back as the new standby. Or keep the standby **cold**: it does not exist and costs nothing until `activate` creates it from the backups. ([standby](docs/standby.md), [cold standby](docs/cold-standby.md))
- **Something outside your clusters watches them.** A *witness*, a small machine in a third provider (about 6 USD a month), receives a heartbeat from every cluster, alerts you when one stops answering or a replica falls out of sync, serves the DNS that sends visitors to whichever cluster is alive, and stores your metrics. A cluster that dies does not take with it the metrics that explain why. ([witness](docs/witness.md), [telemetry](docs/telemetry.md))
- **No managed services, no lock-in.** stardust only uses virtual machines, firewalls and load balancers. Kubernetes runs on [Talos Linux](https://www.talos.dev/), which you own. Databases, Redis, Convex and volumes run inside the cluster. The same spec works on any of the five providers, and the state lives in the cluster itself, not in a cloud bucket.
- **It scales on its own without going offline.** Pods scale with HPA from the first deploy. Nodes scale between a `min` and a `max` with the official Cluster Autoscaler, without any provider autoscaling group, and the `max` is your spending cap. Bigger or smaller machines roll out one node at a time, without lowering capacity.
- **Secure by default.** Each token gets only the permissions its job needs, measured in real tests and not guessed. Tokens are typed on a local page, never in the chat, and kept encrypted. App secrets are encrypted in the repository or read from Infisical. Database backups are encrypted, with point-in-time recovery for PostgreSQL. Talos has no SSH and no shell. The Kubernetes and Talos APIs only answer the addresses in `adminCidrs`.
- **Your agent runs it, with guardrails.** Nothing touches the cloud without a reviewed plan and its monthly cost. Destructive actions take two steps with an id, plans expire, and `apply` refuses to restart running machines unless you say so. For a team, the gateway gives each person a role per cluster and can require that a different person applies a plan.
- **Apps and environments included.** Declare your apps in the same file: GitHub Actions builds the image and the cluster deploys it (42 s from `git push` in the test). Staging and production are separate clusters, and `env-diff` tells you how they differ.
- **Tested on real clouds, with numbers.** More than 100 tests on real accounts are written down with their results, and so is what has not been tested yet ([`docs/tests.md`](docs/tests.md)).

### Works with any agent that speaks MCP

The engine is a standard [MCP](https://modelcontextprotocol.io) server, so any MCP client and any model can call its tools. This repository is also a Claude Code plugin that bundles the server with two skills ([`stardust-design`](skills/stardust-design/SKILL.md) and [`stardust-deploy`](skills/stardust-deploy/SKILL.md)). The skills are plain Markdown and other agents can follow them as instructions. stardust has only been tested with Claude Code.

## What has been tested

On real cloud accounts ([full list](docs/tests.md)):

| What | Result |
|---|---|
| Failover between two clouds (DigitalOcean → Vultr), with PostgreSQL | Promoted in 142 s with every row; the standby refused writes until then |
| Failover on Google Cloud, with the witness DNS and the primary's machines stopped | DNS moved to the standby in 26 s; `failover` in 136 s; 150 of 150 rows |
| Synchronous PostgreSQL replica in another cluster | 0 of 330 confirmed rows lost; 23 ms per commit |
| Semi-synchronous MySQL replica in another cluster | 0 of 218 confirmed rows lost; promoted in 11 s |
| Way back (A → B → A), with the old primary as the new standby | Rejoined and copied the data in 2 min 31 s |
| Resizing nodes under load (high availability) | 0 errors in 81 065 requests |
| Node autoscaling from 2 to 4 | Up in 62 s; 93 533 requests without errors |
| Apps: `git push` to the new version | 42 s |
| Tokens limited to the permissions `requirements` lists | Deploy, autoscaler, volumes, load balancer, witness and telemetry worked |

Most tests ran on DigitalOcean; Vultr and Google Cloud have their own. **Hetzner and AWS have not been deployed on a real account yet**: their generated configuration passes `tofu validate` (AWS also a `tofu plan`), nothing more. `traffic: cloudflare` is untested because it needs Cloudflare's paid Load Balancing; the witness DNS does the same job and is tested.

## How it works

```
stardust.yaml ──▶ validate ──▶ diagram + cost ──▶ plan ──▶ approval ──▶ apply
   (spec)                       (Mermaid)        (OpenTofu)            (OpenTofu)
```

1. You describe the cluster in YAML with neutral sizes (`small`, `medium`, `large`).
2. stardust maps them to each provider's machine types and generates the OpenTofu configuration.
3. Scaling is a change to the YAML: `count` to scale out, `size` to scale up.
4. Nothing changes in the cloud until `apply` or `rollout --run`, which only accept a plan that was already reviewed.
5. A running cluster changes with `rollout`, which keeps it online. `apply` refuses a plan that changes running machines all at once, unless you pass `--allow-offline` ([what else it refuses](docs/user-flow.md#what-apply-refuses-to-do)).

**One cluster per provider.** Each cluster lives in one provider and one region. To be on several providers you create one cluster in each (one spec file per cluster) and send traffic to them with DNS or a load balancer in front. Each cluster stays simpler, there is no cross-cloud latency inside a cluster, and the design stays compatible with Cluster API if stardust adopts it later.

## Disaster recovery across clouds

A cluster B can be the **standby** of a cluster A in another provider:

```yaml
# b.yaml
name: shop-b
provider: vultr
region: ewr
# ... pools with loadBalancer 443 -> 30443, like A
platform:
  storage: true              # disks for the copies
standby:
  of: a.yaml                 # A's spec
  databases: [shop]          # PostgreSQL or MySQL from A's platform
  traffic: { witness: [witness.yaml] }   # the witness DNS sends visitors to the live cluster
apps:                        # the same apps as A, same domains
  - { name: web, image: ghcr.io/acme/shop:main, port: 8080, domain: shop.example.com, database: shop }
```

B keeps a synchronous copy of A's databases and the same apps, ready to start. If A is lost, `failover` promotes the copies, starts the apps and sends visitors to B. Afterwards A can come back as B's standby. With `pair` in both specs, stardust reads from the clusters which one is the primary, so a failover never requires editing a file. See [`docs/standby.md`](docs/standby.md), [`docs/postgresql.md`](docs/postgresql.md) and [`docs/mysql.md`](docs/mysql.md).

A standby can also be **cold**: with `cold: true` in its `standby` section, B does not exist while A works, so it costs nothing beyond the bucket of A's backups. When A is lost, `activate` creates B, restores the databases from A's newest backups, starts the apps and sends the visitors to B. It takes 15 to 30 minutes or more, and loses what changed after the newest backups if A does not answer: up to about a minute for PostgreSQL, and up to the last dump for MySQL (`backups: hourly` on it makes that an hour). `standby_ready` checks that the backups are there and how old they are. See [`docs/cold-standby.md`](docs/cold-standby.md). Tested on DigitalOcean between two regions, with A powered off (12 min, PostgreSQL with every row) and answering (every row in both databases); not yet between two clouds.

The [witness](docs/witness.md) lives in a third provider because two clusters watching each other cannot tell a dead cluster from a network cut between them, and if both die nobody is left to warn you. The [monitor](docs/monitor.md) can also run on Cloudflare (Workers and D1) instead.

## Telemetry and alerts

With `telemetry` in the witness spec, every cluster sends its metrics to the witness: CPU, memory, disk and network of each node, CPU, memory and restarts of each pod, volume usage, and PostgreSQL, MySQL and Redis. Apps that expose a `metrics` port are scraped too. It is all open source: `vmagent` collects in each cluster, [VictoriaMetrics](https://victoriametrics.com) stores in the witness, and [Grafana](https://grafana.com) shows it. The witness alerts when a node, volume, database or pod has problems.

The witness keeps every pod's logs too, with secrets taken out before they leave the cluster. From the agent, `telemetry_query` runs PromQL, `telemetry_logs` runs LogsQL (past logs, also of a cluster that is down) and `telemetry_open` opens Grafana on your computer. See [`docs/telemetry.md`](docs/telemetry.md). The witness with telemetry runs on DigitalOcean for now.

## Scaling

### Pods

stardust installs metrics-server in every cluster, so the Horizontal Pod Autoscaler works from the first deploy. Apps declared in the spec take an `autoscale` range; for anything else you write your own `HorizontalPodAutoscaler`. The Vertical Pod Autoscaler is not installed yet.

### Nodes

A pool can add and remove nodes on its own, between a minimum and a maximum:

```yaml
pools:
  - name: web
    size: small
    count: 2                      # size on the first deploy
    autoscale: { min: 2, max: 10 }
```

When pods do not fit (for example because HPA raised the replicas), a node is added; when a node has been nearly empty for a while, it is drained and deleted. The maximum is your spending cap: `cost` shows the cost at the minimum and at the maximum.

It works the same on every provider and **without managed cloud services**. Two programs run inside the cluster:

- **Cluster Autoscaler** (the official Kubernetes project) decides when a node is missing or left over.
- **The stardust agent** creates or deletes that machine with the same engine `apply` uses (OpenTofu and Talos), through Cluster Autoscaler's external gRPC provider.

stardust installs them at the end of `apply` or `rollout` if a pool has `autoscale`. For that it keeps a token of its own in the cluster, as a secret in `kube-system`: `STARDUST_AUTOSCALER_TOKEN`, never the deploy token. Whoever can read secrets there can create and delete machines, but not delete firewalls, load balancers or anything else in the account. `requirements` says which permissions to give it.

Things to keep in mind:

- An autoscaled pool always keeps at least one node (`min` ≥ 1).
- You do not change the node count of an autoscaled pool by hand; you change `min` and `max`. The machine size does change with `rollout`, which pauses autoscaling while it works.
- A new machine takes one or two minutes to be ready. For sudden peaks, leave headroom with `min`.

### Without going offline

`rollout` takes a running cluster to a new spec without shutting it down:

- **More nodes:** created, and waited for until ready before they count.
- **Bigger or smaller nodes:** a temporary node of the new size is added, then each node is drained, resized, waited for and brought back, one at a time. At the end the temporary node is removed. The pool's capacity never goes down.
- **Fewer nodes:** each node is drained before it is deleted.

stardust refuses to run, without touching anything, when it cannot keep everything online:

- A workload has a single replica (its only pod restarts when the node drains). It needs at least 2 replicas, or accept the interruption with `--allow-disruption`.
- The control plane has a single node and you want to resize it: the Kubernetes API is down while it restarts, though the apps keep running. Use 3 nodes, or accept the pause with `--allow-control-plane-outage`.
- The cluster moves provider or region, changes the number of control plane nodes, or changes the Talos or Kubernetes version.

While it runs, it stops if OpenTofu would destroy a machine the step does not expect, or if a node does not come back after resizing; the remaining nodes are not touched.

### Changing machine sizes

No provider changes the CPU or RAM of a running machine, so each node restarts when its size changes. That is why `rollout` does one at a time. Going back to a smaller size depends on the provider:

| Provider | What changes | Can it go back to a smaller size? |
|---|---|---|
| Hetzner | Only CPU and RAM; the disk stays as it was | Yes, down to the size the node was created with |
| DigitalOcean | Only CPU and RAM; the disk stays as it was | Yes, down to the size the node was created with (tested) |
| Vultr | CPU, RAM and disk | No: it only goes up. `scale` and `rollout` reject it before starting |
| Google Cloud | CPU and RAM; the disk is separate (50 GB) | Yes, to any size |
| AWS | CPU and RAM; the disk is separate (50 GB) | Yes, to any size |

On Hetzner and DigitalOcean the disk does not grow when the size goes up, because a grown disk cannot shrink and you could not go back. App data goes on provider disks ([volumes](docs/volumes.md)), not on the machine's. To go smaller on Vultr, or below the creation size, create a new pool of the smaller size, move the workloads and retire the old pool.

## Spec

```yaml
name: demo
provider: hetzner                # hetzner | vultr | digitalocean | gcp | aws
region: nbg1
adminCidrs: ["203.0.113.7/32"]   # your public IP: who can manage the cluster
controlPlane:
  size: small                    # small | medium | large
  count: 1                       # 1, 3 or 5
pools:
  - name: web
    size: small
    count: 2
    loadBalancer:                # optional
      ports:
        - { listen: 443, target: 30443 }
```

The examples are in [`examples/`](examples): small clusters on Hetzner and DigitalOcean, and high-availability ones on Vultr, DigitalOcean, Google Cloud and AWS. Providers with their own guide: [DigitalOcean](docs/digitalocean.md), [Vultr](docs/vultr.md), [Google Cloud](docs/google-cloud.md) and [AWS](docs/aws.md) (both used as plain machines).

Optional sections:

| Section | What it does | Guide |
|---|---|---|
| `platform` | Volumes, PostgreSQL, MySQL, Redis and self-hosted Convex inside the cluster, with encrypted backups, installed by the same `apply` | [platform.md](docs/platform.md) |
| `apps` | Your apps, with their domains (one or several), resources, replicas and secrets; the cluster deploys every new image GitHub Actions pushes | [apps.md](docs/apps.md) |
| `standby` / `pair` | A standby cluster in another provider, and failover; with `cold: true`, one that is created only when activated | [standby.md](docs/standby.md), [cold-standby.md](docs/cold-standby.md) |
| `inbound` | More ports open on every node, each only to the addresses you list (used by cross-cluster replicas) | [postgresql.md](docs/postgresql.md#synchronous-replica-in-another-cluster) |
| `credentials` | Which Infisical environment the cluster takes its tokens from | [environments.md](docs/environments.md) |
| `cache` | Boot from a Talos image kept in the account, and optionally a registry that caches container images | [cache.md](docs/cache.md) |

**Staging and production:** each environment is a cluster with its spec in its own folder. `env-new` creates one from another and `env-diff` says how they differ. See [`docs/environments.md`](docs/environments.md).

| Size | Hetzner | Vultr | DigitalOcean | Google Cloud | AWS |
|---|---|---|---|---|---|
| `small` (2 vCPU / 4 GB) | `cx23` | `vc2-2c-4gb` | `s-2vcpu-4gb` | `e2-custom-2-4096` | `c6a.large` |
| `medium` (4 vCPU / 8 GB) | `cx33` | `vc2-4c-8gb` | `s-4vcpu-8gb` | `e2-custom-4-8192` | `c6a.xlarge` |
| `large` (8 vCPU / 16 GB) | `cx43` | `vc2-6c-16gb` (6 vCPU) | `s-8vcpu-16gb` | `e2-custom-8-16384` | `c6a.2xlarge` |

Prices in the catalog ([`src/catalog.ts`](src/catalog.ts)) are list prices from December 2026 and are only for estimates.

## CLI

```bash
bun install

bun run cli -- validate examples/hetzner-small.yaml
bun run cli -- diagram  examples/vultr-ha.yaml          # Mermaid
bun run cli -- map      examples/vultr-ha.yaml          # the whole deployment: every cluster, witness and cache it points to
bun run cli -- cost     examples/vultr-ha.yaml
bun run cli -- requirements examples/vultr-ha.yaml     # tokens it needs, and with which permissions
bun run cli -- credentials stardust.yaml       # opens a local page to paste them; kept encrypted in ~/.stardust
bun run cli -- credentials-set stardust.yaml --env-file tokens.env   # the same from a file
# stardust never reads .env files on its own: tokens come from the environment or from credentials-set.
bun run cli -- scale    examples/hetzner-small.yaml --pool web --count 4          # out
bun run cli -- scale    examples/hetzner-small.yaml --pool web --size medium      # up
bun run cli -- compile  examples/hetzner-small.yaml     # OpenTofu configuration

# First deploy (needs OpenTofu and tokens)
bun run cli -- plan  stardust.yaml
bun run cli -- apply stardust.yaml --plan-id <id>

# Changes to a running cluster, without going offline (also needs kubectl)
bun run cli -- rollout stardust.yaml                          # shows the steps and an id
bun run cli -- rollout stardust.yaml --run --rollout-id <id>

# Read a running cluster by its name, from any folder
bun run cli -- status shop
bun run cli -- logs shop --app web --since 6h          # live, or from the witness when the pods do not have it

# Everything deployed from this computer, what it costs, and what is left over in the providers
bun run cli -- list

# Delete the whole cluster (no way back)
bun run cli -- destroy stardust.yaml --yes
```

`scale` prints the new spec; with `--write` it saves it to the file.

## MCP server

```bash
bun run mcp
```

| Tool | What it does | Changes the cloud? |
|---|---|---|
| `catalog` | Providers, sizes, regions and prices | No |
| `validate` | Errors and risks of a spec | No |
| `diagram` | Mermaid diagram of the cluster | No |
| `infra_map` | Map of the whole deployment from one spec or more, following `pair`, `standby`, the witnesses and the cache: every cluster with its machines, load balancers, apps, databases and Redis; visitors and traffic, database replication, telemetry, monitor reports, the cache image, and what the apps use outside stardust (from plain `env`, or named in `external`). Mermaid and the same graph as JSON; `detail: overview` or `full`; `live: true` adds nodes `Ready`, ready replicas and which cluster of a pair is the main one, only reading ([docs/infra-map.md](docs/infra-map.md)). Not offered by the gateway | No |
| `estimate` | Estimated monthly cost | No |
| `scale` | New spec, cost before and after, diagram with the affected nodes | No |
| `requirements` | Tokens the spec needs, with only their permissions and where to create them | No |
| `credentials` | Local page where the tokens are pasted; kept encrypted on your computer. With `showLink`, returns the link to show instead of asking the client to open the page (for a client that refuses to, like `claude -p`) | No |
| `check` | Takes the spec as text or its file (`specFile`, for the secrets files). Tests, read-only, everything the deploy needs: each token against its provider, that each app image exists, that each app's secrets file exists and opens with `STARDUST_SECRETS_PASSWORD` and each Infisical project and environment of the apps can be read (counts variables, never shows a value; an empty environment is a warning), a `sshKeys` key (DigitalOcean) or the Talos image (Hetzner, Google Cloud), that the provider offers today in the region every machine size of the spec (the witness's too), and that OpenTofu and kubectl are installed | No |
| `cloudflare_setup_plan` / `cloudflare_setup_apply` | With a Cloudflare token that creates tokens, creates the Cloudflare token and the R2 bucket with its key for backups, in two steps ([docs/tokens.md](docs/tokens.md#let-stardust-create-the-cloudflare-ones)) | **Yes** |
| `spaces_setup_plan` / `spaces_setup_apply` | With a DigitalOcean Spaces token, creates the backups bucket in Spaces and a key limited to it, in two steps ([docs/tokens.md](docs/tokens.md#let-stardust-create-the-spaces-key)) | **Yes** |
| `gcp_setup_plan` / `gcp_setup_apply` | With the person's `gcloud` session, prepares the Google Cloud project: creates it if missing, links billing, enables the APIs, uploads the Talos image, creates the autoscaler's custom role and the service accounts with only their roles and their keys, in two steps ([docs/tokens.md](docs/tokens.md#let-stardust-prepare-the-google-project)) | **Yes** |
| `vultr_setup_plan` / `vultr_setup_apply` | With a Vultr key that manages users, creates the deploy, autoscaling and disk users with only their permissions and their keys, keeps their *Access Control* (the node addresses after each `apply`) and adds to their policy what the spec asks for later, in two steps. With a witness spec on Vultr, creates its user and key ([docs/tokens.md](docs/tokens.md#let-stardust-create-the-vultr-users)) | **Yes** |
| `app_secrets` | Names of each app's secret variables (never the values), from the encrypted file or from Infisical, and the ones missing according to a `.env.example` or another environment (`like`) | No |
| `environment_new` | Writes the spec of another environment (production from staging) in its own folder, with its own domains (one or several per app), and says what is left to decide ([docs/environments.md](docs/environments.md)) | No |
| `environment_diff` | How two environments differ: the spec, the names of their secret variables and what they share by mistake | No |
| `apps_workflow` | The GitHub Actions workflow that builds an app's image and pushes it to ghcr.io, and where to save it | No |
| `deploy_workflow` | The GitHub Actions workflow that plans every PR to the spec (plan and cost in a comment) and applies the reviewed plan; keeps the cluster access in Infisical ([docs/ci.md](docs/ci.md)) | Yes: writes to Infisical |
| `app_secrets_edit` | Local page to add, change or delete those variables, or import a `.env`; with `like`, one field per variable another environment has; kept encrypted in the repository. Takes `showLink` like `credentials` | No |
| `plan` | Real OpenTofu plan for the first deploy, with an id, and the numbered list of the steps `apply` runs inside the cluster after the machines. Takes the spec as text or its file (`specFile`); with app secrets, a standby or a pair, the file. With `pair`, says whether the cluster would be the primary or the standby. Before that it tests the same as `check` (credentials, app images, the apps' secrets files and Infisical projects, the Talos image, machine sizes in the region, OpenTofu and kubectl) and does not plan if something would make `apply` fail (`skipCheck` skips it); brings the spec's warnings and ends with the monthly cost | No |
| `apply` | Applies the plan with that id, then runs the in-cluster steps one after the other (platform, standby, apps, traffic). Says how long each step took and, if one fails, which one and which were not done. Refuses, changing nothing, a plan that changes running machines all at once (unless `allowOffline`), deleting the databases of a cluster that lost a failover (unless `replaceDatabases`), and an expired plan (one day; one hour if it creates the Talos image on Vultr) | **Yes** |
| `apps_plan` | On a running cluster, what deploying the apps again would change (images, `env` variables with their value before and after, names of the secret ones, new or deleted apps), with an id | No |
| `apps_apply` | Deploys the apps with that id, one replica at a time, without touching machines | **Yes** |
| `platform_plan` | What of the `platform` section (volumes, databases, Redis, Convex, telemetry) is missing or changed, as the numbered list of steps `platform_apply` runs in order, and the instances of a PostgreSQL that changed in the spec, with an id | No |
| `platform_apply` | Installs what is missing, and gives an existing PostgreSQL the spec's instances, with that id; never deletes a database, a Redis or a Convex (`email` for a published Convex's certificate) | **Yes** |
| `database_backups` | Backups of the PostgreSQL or MySQL databases that can be restored | No |
| `database_backup` | Takes a full backup of a database now | No (does not change data) |
| `database_restore_plan` | What restoring a backup into a **new** database would create, and its cost, with an id | No |
| `database_restore` | Creates that new database with the backup's data; never writes over another one | **Yes** |
| `rollout_plan` | Steps to change a running cluster without going offline, or why it cannot | No |
| `rollout_run` | Runs those steps, node by node | **Yes** |
| `standby_ready` | For a cold standby: how old the newest backup of each of the main cluster's databases is, read from the bucket as an activation would. With `setDns`, also makes the witnesses answer the domains with the main cluster's address | No (with `setDns`, changes the witnesses' DNS) |
| `activate_plan` | For a cold standby: the plan that creates it, the steps of the activation, how old each backup is and the cost, with an id. `plan` refuses a cold standby | No |
| `activate` | Does it with that id: creates the machines, stops the main cluster's apps and saves a last backup if it answers, restores the databases, starts every app, sends the visitors here; cannot be undone | **Yes** |
| `failover_plan` | What turning the standby cluster into the primary would do, with an id. With `pair`, refuses if it is already the primary | No |
| `failover` | Does it with that id: promotes the copies (if the pair has databases), starts the apps, sends the visitors; cannot be undone. With `pair` it changes no spec | **Yes** |
| `monitor_plan` / `monitor_apply` | Watch from outside that the replicas stay in sync (or stop watching), in two steps | **Yes** |
| `cache_plan` / `cache_apply` | Create or change the cache: the Talos image kept in the provider account, which clusters that name it (`cache: <file>`) boot from without uploading one each and, with `registry`, a machine that keeps a copy of the container images the nodes pull. With plan and cost; DigitalOcean only for now | **Yes** |
| `cache_fill` | With a cache that has a registry and a running cluster: makes the registry pull and keep every image that cluster's nodes have, so redeploying it does not depend on the source registries | No |
| `cache_remove_plan` / `cache_remove` | Delete the cache, in two steps; says which deployed clusters use it | **Yes** |
| `witness_plan` / `witness_apply` | Create or change the witness in a third provider (Hetzner, Vultr, DigitalOcean or Google Cloud; with telemetry, all but Hetzner), with plan and cost. `witness_apply` refuses a plan that deletes the metrics volume, unless `deleteMetrics` | **Yes** |
| `witness_test` | The witness sends a test alert | No |
| `telemetry_query` | PromQL query over the metrics a witness with `telemetry` keeps ([docs/telemetry.md](docs/telemetry.md)); warns if the witness volume is almost full. The `telemetry_*` tools take the witness by `specFile`, by name (`witness`) or as a cluster's (`cluster`) | No |
| `telemetry_logs` | LogsQL query over the pod logs a witness with `telemetry` keeps: the newest lines, with time, cluster, pod and message, redacted ([docs/telemetry.md](docs/telemetry.md#logs)) | No |
| `telemetry_open` | Serves the witness's Grafana on this computer and gives the address to open it, without a password | No |
| `witness_remove_plan` / `witness_remove` | Delete the witness, in two steps | **Yes** |
| `restore_state_plan` / `restore_state` | Recover the state from the copy on disk when the cluster does not answer, in two steps | **Yes** |
| `drift` | By name (`cluster`) or `specFile`. What changed in the provider's account outside stardust since the last apply or rollout (a firewall rule, a machine size, a resource deleted by hand), with the attributes that differ. Changes nothing | No |
| `inventory` | Everything deployed from this computer (clusters, witnesses, caches): where its spec and state are, whether it answers, whether its provider still has it, what it costs a month and a total; and what stardust made in the providers that is in no entry, still billing. Only reads, never deletes; `folders` adds what was deployed before the list existed ([docs/inventory.md](docs/inventory.md)). Only on the owner's computer | No |
| `status` | By name (`cluster`) or `specFile`. How the cluster is now: nodes (and whether the watcher marked a machine as off), apps and databases with their ready replicas, and the pods that are not well, with the reason. Ends with what to do when it recognizes the case: parts with an older stardust agent, volumes without a watcher, or a known provider failure | No |
| `app_logs` | The recent logs of an app (or a database, Redis, Convex, or the deployer) live from its pods, merged in time order and labelled by pod, with secrets hidden; says which pods restarted and why; filters `since`, `errors`, `grep`, `previous` ([docs/apps.md](docs/apps.md#logs)). By name (`cluster`) or `specFile`. Changes nothing; `deployer` role through the gateway | No |
| `logs` | The logs of an app, database, Redis, Convex or the deployer by the cluster's name, from wherever they are: live from the pods when the cluster answers and they hold the window, from the witness's VictoriaLogs when the cluster does not answer, no pod runs, a pod is newer than the window, or `since` is over 1 h. Says which source it used and why; `source` forces one ([docs/apps.md](docs/apps.md#logs)). `deployer` role through the gateway | No |
| `power_on_plan` / `power_on` | Which cluster machines are off at the provider, and turn them on with that id | **Yes** (`power_on`) |
| `backups_remove_plan` / `backups_remove` | After `destroy`: what is in the Spaces backups bucket, and delete it with its key, in two steps | **Yes** (`backups_remove`) |
| `destroy_plan` | What destroying the cluster would delete, disks included, and what changes first in the Cloudflare load balancers if it has them in front, with an id valid for 15 minutes | No |
| `destroy` | Deletes the cluster with that id; with disks, you must say whether they stay or go. With `traffic: cloudflare`, first takes it out of the Cloudflare load balancers | **Yes** |
| `access_list` | Who has a gateway token, with their role on each cluster and until when ([docs/remote-access.md](docs/remote-access.md)) | No |
| `access_grant` | Gives a person a gateway token with a role per cluster (`viewer`, `deployer`, `operator`): saves its hash in `stardust-access.yaml` and shows the token once on a local page | No (writes that file) |
| `access_revoke` | Removes a person's token from `stardust-access.yaml`; it stops working when the gateway reads the branch | No (writes that file) |
| `access_second_person` | Turns on (or off) for a cluster that whoever applies a plan through the gateway cannot be who made it | No (writes that file) |

**Gateway for the team.** `stardust gateway <repository checkout> --branch main` serves these same tools over HTTP to whoever has a token, only those their role allows, plus `gateway_info` (who they are, their roles and the repository's specs). It keeps plan ids on disk, limits attempts with invalid tokens and can require that a different person applies the plan (`access_second_person`). Paths are the repository's, it deploys what is on the branch and never writes to it; creating or deleting machines, `failover`, credentials and the witness stay on the owner's computer only. See [docs/remote-access.md](docs/remote-access.md).

The two skills drive these tools. [`stardust-design`](skills/stardust-design/SKILL.md) guides the design (requirements, spec, diagram and cost), without credentials. [`stardust-deploy`](skills/stardust-deploy/SKILL.md) guides the deploy: it asks for tokens with only the permissions the spec needs, on a local page and never in the chat, checks them, plans, shows the cost and applies only with the user's approval (see [docs/user-flow.md](docs/user-flow.md); each token's permissions in [docs/tokens.md](docs/tokens.md)).

## Before the first deploy

There are step-by-step guides for a first test deploy, with scaling without going offline and deletion: [`docs/digitalocean.md`](docs/digitalocean.md) and [`docs/first-deployment.md`](docs/first-deployment.md) (Hetzner, not yet run on a real account).

- **OpenTofu** installed (or `STARDUST_TOFU` with the path to the binary).
- **kubectl** installed for `rollout` and the in-cluster steps (or `STARDUST_KUBECTL`).
- **Credentials:** `HCLOUD_TOKEN`, `VULTR_API_KEY`, `DIGITALOCEAN_TOKEN`, `GOOGLE_CREDENTIALS` and `GOOGLE_PROJECT`, or `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, depending on the provider. `requirements` lists them with their permissions, and `credentials` keeps them encrypted.
- **Passwords** (`STARDUST_SECRETS_PASSWORD`, `STARDUST_BACKUP_PASSWORD`): typed on the `credentials` page, or taken from Infisical with the tokens if the folder is linked with `infisical init`; see [`docs/tokens.md`](docs/tokens.md#credentials-in-infisical).
- **Hetzner:** a Talos image uploaded as a snapshot labeled `os=talos`. Hetzner cannot import images from a URL; it can be uploaded with `hcloud-upload-image`.
- **Google Cloud:** the Talos image uploaded once to the project (`gcp_setup` does it); see [`docs/google-cloud.md`](docs/google-cloud.md).
- **AWS:** nothing but the key: the official Talos image of the region is used; see [`docs/aws.md`](docs/aws.md). Volumes, and with them the databases, are not available on AWS yet.
- **DigitalOcean:** nothing but the token. DigitalOcean asks for an SSH key on custom images even though Talos does not use SSH: without `providers.digitalocean.sshKeys`, the cluster creates one nobody uses and `destroy` deletes it.
- On Vultr and DigitalOcean, stardust registers the Talos image from the Talos Image Factory.

## Where the state lives

OpenTofu needs to remember which machines it created. stardust keeps that state **inside the cluster itself**, as a Kubernetes secret with locking, without any cloud storage service:

- On the first deploy the cluster does not exist yet, so the state starts on disk and moves into the cluster as soon as `apply` finishes.
- After each change a copy stays in `.stardust/<name>/state-backup.json`. If the cluster is lost, `restore-state` recovers the state from that copy.
- `destroy` brings the state back to disk before deleting the cluster.

Each `apply`, `witness_apply` and `cache_apply` also writes a line in `~/.stardust/inventory.json` (name, provider, region, spec, state folder, cost), and `destroy` takes it out: that list is how `inventory` (`stardust list`) and the tools that take a cluster's name find it, whatever folder it was deployed from ([docs/inventory.md](docs/inventory.md)).

The `.stardust/<name>/` folder holds the cluster's secrets (the state copy and the `kubeconfig`) and must not be committed. Keep it somewhere safe: with it the cluster can be managed and recovered.

## Roadmap

- Changing the number of control plane nodes online (1 → 3), and upgrading Talos and Kubernetes.
- Resuming an interrupted `rollout` from the step where it stopped; today it runs again from the start (steps already done change nothing).
- Live progress of `rollout_run` over MCP; a long rollout can exceed the client's timeout, and then the CLI is better.
- Vertical Pod Autoscaler.
- AWS: volumes (EBS), the node guard, the inventory and a first real test.
- Autoscaled pools that go down to zero nodes.
- The provider's private network between the nodes of a cluster. On Hetzner, Vultr and DigitalOcean they talk over public IPs, encrypted with WireGuard (Talos KubeSpan); on Google Cloud and AWS they already use the private network.
- An interactive diagram viewer, besides Mermaid.

Open work and decisions are in [`TODO.md`](TODO.md).

## Agent image

Autoscaling and the in-cluster steps use the image `ghcr.io/argenisleon/stardust-agent`, built with this repository's [`Dockerfile`](Dockerfile). The [`agent-image`](.github/workflows/agent-image.yml) workflow publishes it to GitHub's container registry when a version tag is pushed (`git tag v0.1.0 && git push origin v0.1.0`). The package must be public on GitHub so clusters can pull it.

To use another image, set `STARDUST_AGENT_IMAGE` when running `apply` or `rollout`. `STARDUST_CA_IMAGE` changes the Cluster Autoscaler image, whose version must follow Kubernetes'.

## Development

```bash
bun run test          # tests that need external tools are skipped if they are missing
bun run typecheck
bun run lint
bun run build
```

Tests that use real tools, turned on with environment variables:

| Variable | What it turns on |
|---|---|
| `STARDUST_TOFU` | Path to OpenTofu, if not on the `PATH`: validation of the generated configuration |
| `STARDUST_TEST_KUBECONFIG` | A disposable Kubernetes API (for example envtest's `kube-apiserver`): state inside the cluster |
| `STARDUST_TEST_CA` | Path to the `cluster-autoscaler` binary, with the previous one: end-to-end autoscaling |
