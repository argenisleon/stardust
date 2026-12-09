# Cache

> **[Tested on DigitalOcean](#test) on December 7, 2026:** the same cluster that took 16 min 31 s without a cache came up in **7 min 45 s** with it. The machines went from 8 min 11 s to 2 min 36 s. The [registry](#the-registry) does not speed up the deployment, but with no internet access it served the 23 images it had stored. DigitalOcean only for now.

The cache stores in the provider's account what a deployment has to download, and keeps it there as long as the infrastructure exists. This way, creating a cluster again does not download it again, nor does it depend on the source answering at that moment.

It stores two things:

- **The Talos image** the machines boot from. Without a cache, each cluster uploads its own to the account, and that takes between 2 and 5 minutes on every first `apply`. With a cache it is uploaded once and every cluster that names it boots from it.
- **Container images**, if you ask for a [registry](#the-registry): a machine of its own that keeps a copy of what the nodes pull.

The design skill adds it without asking when clusters will be created more than once in the account (production, a pair or a standby, test and production). `validate` and `plan` warn when a DigitalOcean cluster with `pair` or `standby` has no cache.

## How to use it

The cache has its own file, like the witness, because several clusters point to it:

```yaml
# cache.yaml
cache:
  name: cache
  provider: digitalocean
  regions: [nyc3]            # where the image is stored: the regions of your clusters
  # talosVersions: [v1.14.7] # one image per version; by default, the one stardust installs
```

```bash
bun run cli -- requirements cache.yaml              # the token it needs
bun run cli -- cache cache.yaml                     # plan and cost
bun run cli -- cache cache.yaml --plan-id <id>      # creates it (a few minutes, once)
```

And in each cluster's spec, one line with the path from its folder:

```yaml
name: tienda
cache: cache.yaml
provider: digitalocean
region: nyc3
```

`plan` then says the machines boot from the cache's image, and no longer lists `digitalocean_custom_image.talos` among what it creates. If the cache does not store the cluster's Talos version or its region, `plan` stops and says what to add.

Through the MCP: `cache_plan` and `cache_apply`; `requirements`, `credentials` and `check` accept the cache spec.

## The registry

Every piece that runs in the cluster (PostgreSQL, Traefik, the apps) comes in a container image that the nodes pull from a public registry. A stardust deployment pulls 23 images from four registries: `docker.io`, `ghcr.io`, `registry.k8s.io` and `quay.io`. With `registry` in its spec, the cache has a machine that keeps a copy of those images:

```yaml
cache:
  name: cache
  provider: digitalocean
  regions: [nyc3]
  registry: {}        # or { disk: 40 }: GiB of the images disk; 20 by default
```

- **What it is for:** to be able to redeploy without depending on those four registries answering, or on the anonymous pull limit of `docker.io`. It **does not speed up the deployment** ([measured](#registry-test)).
- **How it works:** the nodes ask it for each image first. The first time, the machine pulls it from the source registry and stores it on its disk; after that it serves it itself. It only has what some node has already requested.
- **If it does not have an image, the node goes to the source.** But **if the machine does not answer, each download takes minutes**: the node waits for the connection to the registry to be given up as lost before going to the source (2 min 31 s for a 2 MB image, [measured](#registry-test-with-failures)). That is why `plan` first checks that the registry answers: for a new cluster it does not give it the registry if it is down, and says so; for a cluster that is already running it leaves it and warns that its downloads are slow until it comes back.
- **Private images are not stored:** it copies without credentials, so a private image (your apps on GHCR) is not in it and the nodes pull it from GHCR with the cluster's token, as always.
- **No one else uses it:** it answers only with its password and its certificate, which stardust generates and puts in the nodes' configuration.
- **What it is:** an `s-1vcpu-1gb` machine in the cache's first region, with a fixed address and a disk of its own. It runs the free Distribution registry, one process for each source registry (ports 5001 to 5004). If the machine is replaced, the address, the certificate, the password and the disk are kept, and the clusters do not change.
- **Cost:** about 8 USD a month: 6 for the machine and 0.10 per GiB of disk.
- **If its disk fills up, it stops serving on purpose.** The machine checks its disk every minute and, above 90 %, stops the mirrors: the nodes go straight to the source, at their normal speed, and `plan` warns that the registry does not answer. Raise `registry.disk` in the spec and apply the cache: the disk grows without losing anything and the registry comes back by itself in less than a minute. Without this guard, a full registry hands out incomplete layers and the nodes keep retrying against it ([measured](#full-disk-and-two-clusters-test)).

### Fill it without redeploying

The registry only stores what some node asked it for. The nodes of a cluster that existed before the registry already have their images and do not request them again, so the registry would stay empty for exactly that cluster. For that:

```bash
bun run cli -- cache cache.yaml --fill stardust.yaml
```

It launches a job inside the cluster that asks the registry for each image its nodes have, layer by layer. The data goes from the source registries to the cache, without passing through your computer. When it finishes it says how many it stored and which it did not: private ones are never stored, and that is expected. Through the MCP: `cache_fill`.

A cluster created with the registry already filled it when it was deployed; it is not needed.

Two things to keep in mind:

- **A cache with a registry is applied from the folder where its clusters are deployed.** A cluster's `plan` reads the address and the password from there; if it does not find them, it stops and says so.
- **Adding or removing `registry` changes the configuration of the nodes** of clusters that are already running: do it with `rollout`, which does not restart nodes (31 and 46 s in the test). When removing it, apply the cache and then run each cluster's `rollout` right away: in the meantime its nodes wait for a registry that no longer exists.

## Rules

- **One cache per account.** The image is named `stardust-talos-<version>`, without the cache's name, so that a cluster finds it knowing only its version. Two caches with the same version in the same account leave two images with the same name, and `plan` fails.
- **A cluster's `destroy` does not touch it.** The image belongs to the cache, not to the cluster.
- **The cache's token is separate.** It is the only one that creates and deletes images; with `cache`, the cluster's tokens only need `image: read` ([tokens.md](tokens.md#digitalocean_token-of-a-cache)).
- **With autoscaling, from agent 0.1.19.** The agent that adds nodes inside the cluster boots the new ones from the cache's image and gives them the same mirrors: `apply` leaves the registry configuration in its secret. Its token needs `image: read`. Tested: 2 new nodes ready in a little over a minute, with a limited autoscaling token.
- **Changing the Talos version:** first add the new version to `talosVersions` and apply the cache; then change it in the clusters. The old version is removed from the cache when no cluster uses it.

## Cost

DigitalOcean charges for storing the image according to its size. Talos's took 0.23 GiB in the test: around 0.02 USD a month per image, with the price of 0.06 USD per GiB that stardust uses for the estimate (not checked against the invoice).

## Delete it

```bash
bun run cli -- cache cache.yaml --remove         # says what happens and which clusters use it
bun run cli -- cache cache.yaml --remove --yes
```

Through the MCP: `cache_remove_plan` and `cache_remove`.

Machines that are already running stay as they are: they do not read the image again. But a cluster that names the cache cannot create machines without it (a `rollout`, a new `apply`). Before deleting it, remove the `cache` line from those specs. The alert names the clusters deployed from that folder that use it; it does not see those deployed from another computer.

## Test

On December 7, 2026, in `nyc3`, with the same spec as the [test of the `apply` steps](platform.md#tested-on-digitalocean-on-december-7-2026): 1 control plane node and 2 worker nodes, a load balancer, MySQL, 2-instance PostgreSQL, Redis and 2 apps.

| | Without cache | With cache |
|---|---|---|
| Full `apply` | 16 min 31 s | 7 min 45 s |
| Machines | 8 min 11 s | 2 min 36 s |
| Steps inside the cluster | 8 min 20 s | 5 min 9 s |
| Talos image | 4 min 39 s (uploading it) | 0 s (already there) |
| Load balancer | 2 min 22 s | 1 min 31 s |

A second run with cache, the same day, gave almost the same: 8 min 6 s (2 min 44 s the machines, 5 min 22 s the steps).

- Creating the cache took 2 min 21 s. Uploading the image varies: in the cluster without a cache, the same day, it was 4 min 39 s.
- **Of the difference, only the machines are the cache's doing.** The steps inside were also 3 minutes faster, with the same code, and the second run with cache repeated that time: the run without cache was the slow one (cert-manager took 1 min 27 s against 29 and 32 s), and we do not know why. What the cache saves for sure is uploading the image.
- The cluster ended up the same as without a cache: 3 `Ready` nodes, the three databases, Traefik and the apps.
- The cluster's `destroy` deleted its 13 resources and 4 disks, and the cache's image stayed in the account. Then `cache --remove --yes` deleted it; nothing was left.

### How long container downloads take

To decide whether a mirror registry is worth it, a second identical run (with cache, `apply` in 8 min 6 s: 2 min 44 s the machines and 5 min 22 s the steps) recorded how long each node took to pull each image.

- **23 distinct images, 1.36 GB in total, from 4 registries**: `ghcr.io` (9), `registry.k8s.io` (7), `quay.io` (4) and `docker.io` (3: MySQL, Traefik and Valkey).
- **Adding up the three nodes, 189 s of download**, but the nodes pull at the same time. On the path of the steps, which run one after another, it is about **100 s of the 5 min 22 s**, at most.
- The slowest: PostgreSQL (221 MB, 12 s per node), MySQL (231 MB, 20 s), the stardust agent (157 MB, 11 s per node), the backup plugin (107 MB, 10 s per node) and the disk driver (35 MB, 7 s per node).
- The rest is not download: of PostgreSQL's 2 min 15 s, about 45 s is pulling images; the rest is starting the database, joining the replica and the first backup.

Conclusion: a mirror registry in the same region would save **about a minute** of an 8-minute deployment, if it served the images two or three times faster. Its reason to exist is not speed, but not depending on four registries you do not control when redeploying, and on the anonymous pull limit of `docker.io`.

### Registry test

The same day and with the same spec, a cache with `registry: {}` and the cluster deployed twice in a row: the first time with the registry empty, the second with it already full.

| | Without registry | Empty registry | Full registry |
|---|---|---|---|
| Full `apply` | 8 min 6 s | 8 min 34 s | 8 min 28 s |
| Downloads, adding the 3 nodes | 189 s | 266 s | 236 s |

- Creating the cache with its registry took 2 min 38 s, and the four mirrors answered when it finished.
- **It does not speed things up.** Pulling through the registry was the same or a little slower, also when full: it is the smallest machine serving three nodes at once, and a good part of each download's time is decompressing on the node, which does not change.
- **The nodes used it:** the registry stored the images from the four registries, also those that Talos pulls at boot (`kubelet`, `etcd`, `kube-apiserver`). Both clusters ended up with all their pods running.
- **Without the password it does not answer** (401). An image that does not exist or is private gives 404, which is what makes the node go to the source.
- **With no internet access it served everything it had stored.** With the machine's firewall closing its outbound traffic, it was asked for the 23 images of the deployment the way the nodes ask for them: the 13 requested by digest (`@sha256:...`) answered in under half a second, and the 10 requested by tag answered after 10 s, which is how long it takes to give up on the source. An image never requested gave 404.
- When the cache was deleted its 10 resources went away; nothing was left.

### Registry test with failures

On December 8, 2026, with the cache created by the MCP and a cluster with autoscaling (agent 0.1.19), deployed with a limited deployment token and a limited autoscaling token.

- **A whole deployment from the cache only.** With the registry full, internet access was closed and the nodes' fallback to the source was removed (`skipFallback`, for the test only). A new cluster came up complete in 9 min 17 s, with all its pods running and no failed download. What did go out to the internet was stardust from the computer: the cert-manager and CloudNativePG manifests, and the check of the apps' images.
- **Autoscaling.** The agent added 2 nodes, ready in 66 and 90 s, booted from the cache's image and with the same mirrors. A later `plan` showed no change: the agent did not remove the registry from the nodes that were already there.
- **Private image.** A private GHCR image (4.2 GB) was pulled in 1 min 34 s with the cluster's secret, and was not stored in the registry. Without credentials, it fails, as it should.
- **The registry machine turned off.** A node that already had it took **2 min 31 s** to pull a 2 MB image. With the cluster running, `plan` warned and changed nothing. A new cluster deployed this way got the alert, ended up without the registry and went ahead at a normal pace.
- **The machine restarted.** When turned on again it came back with everything stored and the four mirrors answering, without touching anything.
- **Adding the registry to a running cluster.** `rollout` in 31 s, without restarting nodes; a new image requested afterwards was already stored in the registry.
- **Filling it.** `cache_fill` through the MCP: 28 of 28 node images in 65 s.
- **Removing the registry.** The cache's plan warned that the disk would be deleted; the cluster's `rollout` took 46 s; a new image was pulled directly from the source in under a second.

What it found, already fixed:

- With the registry down, each download took minutes: now `plan` checks it and warns.
- An `apply` cut off after creating a PostgreSQL and before its first backup left it running without a backup, and repeating `platform` only said it already existed. Now, when repeated, it makes the missing backup and says so ([platform.md](platform.md)).

### Full disk and two clusters test

On December 8, 2026, with a two-region cache (`nyc3`, `sfo3`), two Talos versions (v1.14.7 and v1.14.6) and a registry with a 10 GiB disk.

- **Two clusters at once from the same cache**, one in each region and with a different version: created in parallel in 2 min 23 s and 2 min 45 s (1 control plane node and 1 worker, no platform). Each booted from its version's image in its region.
- **A stardust app with a private image**, deployed by `apply` with the registry token: it ended up running, and its image was not stored in the cache.
- **Replacing the registry machine:** it kept the address, the certificate, the password and the 15 stored repositories; it answered again in under 3 minutes.
- **The full disk.** With about 16 GB of public images requested onto a 10 GiB disk, the third failed with `unexpected commit digest`: the registry, out of space, handed out an incomplete layer, and the node kept retrying against it without going to the source, up to 10 times in 4 minutes. What was already stored kept being served.
- **With the disk guard** (the fix): the machine stopped the mirrors on seeing the disk above 90 %. The stuck image was pulled from the source by itself in 1 min 53 s, and a new image in 0.7 s: a closed port is refused instantly, unlike a machine that is turned off.
- **Growing the disk** from 10 to 20 GiB: `cache` applied it in 27 s and the registry went back to serving by itself, with the 21 repositories it had.
- **Deleting it through the MCP:** `cache_remove_plan` named the two clusters that used it; once those were destroyed, `cache_remove` deleted its 11 resources. Nothing was left.

- **Limited tokens.** With a token of only the permissions that `requirements` lists for the cache: created with its registry in 3 min 33 s, changed in 34 s (disk from 10 to 20 GiB and one more region for the image) and deleted. With a deployment token that only reads images (DigitalOcean refused to let it create one, 403): a cluster with a load balancer deployed from the cache in 2 min 50 s and destroyed.

What it found, already fixed: the full disk broke downloads (now the guard stops the registry), and applying the cache with a full disk waited 10 minutes without saying the cause (now the message names it).

Not tested:

- That the registry goes back to serving by itself when the disk drops below 90 % without growing it: nothing deletes images from the registry, so today it only comes back by growing the disk.
