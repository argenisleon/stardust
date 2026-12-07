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
2. **Read the catalog.** Call `catalog` for sizes, regions and prices. Do not quote prices from memory.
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

What the apps need inside the cluster goes in `platform` (DigitalOcean and Vultr, with `storage: true` for the disks; on Vultr only the regions `ewr` and `ams` have NVMe disks, and elsewhere a disk is at least 40 GiB, so give databases and Redis `size: 40` or more there); apps point at it by name:

```yaml
platform:
  storage: true
  mysql: [{ name: shop, size: 20 }]            # GiB; or postgres: [{ name, size, instances }]
  redis: [{ name: queue, memory: 256Mi }]      # size: GiB of disk, 1 by default
apps:
  - { name: web, image: ghcr.io/acme/shop, port: 80, database: shop, redis: queue }
  - { name: worker, image: ghcr.io/acme/shop, command: [php, artisan, queue:work], database: shop, redis: queue }
```

- **A queue does not always need Redis.** Most frameworks can keep jobs in the database (Laravel's `database` queue driver): suggest that for a few jobs a minute, and Redis when there are many, when the app already uses Redis (Horizon, caches, locks), or when the user asks.
- Redis here is Valkey (same protocol, BSD license), one instance, written to its disk every second so a restart keeps the jobs, and it never evicts keys: when `memory` is full it refuses new jobs. Size `memory` for the jobs that can pile up; its disk is small.
- A Redis is not copied to a standby cluster: give the standby its own Redis in its `platform`; jobs waiting when it takes over are lost.
- **Metrics and dashboards** (CPU, memory, disks, restarts, databases) are `telemetry: { witness: <witness spec> }` in `platform`. They are kept on a witness (a DigitalOcean machine outside the clusters, with `telemetry: { disk: 20, retention: 30 }` in its spec), so a cluster that falls does not take its metrics with it, and one witness serves several clusters. With telemetry the witness costs about 12 USD a month plus 0.10 USD per GiB of its volume, instead of 6; each cluster spends about 100m of CPU and 300 MiB of memory on it. Suggest it for production clusters; see docs/telemetria.md.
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
    sshKeys: ["12345678"]        # required when any node is on DigitalOcean
  hetzner:
    imageSelector: os=talos      # label of the Talos snapshot; this is the default
```

Optional top-level fields: `talosVersion` (for example `v1.14.7`), `kubernetesVersion`, and `credentials: { infisical: staging }`, the environment of the linked Infisical project that holds this cluster's tokens (each environment names its own; without it, `prod`).
