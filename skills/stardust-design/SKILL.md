---
name: stardust-design
description: Design, diagram, cost and scale self-managed Kubernetes clusters (Talos Linux on plain virtual machines) on Hetzner, Vultr, DigitalOcean and Google Cloud, one cluster per provider, using the stardust MCP tools. Use when the user wants to design or change cloud infrastructure with stardust, asks for an infrastructure diagram or cost estimate of a stardust spec, or wants to scale a cluster horizontally (more nodes) or vertically (bigger nodes). To deploy the spec, use the stardust-deploy skill.
---

# Designing infrastructure with stardust

Stardust describes a whole cluster in one YAML spec. Every tool takes that spec as text; the spec file in the user's repository is the source of truth. Designing changes nothing in the cloud and needs no credentials; deploying is the stardust-deploy skill.

Stardust uses only cloud primitives: virtual machines, firewalls, load balancers. Kubernetes itself is installed and owned by the user (Talos Linux). Never propose managed Kubernetes or managed databases.

Reply in the user's language.

## Workflow

1. **Understand the need.** Ask only what you cannot infer: what runs on the cluster, expected load, where the users are, whether downtime is acceptable (decides 1 or 3 control plane nodes), monthly budget, and the public IP that will administer the cluster (`adminCidrs`). Ask whether that address changes (mobile data, some home providers alternate two): list every address they use, or the cluster's API will answer only some of the time.
2. **Read the catalog.** Call `catalog` for sizes, regions and prices. Do not quote prices from memory. A provider can stop offering a size in a region; `check` (in the deploy skill) asks the provider before deploying and says which regions offer it, so a region from the catalog is not a promise.
3. **Write the spec** (format below). A cluster lives in one provider and one region. To be on several providers, write one spec per provider (one cluster each) and suggest spreading traffic between them with DNS.
4. **Validate.** Call `validate`. Fix every error; explain every warning to the user in plain words.
5. **Show the design.** Call `diagram` and `estimate`, and show the user the Mermaid diagram as a `mermaid` code block together with the cost table. When there is a real choice (provider, region, 1 or 3 control plane nodes), show two options side by side with their cost and say which you recommend.
6. **Save the spec** to a file in the user's repository (for example `stardust.yaml`) once they agree.
   When the system will have more than one environment (test and production), give each a folder and a name of its own (`test/stardust.yaml` with `name: shop-test`). Design one; the stardust-deploy skill creates the others from it with `environment_new`.
7. **Deploy** with the stardust-deploy skill when the user wants it: it gets the tokens with only the permissions this spec needs, checks them, plans, shows the cost and applies only on their approval.

## Scaling and other changes to a running cluster

Call `scale` with `count` (horizontal) and/or `size` (vertical). Show the diagram with the affected nodes highlighted and the cost before and after. A running cluster changes only through a rollout, which keeps it online: the stardust-deploy skill runs it. Resizing down on Hetzner and DigitalOcean works only down to the size each node was created with; Vultr only resizes up; Google Cloud can resize to any size.

### Automatic node scaling

When load varies, give the pool `autoscale: { min, max }` instead of resizing it by hand: the cluster then adds nodes when pods do not fit and removes nodes that sit nearly empty. It uses only plain machines (no cloud autoscaling groups, no managed Kubernetes) and works the same on every provider.

- `max` is the spending cap; `estimate` shows the cluster cost at the minimum and at the maximum. Show both.
- `min` is at least 1. New machines take a minute or two, so for sudden peaks keep headroom in `min`.
- `scale` refuses a node count for an autoscaled pool; change `min` and `max` in the spec and roll it out. Changing `size` works as for any pool, and the rollout pauses automatic scaling while it runs.
- It keeps a token of its own in the cluster (`STARDUST_AUTOSCALER_TOKEN`, a secret in kube-system), never the deploy token; `requirements` lists its permissions and `check` tries it. It also needs the agent image to be published.
- Pair it with a `HorizontalPodAutoscaler`: that one adds pods, this one adds the nodes for them.

Scaling pods (replicas, CPU and memory requests) is done inside Kubernetes, not with stardust. Every stardust cluster ships with metrics-server, so a `HorizontalPodAutoscaler` works out of the box; suggest one when the user expects variable load. Pods only spread over nodes that exist: if the autoscaler may need more capacity than the pool has, scale the pool too.

