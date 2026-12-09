# To do

What is left to do in stardust, apart from tests. What has not been tested on a cloud yet is in [docs/pruebas.md](docs/pruebas.md#not-tested-yet); when a test covers it, it is removed from there.

When a task is done, it is removed from here and written down where it belongs (the "Probado" section of the topic's document, `docs/pruebas.md`).

## Translate the docs to English

The README is in English since 2026-12-08 and the rule in `AGENTS.md` says everything is. Still in Spanish: every file in `docs/`. Each one gets translated when it is next changed; translating them all at once is pending, updating the links between them (their anchors are Spanish headings).

## Needs something from a person

| Task | What is needed | What for |
|---|---|---|
| Test `traffic: cloudflare` | Turn on Load Balancing in the Cloudflare account (5 USD a month) and a token with **Load Balancing: Monitors and Pools: Edit** and **Load Balancers: Edit** | So visitors move to B on their own, and A gets them back after the return. And so `destroy` of each one leaves Cloudflare right (only the other one, or no load balancer and no pools), so the renaming of the old pools and the pool health query work with the real API, and so the token needs no more permissions to delete. |
| Delete the DigitalOcean test tokens | Do it in the dashboard | They are no longer used: the old autoscaler, `autoscaler-2`, `autoscaler-3`, `despliegue`, `volumenes`, `despliegue-lb`, `autoscaler-lb`, `testigo-telemetria`, and `stardust-pruebas-v3` if it is no longer needed. |
| A single caller of the Vultr API, with its two retries (rate limit and unauthorized address) on every call | Approve a new agent image and, better, a real test on Vultr: `vultr-setup.ts`, `vultr-iso.ts` and `storage.ts` also run inside the cluster. The same to move `firewalls.ts` and `storage.ts` to `digitalocean-api.ts`, which the DigitalOcean calls made from the computer already use | Today each retry exists in one file only, and the other Vultr calls fail where that one retries |

## Resilience between clouds: from manual to automatic failover

Plan agreed on 2026-12-08, in this order; each step builds on the one before and has its real test on two clouds before it counts as tested.

1. **The role outside the file (`pair`).** Done and [tested on DigitalOcean](docs/standby.md#prueba-de-la-pareja) on 2026-12-08: both specs carry `pair`, the role is read from the clusters and each one opens the port of its databases to the other by itself. Still to do: test it between two clouds and with `traffic` (in [docs/pruebas.md](docs/pruebas.md#not-tested-yet)); and cut the rounds of `plan` and `apply` to create the pair from four to three, by making the `apply` of the second wait until the first opens its firewall.
2. **Approve the failover from the alert.** The ntfy message carries the summarized plan and a link to approve, and the agent inside the standby runs it. Today `failover` can only be run from the owner's computer (`local` in `src/access.ts`). Needs a new agent image.
3. **The primary stops by itself** when it cannot renew its permit with the witness (a permit with an expiry): it stops its apps and leaves the databases read-only. A single authority gives the permit (one witness); the second witness only serves DNS. First, measure what each database does today when the standby does not answer: MySQL goes on alone after 5 s (`src/mysql-sync.ts`); PostgreSQL, not checked.
4. **Automatic failover, optional** and off by default: the same as step 2, but the witness approves. Decide it with the experience of using steps 1 to 3. Four tests: the primary off, isolated only from the standby, isolated only from the witness, and the witness down.
5. **Cheaper standby.** Minimum: the standby with only the replicas and its app groups at the minimum, which grow with the autoscaler (almost only testing and documenting). Also to do: a monthly automatic drill of a cold standby: activate it under another name, check the data, destroy it. (The cold standby itself, `standby: { cold: true }`, is done: see [docs/cold-standby.md](docs/cold-standby.md).)

## Team gateway (phase 2 and after)

Phase 1 is done ([docs/acceso-remoto.md](docs/acceso-remoto.md)): tokens with a role per cluster, filtered tools, a log and the branch as the source of truth. Also: plan ids saved on disk, an attempt limit, apply with two people and `env changes` in `apps_plan`. Still to do:

- **Install it inside the cluster** from `platform` (Deployment, Ingress with TLS, ServiceAccount with limited RBAC, a cloud token worked out by `requirements`), instead of on a separate machine. It would need an image with `kubectl` and a new `vX.Y.Z` tag.
- **OAuth 2.1** (the one in the MCP specification) with GitHub or Google, to sign in without pasting tokens and to use it from claude.ai.
- **`rollout` through the gateway**, reading the spec from the branch instead of the text the agent sends.
- **Test with a real cluster** what was done after phase 1 (it only has tests): plan ids after a restart, attempt limit behind Caddy, two people on `shop-prod` and `env changes` in `apps_plan`. It fits in the next gateway test.

## What the new-user test found (2026-12-08)

See [docs/flujo-usuario.md](docs/flujo-usuario.md#test-with-a-new-user-8-december-2026).

- **Remove the R2 bucket of the backups and its token** (`cloudflare_setup` creates them): `backups_remove` today only deletes the Spaces one.
- **Disk for apps** (WordPress, any app that stores files): today they have none, and what they write is lost on restart. Decide between a disk per app (a single replica, or a shared disk that DigitalOcean and Vultr do not offer), or document the object bucket as the stardust way.
- **The default telemetry** no longer requires DigitalOcean: the metrics witness can go on DigitalOcean, Vultr or Google Cloud, and the skill puts it by default on one that no cluster uses. It still asks for an account on a third cloud: decide whether the skill asks first when the person does not have one, or accepts the cluster's cloud and warns that an outage of that cloud takes down the metrics and the alerts at once.
- **Repeat the test on Vultr** when the account lets it create users again, up to the deployment.

## Open decisions

Today they work with a default value; change if needed.


Decided on 2026-12-07: tokens and passwords live in Infisical Cloud and stardust takes them at start (`docs/tokens.md`, "Credenciales en Infisical"), instead of the system keychain.

## Deployment time

`apply` does what is inside the cluster as steps with dependencies, several at a time since 2026-12-08 (`src/steps.ts`, `src/cluster-steps.ts`; [plataforma.md](docs/plataforma.md#los-pasos-de-apply)): from 8 min 20 s to 3 min 52 s.

Measured on DigitalOcean on 2026-12-07 ([times per step](docs/plataforma.md#probado-en-digitalocean-el-7-de-diciembre-de-2026)): 16 min 31 s, of which 8 min 11 s are the machines and 8 min 20 s what is inside. By what each thing saves:

- **Done on DigitalOcean: the cache** ([cache.md](docs/cache.md)) keeps the Talos image in the account; with it the same `apply` took 7 min 45 s. Still to do on the cache:
  - **Done: the registry** of the container images ([cache.md](docs/cache.md#el-registro)), with autoscaling, filling (`cache --fill`) and the check that it answers before each plan. The full disk is watched by the machine itself, which stops the registry at 90 %.
  - **Nothing deletes old images from the registry:** when the disk fills up it has to be enlarged. See whether it is worth deleting what has gone longest without being requested.
  - **Nodes wait minutes for a registry that is down.** `plan` already warns about it; see whether Talos lets that wait be shortened in the mirrors configuration.
  - **Fill the registry before the first deployment:** `cache --fill` fills it with what the nodes of a running cluster have; for one that does not exist yet, it would need the list of images of a spec, which stardust does not have in one place today.
  - **The stardust agent weighs 157 MB** and is pulled on 2 nodes (11 s each): see whether the image can be smaller.
  - **The manifests** of cert-manager, CloudNativePG and the plugin, kept in the cache instead of read from GitHub on every `apply`.
  - **Other clouds:** on Vultr it is an ISO and on Google Cloud the image is already uploaded once from outside.
- **The load balancer:** measured on 2026-12-08, OpenTofu waits 1 min 40 s for it, and the nodes are up (`bootstrap`) about 35 s after they are created. Not waiting for it would save 1 minute at most, and only with a load balancer, in exchange for splitting the OpenTofu `apply` in two (`-exclude`) with the state half moved to the cluster. For now it does not pay off; the longest path is PostgreSQL (3 min 32 s).
- **Shorter PostgreSQL:** almost all of it is creating the database with its 2 instances. Not waiting for its first full backup was tried on 2026-12-08 and dropped: the backup of a new database took 11 s (the `apply` dropped only 16 s), so it is not worth leaving it without a restorable backup.
- **Undecided:** create several databases at once (untested: several disks requested from the provider at the same time in a freshly created cluster).
- **Vultr:** the machines take 4 min 41 s against 1 min 50 s on DigitalOcean; a Talos image already installed would avoid booting from the ISO and rebooting. On Google Cloud, with 3 control nodes, `apply` no longer waits for the API load balancer (from 5 min 49 s to 3 min 22 s); what is left is creating the load balancer's *backend* service (1 min 24 s to 1 min 54 s), which only starts after the machines.

## Fewer steps in the dashboards

`cloudflare_setup` already creates the Cloudflare token and the R2 key, `spaces_setup` the Spaces bucket and its key, and `vultr_setup` the Vultr users and keys (the witness's too), each from an install credential (`docs/tokens.md`). What the APIs allow next:


DigitalOcean and Hetzner tokens cannot be created by API: they stay in the dashboard.

## Google Cloud, after the first test (2026-12-07)

- **`gcp_setup` for the witness:** today it only takes the spec of a cluster, so the project, the Compute Engine API and the witness's service account on Google Cloud (`provider: gcp`, with the three roles of `requirements`) are made by hand. Let it also take the spec of a witness, like `vultr_setup`.

- **`gcp_setup` in a new project:** creating the project and linking billing was not tested for real: the test `gcloud` account does not have *Billing Account User* on any billing account (the plan detects it and explains it). To test it, whoever manages the billing of `stardust-pruebas` gives it that role, and it is repeated with a new project, which is deleted at the end.

- **Delete what the test left** when it is no longer needed: the project `stardust-pruebas` (with the image `talos-v1-14-7`, the custom role `stardustFirewallRules` and the accounts `stardust-deploy`, `stardust-autoscaler` and `stardust-volumes`, without keys since 8 December). The personal account that billing was linked with has the *Billing Project Manager* role on it.


## For teams

- **Standby between two clouds, what is left:** only `traffic: cloudflare` (see above). With PostgreSQL, MySQL, apps, DNS and the alerts of a witness, `failover` and the return are already tested.
- **Vultr, abrupt shutdowns** (`docs/vultr.md`, "Alta disponibilidad, discos HDD y `rollout`"): (1) an image is left corrupt on the node after an abrupt shutdown or reboot and its containers fall with code 139. The nodes already carry `image_pull_with_sync_fs`, but **it is not shown that it avoids this**: it was not reproduced on `ewr` or `mia`, with `halt`, with the ISO disconnected or with `reboot` during the download, with the option or without it. It still has to be reproduced (what is untested: Talos images just after installing, a cluster of 3 control nodes with disks, and the disk controller starting during the reboot), and the case detected (a stardust container that falls with 139 several times) to pull the image again (`talosctl image remove`) or say how.
- **`vultr_setup` users:** all three tested on real clusters on 2026-12-07: deployment and disks (`docs/standby.md`), and the autoscaler growing and shrinking (`docs/tokens.md`). Still to delete by hand on Vultr: the `csi` key and the user `stardust-pruebas` with its policy `stardust-pruebas-k8s`, if they are no longer used.
- **Isolated environments on DigitalOcean:** a token is valid for the whole account, so the test one can touch production. Decide whether to recommend a DigitalOcean team per environment and how `check` would verify it.

## For apps that run on a PaaS today

What is needed to bring a production app like those on Sevalla or Heroku to stardust:

- **Traffic of a root domain between two clusters.** The witnesses' DNS only serves a delegated subzone, so a root domain can only go with `traffic: cloudflare`, which has not been tested (it needs paid Load Balancing).
- **Fixed outbound IP.** Apps go out to the internet through the IP of their node, which changes with the autoscaler; an outside database (AWS RDS) can only be closed to the clusters with an outbound IP that does not change.

## What `check` does not see (2026-12-08)

- **A variables file (`secrets:`) that does not exist, or an app with `infisical:` whose project cannot be read.** `plan` said nothing would fail and `apply` would have created the machines only to fail at the step that checks the variables. Test that each file exists and decrypts, and that each Infisical project and environment can be read with the credentials the cluster will use, before planning.
