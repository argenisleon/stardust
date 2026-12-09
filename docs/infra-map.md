# The map of a deployment

`diagram` draws the machines of one cluster. A deployment is often more than that: two clusters of a pair in two clouds, a witness in a third one that keeps their metrics and answers their DNS, a cache that keeps the Talos image, and a database outside stardust that the apps reach. `infra_map` (from the CLI, `stardust map`) draws all of it and how it connects, from the specs, as a Mermaid diagram the agent shows as it is, and returns the same graph as JSON for other tools.

It only reads. Without `live`, it reads spec files and nothing else: no cloud, no cluster, no secrets file and no Infisical.

## What it reads

Give it one spec, or several that are not linked to each other. It follows what each spec points to, from the folder of that spec:

- `pair.with`: the other cluster of a pair.
- `standby.of`: the main cluster of a standby.
- `platform.telemetry.witness`, `monitor.witness` and the witnesses of `traffic`: the witness specs.
- `cache`: the cache spec.

A file that is missing or not valid is drawn as a red node, and the map says why under `Warnings`, so the rest is still drawn.

Naming clusters (`cluster: "<name>"`) instead of files, and a map of everything in an inventory, are not there yet: when stardust keeps a registry of its clusters, they turn into spec files before the rest of the map, which stays the same.

## What it draws