## Databases and queues

What the apps need inside the cluster goes in `platform` (DigitalOcean, Vultr and Google Cloud, with `storage: true` for the disks; on Google Cloud a disk is at least 10 GiB, so give databases and Redis `size: 10` or more there; on Vultr only the regions `ewr` and `ams` have NVMe disks, and elsewhere a disk is at least 40 GiB, so give databases and Redis `size: 40` or more there); apps point at it by name:

```yaml
platform:
  storage: true
  mysql: [{ name: shop, size: 20 }]            # GiB; or postgres: [{ name, size, instances }]
  redis: [{ name: queue, memory: 256Mi }]      # size: GiB of disk, 1 by default
apps:
  - { name: web, image: ghcr.io/acme/shop, port: 80, database: shop, redis: queue }
  - { name: worker, image: ghcr.io/acme/shop, command: [php, artisan, queue:work], database: shop, redis: queue }
```

- **Images** are written in full: `ghcr.io/<owner>/<app>` or a public `docker.io/<owner>/<app>` (`docker.io/traefik/whoami:v1.11.0`, not `traefik/whoami`).
- **An app reached from the internet** has `domain:` and a pool with a load balancer from 80 to 30080 and from 443 to 30443; it gets a Let's Encrypt certificate. Without a domain the app is only reachable inside the cluster. **When the user has no domain yet**, deploy first and then, with the load balancer's address that `apply` prints, set `domain: <app>.<address>.sslip.io` and run `apps_plan`/`apps_apply`: it needs no DNS and gets a real certificate (seen on 2026-12-08). The email for Let's Encrypt is optional: do not ask for one unless the user wants the expiry notices.
- **An app on several domains** (its apex, `www`, the domains of its customers): write `domains: [shop.com, www.shop.com, shop.customer-a.com]` instead of `domain:` (never both; `domain: x` is the same as `domains: [x]`). Each is routed to the app and all go in one Let's Encrypt certificate; the first is the main one (the standby or pair traffic checks the cluster with it). A host may appear only once in the whole spec. Tell the user, before the list goes live or changes: (1) every domain must already point to the load balancer's address, because **one domain that does not makes the whole certificate fail** (Let's Encrypt validates each name; the app keeps serving its previous certificate, without the new names); (2) Let's Encrypt's limits: at most 100 names per certificate (the spec refuses more), 50 new certificates per registered domain every 7 days, 5 for the exact same set of names every 7 days, and 5 failed validations per name per hour, so group changes to the list instead of adding domains one by one many times a week, and take out a customer domain that stops pointing to the cluster; (3) with `traffic` on a standby or pair, every domain of every app follows a failover; with the witnesses' DNS all of them must be inside the delegated zone, so customer domains in other zones need `traffic: cloudflare` (one load balancer per domain). Several domains in a real cluster is untested (docs/pruebas.md): say so.
- **An off-the-shelf image that names the database variables its own way** (WordPress wants `WORDPRESS_DB_HOST`, `WORDPRESS_DB_NAME`, `WORDPRESS_DB_USER`, `WORDPRESS_DB_PASSWORD`): `database:` gives the app `DB_HOST`, `DB_PORT`, `DB_DATABASE`, `DB_USERNAME`, `DB_PASSWORD` and `DATABASE_URL`, and `env` can pass them on under the image's names with `$(NAME)`, which Kubernetes fills in: `env: { WORDPRESS_DB_HOST: "$(DB_HOST):$(DB_PORT)", WORDPRESS_DB_NAME: "$(DB_DATABASE)", WORDPRESS_DB_USER: "$(DB_USERNAME)", WORDPRESS_DB_PASSWORD: "$(DB_PASSWORD)" }`. The password never goes in the spec. Read the image's documentation for its names.
- **Apps have no disk of their own.** Files an app writes (WordPress uploads, plugins installed from its panel) are lost when it restarts and are not shared between replicas. Say so when the app needs it, and offer what works today: the files in an object bucket through the app (for WordPress, a media offload plugin to R2 or Spaces), and plugins and themes built into the image.
- **A queue does not always need Redis.** Most frameworks can keep jobs in the database (Laravel's `database` queue driver): suggest that for a few jobs a minute, and Redis when there are many, when the app already uses Redis (Horizon, caches, locks), or when the user asks.
- Redis here is Valkey (same protocol, BSD license), one instance, written to its disk every second so a restart keeps the jobs, and it never evicts keys: when `memory` is full it refuses new jobs. Size `memory` for the jobs that can pile up; its disk is small.
- A Redis is not copied to a standby cluster: give the standby its own Redis in its `platform`; jobs waiting when it takes over are lost.
- **A cache** (`cache: <cache spec file>` at the top of the spec, DigitalOcean only for now): the Talos image is kept once in the account and every cluster that names the cache boots from it, which takes several minutes off each first deployment and makes redeploying after a loss not depend on downloading it again. **Put it in by default, without asking first,** when clusters will be created more than once in the account: a production cluster (it is tested first, and rebuilt after a loss), a pair or a standby, test and production side by side. `validate` warns when a cluster of a pair or a standby on DigitalOcean has none. On another provider, say there is no cache there yet. Write the cache spec next to the cluster's (`cache:` with `name`, `provider: digitalocean` and `regions`, which must include the cluster's region) and say it costs cents a month; the deploy skill creates it before the cluster. Add `registry: {}` to the cache spec when the user must be able to redeploy without depending on outside registries (it keeps a copy of the container images on a small machine, about 8 USD a month; it does not speed a deployment up, so do not offer it for speed).
- **Surviving the loss of a cloud**: two clusters in two providers, one spec each, with the same `platform` databases and apps and `pair: { with: <the other spec>, databases: [<names>], traffic: { witness: [<witness spec>] } }` in both. Neither says which is the main one: the first deployed is, the other keeps copies in sync, and `failover` swaps them without editing a file. PostgreSQL of a pair needs 2 instances. Write no `inbound` for the database ports: each cluster opens them to the other's nodes when it is planned. Say it doubles the machines, and that `pair` is tested between two regions of DigitalOcean, not yet between two clouds (the older `standby` section, which is edited by hand after each failover, is the one tested between DigitalOcean and Vultr).
  - **A cold standby, when a second cluster running all the time costs too much**: one spec for the standby, with `standby: { of: <main spec>, databases: [<names>], cold: true, traffic: { witness: [<witness spec>, <second witness spec>] } }`, the same apps and domains, and `platform: { storage: true }` (without its databases: they come from the main cluster's backups). Nothing of it exists until it is activated, so it costs nothing while it waits beyond the main cluster's backups bucket. Before the user picks it, give them the trade: activating takes 15 to 30 minutes or more (the machines are created and the backups loaded), and when the main cluster is gone what changed after its newest backups is lost, up to about a minute for PostgreSQL and up to the last dump for MySQL. So put `backups: hourly` on each MySQL database of the main cluster's `platform` (`mysql: [{ name: x, size: 5, backups: hourly }]`; daily otherwise, which can lose a day), and say so. The backups bucket must be in another cloud than the main cluster (Cloudflare R2 for a main cluster on DigitalOcean or Vultr). `traffic: cloudflare` is refused for a cold standby: use the witnesses' DNS, or no `traffic` and the user changes the DNS by hand when activating. Tested on DigitalOcean between two regions, with PostgreSQL and MySQL; not yet between two clouds nor with `traffic` in an activation (docs/cold-standby.md): say so.
  - **Every app with a domain needs a `healthcheck`** when the pair or standby has `traffic`: each cluster is asked over HTTPS at that path whether it works, and without one it asks for "/", which in many apps redirects to a login or is slow. Ask which path answers 200 fast (Laravel 11: `/up`); `validate` warns when it is missing.
  - **When the database stays outside both clusters** (AWS RDS, a managed database the user keeps): the same `pair` with no `databases` (`pair: { with: <the other spec>, traffic: ... }`), and no MySQL or PostgreSQL for it in `platform`. Both clusters run the same apps against that database; the standby keeps its web apps running and its queues and schedulers stopped until a failover, and failover has nothing to promote. Say plainly that it protects from losing one of the clusters' clouds, not from losing the database: if it goes down, both do. Put both clusters near the database (for AWS `us-east-1`: DigitalOcean `nyc3`, Google Cloud `us-east4`), and if the database only lets in some addresses, both clusters' node addresses must be allowed. Tested on DigitalOcean between two regions (a full round trip, failover in 14 s); between two clouds and with `traffic` it is not tested yet: say so.
- **Metrics and dashboards** (CPU, memory, disks, restarts, databases, the apps' own metrics) are `telemetry: { witness: <witness spec> }` in `platform`. **Put it in every production cluster by default**, without asking first: visibility of every piece is what lets the user see what failed. If there is no witness spec with telemetry yet, write one next to the cluster's (`witness: { name: <name>-vigia, provider: <a provider none of the clusters uses>, region: <a region of it near the cluster>, telemetry: { disk: 20, retention: 30 } }`), and reuse it for the other clusters (one 2 GB witness took 20 small clusters with half its memory free; its disk is the limit: give `disk` about 1 GiB per cluster per month of `retention`). **By default put it in a provider none of its clusters uses**: if it shares a cloud with the main cluster, losing that cloud loses the cluster, its metrics and its alerts at once; say this when the user asks for the same provider, and let them choose. Telemetry is available on `digitalocean` (tested), `vultr` and `gcp` (Google Cloud; both untested in a real cloud so far: say so), not on `hetzner` (its machines take too little setup data; the spec refuses it). On Vultr, regions without NVMe (all but `ewr` and `ams`) need `disk: 40` or more; on Google Cloud the region is one of the catalog's (`us-central1`, `us-east1`, `europe-west1`, `europe-west3`, `southamerica-east1`). Then say plainly what it costs and how to take it out: the witness with telemetry is, with 20 GiB, about 14 USD a month on DigitalOcean, 15 on Vultr with NVMe and 31 on Google Cloud (`witness_plan` gives the exact figure), shared by every cluster that sends to it (`estimate` prints a note with DigitalOcean's price: show it with the table), and each cluster spends about 100m of CPU and 300 MiB of memory on it. Removing the `telemetry` line turns it off. The witness also alerts (by ntfy or email, as the monitor) when a node, volume, database or pod is in trouble; say so, and that its thresholds are `telemetry.alerts` in the witness spec. For a test cluster, offer it but leave it out unless the user wants it. See docs/telemetria.md.
  - What is measured on its own, once telemetry is on: every node (also those the autoscaler adds), every pod, PostgreSQL, an exporter for each MySQL and Redis (a watcher in the cluster adds and removes them as databases come and go), and any container with a port named `metrics`. `metricsPorts: false` stops the last one, `exporters: false` the exporters.
  - **An app's own metrics** (Prometheus format): give it `metrics: {}` when it serves them on its `port` at `/metrics`, or `metrics: { port: 9100, path: /stats }`; a worker without `port` needs `metrics.port`. Ask whether the app publishes metrics (Laravel with a Prometheus package, Node with prom-client, Go with promhttp...); if it does not know, leave it out. `metrics: { enabled: false }` keeps an app out even with a port named metrics.
- A worker is an app without `port`, with the same image and a `command`.

## Spec format

```yaml
name: demo                       # lowercase, letters digits hyphens
provider: hetzner                # hetzner | vultr | digitalocean | gcp; one provider per cluster
region: nbg1
adminCidrs: ["203.0.113.7/32"]   # who may reach the Talos and Kubernetes APIs; never 0.0.0.0/0
controlPlane:
  size: small                    # small | medium | large
  count: 1                       # 1, 3 or 5; 3 or more adds an API load balancer
pools:
  - name: web
    size: small
    count: 2
    loadBalancer:                # optional public load balancer for this pool
      ports:
        - { listen: 443, target: 30443 }
    autoscale: { min: 2, max: 10 }   # optional: the cluster adds and removes nodes by load; count is then the initial size
providers:
  digitalocean:
    sshKeys: ["12345678"]        # optional: an SSH key of the account; without it the cluster makes its own (Talos has no SSH)
  hetzner:
    imageSelector: os=talos      # label of the Talos snapshot; this is the default
```

Optional top-level fields: `talosVersion` (for example `v1.14.7`), `kubernetesVersion`, and `credentials: { infisical: staging }`, the environment of the linked Infisical project that holds this cluster's tokens (each environment names its own; without it, `prod`).
