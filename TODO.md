# To do

What is left to do in stardust, apart from tests. What has not yet been tested on a cloud is in [docs/tests.md](docs/tests.md#not-tested-yet); when a test covers it, it is taken out of there.

When a task is finished, it is removed from here and written down where it belongs (the "Tested" section of the topic's document, `docs/tests.md`).

## They need something from a person

| Task | What is needed | What for |
|---|---|---|
| Test `traffic: cloudflare` | Turn on Load Balancing in the Cloudflare account (5 USD a month) and a token with **Load Balancing: Monitors and Pools: Edit** and **Load Balancers: Edit** | So visitors move to B on their own, and A gets them back after the return. And so `destroy` of each one leaves Cloudflare in good order (only the other one, or no load balancer and no pools), so the renaming of the old pools and the pool health query work with the real API, and so the token does not need more permissions to delete. |
| Delete the DigitalOcean test tokens | Do it in the panel | They are no longer used: the old autoscaler, `autoscaler-2`, `autoscaler-3`, `despliegue`, `volumenes`, `despliegue-lb`, `autoscaler-lb`, `testigo-telemetria`, and `stardust-pruebas-v3` if it is no longer needed. |
| A single Vultr API caller, with its two retries (rate limit and unauthorized address) on every call | Approve a new agent image and, better, a real test on Vultr: `vultr-setup.ts`, `vultr-iso.ts` and `storage.ts` also run inside the cluster. The same to move `firewalls.ts` and `storage.ts` to `digitalocean-api.ts`, which the DigitalOcean calls made from the computer already use | Today each retry exists in one file only, and the other Vultr calls fail where that one retries |

## Cross-cloud resilience: from manual to automatic failover

Plan agreed on 2026-12-08, in this order; each step builds on the previous one and comes with its real test on two clouds before it is considered tested.

1. **The role outside the file (`pair`).** Done and [tested on DigitalOcean](docs/standby.md#test-of-the-pair) on 2026-12-08: both specs carry `pair`, the role is read from the clusters and each one opens the port of its databases to the other only. Missing: testing it between two clouds and with `traffic` (in [docs/tests.md](docs/tests.md#not-tested-yet)); and going from four to three rounds of `plan` and `apply` to create the pair, by making the second one's `apply` wait for the first to open its firewall.
2. **Approve the failover from the alert.** The ntfy message carries the summarized plan and a link to approve, and the agent inside the standby runs it. Today `failover` can only be run from the owner's computer (`local` in `src/access.ts`). Needs a new agent image.
3. **The primary stops on its own** when it cannot renew its lease with the witness (a lease with an expiry): it stops its apps and leaves the databases read-only. A single authority gives the lease (one witness); the second witness only serves DNS. First we need to measure what each database does today when the standby does not respond: MySQL carries on by itself after 5 s (`src/mysql-sync.ts`); PostgreSQL, not checked.
4. **Automatic failover, optional** and off by default: the same as step 2, but the witness approves. Decide it with the experience of using steps 1 to 3. Four tests: the primary turned off, isolated from the standby only, isolated from the witness only, and the witness down.
5. **Cheaper standby.** Minimum: the standby with only the replicas and its app groups at the minimum, which grow with the autoscaler (almost only testing and documenting). Also: an automatic monthly drill of a cold standby (activate it under another name, check the data, destroy it). The cold standby itself is done ([docs/cold-standby.md](docs/cold-standby.md)).

## Team gateway (phase 2 and later)

Phase 1 is done ([docs/remote-access.md](docs/remote-access.md)): tokens with a role per cluster, filtered tools, a log and the branch as the source of truth. Also: plan ids saved to disk, an attempt limit, apply with two people and `env changes` in `apps_plan`. Missing:

- **Install it inside the cluster** from `platform` (Deployment, Ingress with TLS, ServiceAccount with limited RBAC, a cloud token computed by `requirements`), instead of on a separate machine. It would need an image with `kubectl` and a new `vX.Y.Z` tag.
- **OAuth 2.1** (the one in the MCP specification) with GitHub or Google, to sign in without pasting tokens and to use it from claude.ai.
- **`rollout` through the gateway**, reading the spec from the branch instead of the text the agent sends.
- **A limited cluster access for the gateway.** Today its machine holds the cluster's administrator `kubeconfig` and `backend.json` (the OpenTofu state, with the cluster's secrets), so taking that machine is taking everything inside the clusters it serves. Proposal: a command of the owner that creates in the cluster a ServiceAccount for the gateway with Roles limited to the namespace of the apps (and reading the database secrets `apps_apply` uses), saves its kubeconfig in Infisical as `STARDUST_GATEWAY_ACCESS_<NAME>`, and the gateway uses it for `viewer` and `deployer`; the administrator access only on gateways that offer `operator`. First measure which kinds each gateway tool touches, and whether `apps_*` needs `backend.json` at all. Needs a real cluster test.
- **Test with a real cluster** what was done after phase 1 (it only has tests): plan ids after a restart, attempt limit behind Caddy, two people on `shop-prod`, `env changes` in `apps_plan`, the 503 when the branch cannot be read (remove the deploy key) and the deploy token dropped when Infisical gives it. It fits in the next gateway test.

## What the new-user test found (2026-12-08)

See [docs/user-flow.md](docs/user-flow.md#test-with-a-new-user-december-8-2026).

- **Remove the backups' R2 bucket and its token** (`cloudflare_setup` creates them): `backups_remove` today only deletes the Spaces one.
- **Disk for apps** (WordPress, any app that stores files): today they have none, and what they write is lost on restart. Decide between a disk per app (a single replica, or a shared disk that DigitalOcean and Vultr do not offer), or documenting the object bucket as the stardust way.
- **The default telemetry** no longer requires DigitalOcean: the metrics witness can go on DigitalOcean, Vultr or Google Cloud, and the skill puts it by default on one that no cluster uses. It still asks for an account on a third cloud: decide whether the skill asks first when the person does not have one, or accepts the cluster's cloud while warning that an outage of that cloud takes down the metrics and the alerts at the same time.
- **Repeat the test on Vultr** when the account lets us create users again, up to the deployment.

## Open decisions

Today they work with a default value; change it if needed.


Decided on 2026-12-07: tokens and passwords live in Infisical Cloud and stardust takes them at startup (`docs/tokens.md`, "Credenciales en Infisical"), instead of the system keychain.

## Deployment time

`apply` does what is inside the cluster as steps with dependencies, several at once since 2026-12-08 (`src/steps.ts`, `src/cluster-steps.ts`; [platform.md](docs/platform.md#the-steps-of-apply)): from 8 min 20 s to 3 min 52 s.

Measured on DigitalOcean on 2026-12-07 ([times per step](docs/platform.md#tested-on-digitalocean-on-december-7-2026)): 16 min 31 s, of which 8 min 11 s are the machines and 8 min 20 s what is inside. By what each thing saves:

- **Done on DigitalOcean: the cache** ([cache.md](docs/cache.md)) keeps the Talos image in the account; with it the same `apply` took 7 min 45 s. Missing from the cache:
  - **Done: the registry** of container images ([cache.md](docs/cache.md#the-registry)), with autoscaling, filling (`cache --fill`) and the check that it responds before each plan. The machine itself watches for a full disk, and stops the registry at 90 %.
  - **Nothing deletes old images from the registry:** when the disk fills up it has to be enlarged. See whether it is worth deleting what has gone longest without being requested.
  - **The nodes wait minutes for a registry that is down.** `plan` already warns about it; see whether Talos lets us shorten that wait in the mirrors configuration.
  - **Fill the registry before the first deployment:** `cache --fill` fills it with what the nodes of an already running cluster have; for one that does not exist yet we would need the list of images of a spec, which stardust today does not have in a single place.
  - **The stardust agent weighs 157 MB** and is pulled on 2 nodes (11 s each): see whether the image can be smaller.
  - **The manifests** of cert-manager, CloudNativePG and the plugin, kept in the cache instead of being read from GitHub on every `apply`.
  - **Other clouds:** on Vultr it is an ISO and on Google Cloud the image is already uploaded once from outside.
- **The load balancer:** measured on 2026-12-08, OpenTofu waits for it 1 min 40 s, and the nodes are up (`bootstrap`) about 35 s after being created. Not waiting for it would save at most 1 minute, and only with a load balancer, in exchange for splitting OpenTofu's `apply` in two (`-exclude`) with the state half moved to the cluster. For now it is not worth it; the longest path is PostgreSQL (3 min 32 s).
- **Shorter PostgreSQL:** almost all of it is creating the database with its 2 instances. Not waiting for its first full backup was tested on 2026-12-08 and dropped: the backup of a new database took 11 s (the `apply` dropped only 16 s), it is not worth leaving it without a restorable backup.
- **Undecided:** create several databases at once (untested: several disks requested from the provider at the same time on a freshly created cluster).
- **Vultr:** the machines take 4 min 41 s against 1 min 50 s on DigitalOcean; an already installed Talos image would avoid booting from the ISO and rebooting. On Google Cloud, with 3 control nodes, `apply` no longer waits for the API load balancer (from 5 min 49 s to 3 min 22 s); what remains is the creation of the load balancer's *backend* service (1 min 24 s to 1 min 54 s), which only starts after the machines.

## Fewer steps in the panels

`cloudflare_setup` already creates the Cloudflare token and the R2 key, `spaces_setup` the Spaces bucket and its key, and `vultr_setup` the Vultr users and keys (also the witness's), each from an install credential (`docs/tokens.md`). What the APIs allow next:


DigitalOcean and Hetzner tokens cannot be created by API: they stay in the panel.

## Google Cloud, after the first test (2026-12-07)

- **`gcp_setup` for the witness:** today it only takes a cluster's spec, so the project, the Compute Engine API and the witness's service account on Google Cloud (`provider: gcp`, with the three roles from `requirements`) are made by hand. Make it take a witness spec too, like `vultr_setup`.

- **`gcp_setup` in a new project:** creating the project and linking billing was not tested for real: the test `gcloud` account does not have *Billing Account User* on any billing account (the plan detects it and explains it). To test it, whoever administers the billing of `stardust-pruebas` gives it that role, and it is repeated with a new project, which is deleted at the end.

- **Delete what was used in the test** when it is no longer needed: the project `stardust-pruebas` (with the image `talos-v1-14-7`, the custom role `stardustFirewallRules` and the accounts `stardust-deploy`, `stardust-autoscaler` and `stardust-volumes`, without keys since 8 December). The personal account that billing was linked with has the *Billing Project Manager* role on it.


## For teams

- **Standby across two clouds, what is missing:** only `traffic: cloudflare` (see above). With PostgreSQL, MySQL, apps, DNS and a witness's alerts, `failover` and the return are already tested.
- **Vultr, abrupt shutdowns** (`docs/vultr.md`, "Alta disponibilidad, discos HDD y `rollout`"): (1) an image is left corrupt on the node after an abrupt shutdown or reboot and its containers crash with code 139. The nodes already carry `image_pull_with_sync_fs`, but **it is not shown to prevent it**: it was not reproduced on `ewr` or on `mia`, with `halt`, with the ISO disconnected or with `reboot` during the download, either with the option or without it. Missing: reproducing it (untested: the Talos images right after installing, a cluster of 3 control nodes with disks, and the disk controller starting during the reboot), and detecting the case (a stardust container that crashes with 139 several times) to download the image again (`talosctl image remove`) or say how.
- **`vultr_setup` users:** all three tested on real clusters on 2026-12-07: deployment and disks (`docs/standby.md`), and the autoscaler growing and shrinking (`docs/tokens.md`). Still to delete by hand on Vultr: the `csi` key and the user `stardust-pruebas` with its policy `stardust-pruebas-k8s`, if they are no longer used.
- **Isolated environments on DigitalOcean:** a token is valid for the whole account, so the test one can touch production. Decide whether to recommend a DigitalOcean team per environment and how `check` would verify it.

## For apps that run on a PaaS today

What is needed to bring a production app like those on Sevalla or Heroku to stardust:

- **The traffic of a root domain between two clusters.** The witnesses' DNS only serves a delegated subzone, so a root domain can only go with `traffic: cloudflare`, which has not been tested (it needs paid Load Balancing).
- **Fixed outbound IP.** Apps reach the internet through their node's IP, which changes with the autoscaler; an outside database (AWS RDS) can only be closed to the clusters with an outbound IP that does not change.

## The alerts are still in Spanish (2026-12-08)

- **The texts the monitor and the witness send are in Spanish** (`src/monitor/decide.ts`, `src/monitor/check.ts`, `src/witness/alerts.ts`, `src/witness/server.ts`): "no responde", "sin sincronía", "resuelto" and the titles of the telemetry rules. `docs/monitor.md` quotes them in Spanish, as they arrive; `docs/telemetry.md` gives the rule titles in English. Translating them changes code that runs in the clusters and the witness, so it needs a new agent image and a witness `apply`; then update the quotes in `docs/monitor.md`, `docs/telemetry.md` and `docs/standby.md` and their Spanish translations.

## Self-hosted Convex (2026-12-11)

First version in place (`src/convex.ts`, `platform.convex` in the spec, the app's `convex:` field, docs/convex.md); it has **not** been run on a real cloud. Apart from the tests in [docs/tests.md](docs/tests.md#not-tested-yet):

- **Confirm the PostgreSQL wiring on a real cluster.** Convex connects to CloudNativePG with a URL built from the `<pg>-app` secret (no database name), and stardust creates the database Convex owns via `psql -U postgres` in the primary. Check the TLS handshake (whether `DO_NOT_REQUIRE_SSL=1` is needed), that the `app` user owns and can write the database, and that Convex needs no extension that requires superuser.
- **Confirm the admin key.** stardust runs `./generate_admin_key.sh` in the backend pod and stores the result. Confirm the script path and working directory in the image, and that the key is stable across restarts (it should be, derived from `INSTANCE_NAME`+`INSTANCE_SECRET`); otherwise store it another way.
- **S3 file storage.** The backend keeps uploaded files on its local disk, which is not replicated to a standby. Wire the `AWS_*`/`S3_*` variables (R2 or Spaces) through the spec so files survive losing a cluster, and so a standby serves them after a failover.
- **Pin the images to a version, not `:latest@sha256:`.** `CONVEX.backendImage`/`dashboardImage` in `src/convex.ts` pin a digest under the `:latest` tag; move to a specific Convex release tag when one is chosen, and decide how to update it.
- **Standby/failover and telemetry.** Confirm Convex comes back against the replicated database after a `failover`; decide whether the backend exposes metrics worth scraping (it has a `/metrics` endpoint behind `DISABLE_METRICS_ENDPOINT`).

## AWS as a provider (2026-12-11)

Delivery 1 is in place (`provider: aws`: EC2 machines with the official Talos image, a VPC of the cluster's own, Elastic IPs, Network Load Balancers, `check`, `power_on`, the machine sizes, the autoscaler's key; docs/aws.md). It has **not** been run on a real account: it needs an AWS account where a test cluster can be created and destroyed, with its keys entered through `credentials`.

- **A first real test**, following "What a first real test must confirm" in docs/aws.md; then measure the IAM actions of the deploy and autoscaler keys and correct `AWS_ACTIONS` in `src/requirements.ts`, docs/tokens.md and the policy in docs/aws.md.
- **A new agent image, for autoscaling and the node guard on AWS.** The agent parses and compiles the spec in the cluster, and the published image (0.1.24) does not know `provider: aws`, so `lint` refuses `autoscale` on AWS (`AGENT_KNOWS_AWS` in `src/catalog.ts`) and the EBS flavor has no guard. Needs the owner: push a `vX.Y.Z` tag from this code, wait for the `agent-image` workflow, check it pulls without credentials, bump the image in `src/apps.ts` and `src/autoscaler.ts`, then set `AGENT_KNOWS_AWS = true`, `guard: "aws"` in the AWS flavor of `src/storage.ts` and `"aws"` in `GUARDED` of `src/status-advice.ts`, and put `autoscale` back in `examples/aws-ha.yaml`.
- **Volumes on a real account.** The EBS driver (v1.69.0) is written and unit-tested only: confirm the node plugin reaches IMDS from Talos, the disks appear on Nitro machines, and `destroy` finds them by tag. Then Convex's files in S3, which is what started this.
- **Witness on AWS**, if wanted: `WITNESS_PROVIDERS` in `src/witness/spec.ts`.

## Logs on the witness (2026-12-09)

- **Telemetry on a Hetzner witness.** With the big boot files gzipped, the witness with telemetry and logs takes about 28 KiB of user data, under Hetzner's 32 KiB; what is missing is the volume (`hcloud_volume`) in `src/witness/machines.ts` and finding it in `findVolume` (`src/witness/telemetry.ts`), plus its token permissions and a real test.
- **How much of the volume the logs take**, measured over days with real apps, to replace the estimate of about 100 MiB a day per small cluster in the plan note, the design skill and docs/telemetry.md.