- **Each cloud** is a subgraph, and in it **each cluster**: its name, region and role (`main of`, `standby of`, `cold standby of`, or `pair with` when the specs do not say which is the main one), its machines per pool (count, size, autoscaling range) and the load balancer of each pool with its ports.
- **Apps** (with `detail: full`): replicas or their autoscaling range, the image tag, the domains (the first one and how many more), and `stops on the standby` or `stopped while standby` for the apps without a port, which a standby does not run.
- **Platform** (with `detail: full`): each MySQL, PostgreSQL (instances and size) and Redis, the copies a standby keeps of its main cluster's databases (with the engine and size of the main cluster's), and the volumes. An edge goes from each app to the database and Redis it names.
- **Between apps** (with `detail: full`): an edge from an app to another app of the same cluster that its plain `env` points to (see [How calls between apps are found](#how-calls-between-apps-are-found)).
- **Outside stardust**: databases and brokers the plain `env` of the apps points to, and what the call names in `external`.
- **Between clusters**: the visitors, through Cloudflare or the DNS of the witnesses, to the load balancers of both clusters, with the domains; the copy of the databases of a pair or standby (dashed; both ways when which cluster is the main one is not known); metrics and logs to the witness (dashed); the reports of `monitor`; the Talos image (and the app images, with a registry) from the cache (dashed).
- **Witnesses and caches** are nodes of their own, in their cloud: region, and what they keep (metrics, logs, the DNS zone; the Talos versions and the registry).

The colors are the ones of `diagram`: machines and databases in blue, apps in green, load balancers and traffic in amber; what stardust does not run in gray, an app that is stopped dashed, and a spec that could not be read in red.

## Overview and full

`detail: overview` draws the clusters, the witnesses, the caches and the edges between them, and leaves the apps and the platform out: an edge from an app to something outside its cluster starts at the cluster instead. It is the one to show after designing a pair or more than one cluster. `detail: full`, the default, adds what is inside each cluster.

## Live

With `live: true` it also reads the clusters deployed from this folder (`.stardust/<name>/kubeconfig`), with the same reads as `status` and `plan`, never a change:

- how many nodes are `Ready`;
- the ready replicas of each app;
- which cluster of a pair is the main one, read as `plan` reads it: the edge of the copy then goes from the main cluster to the standby, and the apps without a port of the standby are drawn as stopped.

A cluster that is not deployed from here is drawn from its spec and says `not deployed from here`. One that does not answer says `does not answer`, and the map says why under `Warnings` (no address in `adminCidrs`, `kubectl` missing...). Only a cluster that answers says its role: of two clusters not deployed, the role is left unknown. The witnesses and caches are not read live.

Use it before a failover: it shows which cluster is the main one right now and whether the other one is ready to take over.

## Things outside stardust

What the apps use and stardust does not run is drawn only when it can be known without reading secrets:

- from the plain `env` of the spec (see below);
- from the call: `external` is a list of `{ name, note?, apps? }`, such as `{ name: "AWS RDS", note: "MySQL · us-east-1", apps: ["web", "worker"] }`. The apps named get an edge to it in every cluster that has them; without `apps`, every cluster does. From the CLI, `--external "AWS RDS=web,worker"`, once per thing.

A database whose host is kept in a secrets file or in Infisical is not seen: the agent asks the user and passes it in `external`. No spec field is needed for it.

## How calls between apps are found

Only the plain `env` of each app in the spec is read, and only simple cases:

- **Another app of the same cluster**: a value that is a URL or `host:port` whose host is the name of that app, with or without `.stardust-apps`, `.svc` or `.svc.cluster.local` (`http://orders`, `orders:3000`, `http://orders.stardust-apps.svc.cluster.local/api`), or the bare name under a variable that ends in `HOST`, `SERVICE` or `ADDR`. The edge is labelled with the variable.
- **A database or broker outside stardust**: a URL whose scheme says so (`mysql://`, `postgres://`, `redis://`, `mongodb://`, `amqp://`...), or a host name with a dot under a variable such as `DB_HOST`, `DATABASE_URL`, `REDIS_HOST`, `MONGO_URI` or `ANALYTICS_DB_HOST`. Only the host is kept: the user and the password in a URL never reach the map.

A host in a variable that does not look like one of these (an API at `https://api.example.com`) is not drawn: pass it in `external` if it matters.

## An example

A pair on DigitalOcean and Google Cloud, with Cloudflare in front, a witness on Vultr that keeps the metrics and logs of both, a cache of the Talos image on DigitalOcean, and the apps' MySQL in AWS RDS, named in `external` (`detail: overview`):

```mermaid
flowchart TB
  n_visitors(["Visitors"])
  subgraph n_cloud_digitalocean["DigitalOcean"]
    subgraph n_cluster_shop_do["shop-do · nyc1 · pair with shop-gcp"]
      n_cluster_shop_do_machines["control plane: 1× small<br/>web: 2× medium (2–4)"]:::cp
      n_cluster_shop_do_lb_web{{"LB web<br/>:80→30080, 443→30443"}}:::lb
    end
    n_cache_images[["Cache images<br/>nyc1<br/>Talos v1.14.7"]]:::ext
  end
  subgraph n_cloud_gcp["Google Cloud"]
    subgraph n_cluster_shop_gcp["shop-gcp · us-east4 · pair with shop-do"]
      n_cluster_shop_gcp_machines["control plane: 1× small<br/>web: 2× small (2–6)"]:::cp
      n_cluster_shop_gcp_lb_web{{"LB web<br/>:80→30080, 443→30443"}}:::lb
    end
  end
  subgraph n_cloud_vultr["Vultr"]
    n_witness_watch[["Witness watch<br/>ewr<br/>metrics · logs"]]:::ext
  end
  subgraph n_cloud_cloudflare["Cloudflare"]
    n_traffic_shop_do_shop_gcp(["Cloudflare load balancer<br/>example.com +3"]):::lb
  end
  subgraph n_cloud_outside["Outside stardust"]
    n_external_AWS_RDS[("AWS RDS<br/>MySQL · us-east-1")]:::ext
  end
  n_visitors -->|"example.com +3"| n_traffic_shop_do_shop_gcp
  n_traffic_shop_do_shop_gcp --> n_cluster_shop_do_lb_web
  n_traffic_shop_do_shop_gcp --> n_cluster_shop_gcp_lb_web
  n_cluster_shop_do_machines <-.->|"pair · apps only"| n_cluster_shop_gcp_machines
  n_cluster_shop_do_machines -.->|"metrics · logs"| n_witness_watch
  n_cache_images -.->|"Talos image"| n_cluster_shop_do_machines
  n_cluster_shop_gcp_machines -.->|"metrics · logs"| n_witness_watch
  n_cluster_shop_do_machines --> n_external_AWS_RDS
  n_cluster_shop_gcp_machines --> n_external_AWS_RDS
  classDef cp fill:#dbeafe,stroke:#1d4ed8,color:#0f172a
  classDef lb fill:#fef3c7,stroke:#b45309,color:#0f172a
  classDef ext fill:#f1f5f9,stroke:#475569,color:#0f172a
```

## From the CLI

```bash
stardust map shop-do.yaml                                   # Mermaid, apps included
stardust map shop-do.yaml --detail overview
stardust map shop-do.yaml --live                            # with what the clusters deployed from here say
stardust map shop-do.yaml --json                            # the graph
stardust map shop-do.yaml --external "AWS RDS=web,worker"
```

The JSON has `nodes` (an `id`, a `kind` such as `cluster`, `app`, `database`, `witness` or `external`, the `lines` the diagram shows, the `parent` subgraph and `attributes`: the full domains, image, sizes...), `edges` (`from`, `to`, a `kind` such as `traffic`, `uses`, `calls`, `replication`, `telemetry`, `monitor` or `image`, a `label`, and `dashed` or `both`) and `warnings`.

Through the gateway the tool is not offered: it follows paths in the specs to other specs, which may be of clusters the caller has no role on.

## Tested

On December 9, 2026, on real specs: a pair on DigitalOcean and Google Cloud with `traffic: cloudflare`, a witness on Vultr with telemetry and a cache on DigitalOcean, read from one spec of the pair, in overview and full; and `live: true` against a running cluster on DigitalOcean (nyc1): 3/3 nodes `Ready` and every app with its ready replicas, read in a few seconds. Without `STARDUST_KUBECTL` or `kubectl` in the path, the cluster was drawn as `does not answer`, and the warning said why. The other cases (a standby, a cold standby, a pair with databases and witness DNS, the role of a pair read live, a spec that is missing) are covered by automated tests.

Not tested yet: `live` on a pair whose clusters both answer (the role read from both, and the edge of the copy from the main one), and the diagram rendered on GitHub with a large deployment.
