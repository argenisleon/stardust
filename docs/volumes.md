# Volumes

> **Phases 1 and 2** are [tested on DigitalOcean](#what-is-tested) (December 3, 2026). The rest is a proposal. Anything marked *(to be checked)* is an assumption.

```bash
bun run cli -- storage stardust.yaml --yes                    # needs STARDUST_CSI_TOKEN
bun run cli -- destroy stardust.yaml --yes --keep-volumes     # or --delete-volumes
```

## What is wanted

An app or a database that keeps data that survives a restart, a deploy and the loss of its node.

## Proposal

Use the **provider's disks** with its official driver (CSI): DigitalOcean and, since December 7, 2026, Vultr.

| Option | If the node is lost | Why or why not |
|---|---|---|
| **Provider disk** | The disk attaches to another node | Chosen. One driver per provider |
| Local node disk | The data is lost | Simple, but it does not meet what is wanted |
| Longhorn | There are replicas on other nodes | Needs extensions in the Talos image and [recommends a dedicated disk per node](https://docs.siderolabs.com/kubernetes-guides/csi/longhorn) |

Limits of the disks: each one is used **from a single node at a time** and in a single region. An app with a disk cannot have 2 replicas on it, so it is cut off while it moves to another node. Databases that cannot accept cuts need their own replicas (CloudNativePG).

Clusters with nodes at several providers are out of scope: a DigitalOcean disk does not attach to a Hetzner node.

## Vultr

[`vultr-csi`](https://github.com/vultr/vultr-csi) v0.19.1, with the image pinned by digest and the same helper containers as on DigitalOcean. What changes:

- **Disk type depends on the region** (measured against the API on December 7, 2026). NVMe exists only in some regions (`ewr` and `ams` of those in the catalog): from 1 GB, at 0.10 USD per GB per month. In the others (`mia`, `mex`, `sao`, `scl`, `fra`) there is only HDD, **40 GB minimum**; `validate` rejects a database or a Redis smaller than that there. The HDD price (0.025 USD per GB) is the list price, not measured.
- **Vultr has no labels on disks.** The driver names each disk after its volume, so stardust makes it use the prefix `stardust-<cluster>-pvc`, and `destroy` finds the cluster's disks by that name.
- **The key** (`STARDUST_CSI_TOKEN`) is that of another Vultr user, with `block storage`, `instances` and `VFS: list, read` (the driver lists the file systems before creating a disk). The driver calls Vultr from the nodes, so *Access Control* must allow their addresses. When installing the disks, `apply` lists them; you must add them by hand, and again when nodes are added or replaced. Until then the claims stay `Pending`.
- **The driver asks Vultr's metadata service** which region it runs in, so it uses the node's network.
- **The [watcher for powered-off nodes](#watcher-for-powered-off-nodes)** asks Vultr since agent 0.1.12, with the disks key (which can already read instances), and runs only on the control plane, which is where Vultr accepts that key from.

**Tested on December 7, 2026** in `ewr` ([vultr.md](vultr.md#tested)): a disk was created, attached and written to in 15 s; it moved to another node with its data; it was grown live from 1 to 2 GiB in 68 s; a platform Redis moved nodes with its disk in 19 s; and `destroy` found the 3 disks by name and deleted them. What is missing is the work of phases 2 and 4 (`rollout`, a powered-off node, databases with backups) and the HDD regions.

## Google Cloud

[`gcp-compute-persistent-disk-csi-driver`](https://github.com/kubernetes-sigs/gcp-compute-persistent-disk-csi-driver) v1.29.1 (the last one that publishes an image on `registry.k8s.io`), pinned by digest and with the same helper containers. What changes:

- ***pd-balanced* disks, 10 GiB minimum**, at 0.10 USD per GiB per month in us-central1; `validate` rejects a database or a Redis smaller than that.
- **The key** (`STARDUST_CSI_TOKEN`) is the JSON key of another service account, with `roles/compute.storageAdmin` and `roles/compute.instanceAdmin.v1` (without the second it cannot attach a disk to a machine). The driver reads it as a file, not as a variable. It reaches all the disks in the project: one project per cluster isolates it.
- **Label on each disk:** the driver puts `stardust-volumes=<cluster>` on the disks it creates, and `destroy` looks for them by it in all zones.
- **The driver and the plugin on each node ask the metadata server** for the project, the zone and the machine, so they use the node's network.
- **The driver runs on the control plane.** On a worker node that goes down, Kubernetes does not recreate it, and without it no disk moves: MySQL was stopped for 30 minutes in a test until the watcher marked the node. Since December 8, 2026 also on DigitalOcean ([sixth test](#sixth-test-the-disk-driver-on-the-control-plane-2026-12-08)).
- **The [watcher for powered-off nodes](#watcher-for-powered-off-nodes)** asks Google since agent 0.1.17, with the disks key (so it also needs `compute.instances.list`, which is in `instanceAdmin.v1`). Tested: it marked a powered-off node after 49 s and removed the mark when it was powered on.

**Tested on December 7, 2026** in us-central1 ([google-cloud.md](google-cloud.md#apps-resizing-volumes-and-postgresql)): a disk was created and attached in 17 s; it moved to another node with its data in 55 s; it was grown while mounted from 10 to 12 GiB in 66 s; a 2-instance PostgreSQL ran on them and survived losing its primary; `destroy` found the 3 disks by their label and deleted them.

## AWS

[`aws-ebs-csi-driver`](https://github.com/kubernetes-sigs/aws-ebs-csi-driver) v1.69.0, pinned by digest, with the same helper containers as the other providers. **Not tested on a real account yet** ([aws.md](aws.md#tested)). What changes:

- ***gp3* disks, from 1 GiB**, at 0.08 USD per GiB per month in us-east-1, with the 3,000 IOPS and 125 MB/s that gp3 includes.
- **The key** (`STARDUST_CSI_TOKEN`) is the access key of another IAM user, given as `<access key id>:<secret access key>`; stardust gives it to the driver as the two variables AWS tools read. Its actions are in [tokens.md](tokens.md#aws), from the driver's example policy without snapshots. It reaches every disk of the account.
- **Tag on each disk:** the driver puts `stardust-volumes=<cluster>` on the disks it creates (`--extra-tags`), and `destroy` looks for them by it in the cluster's region.
- **The plugin on each node asks the machine's metadata (IMDS)** for its instance and zone, so it uses the node's network. The controller gets the region from the spec instead.
- **The driver runs on the control plane**, as on the other providers.
- **No [watcher for powered-off nodes](#watcher-for-powered-off-nodes) yet.** Its code asks AWS (signed calls, with the disks key), but it runs from the agent image, and the published one does not know AWS. Until a new image is published, a database on a machine that goes off waits about 6 minutes for its disk.

## DigitalOcean

[`csi-digitalocean`](https://github.com/digitalocean/csi-digitalocean) v4.22.0. Its table asks for v4.19 or higher for Kubernetes 1.37.

Its manifests need adapting, so stardust would include them with the images pinned by digest:

- Its DaemonSet is privileged: it goes in a namespace of its own that allows it, `stardust-storage`.
- No snapshots in the first version.
- It deletes a rule in the node's `/etc/udev/rules.d` that only DigitalOcean images ship. On Talos that folder cannot be modified, so that part is removed. The driver works without it.
- Its default storage class **deletes the disk** when the claim is deleted. The one that keeps it would be used as the default.

### Cost

[0.10 USD per GiB per month](https://docs.digitalocean.com/products/volumes/details/pricing/), **attached or not**; snapshots, 0.06. `cost` cannot predict it, because the apps create the disks.

## What needs solving

### 1. The token inside the cluster

The driver needs a DigitalOcean token in a secret. Anyone who can read secrets in `kube-system` could use it.

- A token **separate** from stardust's, in `STARDUST_CSI_TOKEN`, limited to volumes. `block_storage` (create, read, delete), `block_storage_action` (create, read), `block_storage_snapshot` (create, read, delete), `tag` (create, read) and read access to `droplet`, `actions` and `account` were enough. These are the permissions that were asked for when it was created; whether any is unneeded was not checked.
- Only the driver receives it: on the nodes, the program works without a token.
- It is not saved in the spec or in the state.
- Even so, that token reaches the volumes of the **whole account**. To really isolate it you need a separate DigitalOcean team.

### 2. `destroy`

The disks are not in OpenTofu. If `destroy` does not look at them, they keep billing; if it deletes them without asking, data is lost.

1. Before deleting, it lists the cluster's disks, recognized by a tag. The driver only sets it if asked (`do-tag`); it would be different from the cluster's, because DigitalOcean may remove a tag that was just recreated.
2. If there are any, it **stops** and shows name, size and cost.
3. `--keep-volumes` keeps them; `--delete-volumes` deletes them. There is no default.
4. If it cannot query the disks (for example, 403), it also stops.
5. When no disk is left, it also deletes the tag (`stardust-<name>-volumes`) with the deploy token, because the volumes token cannot delete tags. If that fails, `destroy` goes on: an empty tag costs nothing. With the disks kept, the tag stays so they can be found. Tested on 2026-12-06: `destroy --delete-volumes` of `rj-a` and `rj-b` deleted 2 disks each and their tags `stardust-rj-a-volumes` and `stardust-rj-b-volumes`; before, there were 19 empty tags left from earlier tests.

With the disks kept, the cluster can be recreated, but **reattaching them is manual** in the first version.

### 3. `rollout` and autoscaling

- When draining a node, the pod waits for the disk to detach and attach on another. Measured: 13 to 20 s without the app.
- Before **deleting** a machine, `rollout` and the agent wait for it to have no disks attached ([tested](#second-test-rollout-autoscaling-and-a-down-node)). `rollout` stops if they are not released within 5 minutes, without touching the machine. The agent goes on after 5 minutes, because a dead node never releases them; image 0.1.0 does not wait and 0.1.1 does.
- `rollout` already refuses to drain nodes with 1-replica apps without explicit permission. Every app with a disk falls in that case.
- If a node is powered off before its pods release the disk, Kubernetes waits 6 minutes before forcing it. Since agent 0.1.8, the [node watcher](#watcher-for-powered-off-nodes) releases it as soon as DigitalOcean says the machine is off: about 80 s in total ([tested](#fifth-test-watcher-for-powered-off-nodes-2026-12-07)).
- The published agent image would have to be updated first.

### 4. Canine (removed)

Canine was removed on December 4, 2026, in favor of the [apps in `stardust.yaml`](apps.md). With it went the admission rules that adapted its volumes to the disks; `storage --yes` no longer installs them. The tests with Canine below stay as a record.

The apps in `stardust.yaml` have no disks: the data goes in [PostgreSQL](postgresql.md).

### 5. Data backups

A disk is not a backup. Snapshots are in the same account and can catch a database mid-write.

- **Databases:** CloudNativePG with continuous backups to Spaces, in a later phase.
- **Files:** undecided.

## In the spec

```yaml
storage:
  enabled: true
```

Agent 0.1.0 rejects unknown keys. That is why the first version would be a separate command (`storage --yes`) and would not change the spec.

## Phases

| Phase | What | Test |
|---|---|---|
| 1 | Driver on DigitalOcean with one command, and `destroy` that stops if there are disks | Write, move the pod to another node and read |
| 2 | `rollout` and agent wait for the disks; new image | Drain and delete a node with a disk |
| 3 | Canine (removed) | A PostgreSQL *add-on* and a service with a volume |
| 4 | [CloudNativePG and backups](postgresql.md) | Lose the cluster and recover |
| 5 | Hetzner, Vultr, Google Cloud and AWS (Vultr and Google Cloud done and tested; AWS written, not tested) | The same on each |

## Decisions made

1. For tests, a token limited to volumes; for production, also a separate DigitalOcean team.
2. The disk is kept when its claim is deleted, even if it keeps billing.
3. In phase 3, admission rules were used instead of waiting for Canine; they were removed with Canine.

## What is tested

Cluster `canine-do`: 1 control plane, 2 `web` nodes, Talos 1.14.7, Kubernetes 1.37.0 and a 1-replica app that writes every second, with a 100 MiB file whose SHA-256 was compared after each step.

| Test | Result |
|---|---|
| `storage --yes` | Ready in 13 s |
| Move the pod to another node, 3 times | Identical data; cuts of 15, 15 and 13 s |
| Drain the node, with the driver on it | Identical data; cut of 20 s |
| Grow from 1 to 2 GiB while running | Correct; identical data. Took less than 85 s |
| Delete a `stardust-delete` claim | Disk deleted |
| Delete a `stardust` claim | Disk kept |
| `destroy` without options | Refused; deleted nothing |
| `destroy` with both options | Refused |
| `destroy` unable to list the disks (403) | Refused; deleted nothing |
| `destroy --keep-volumes`, with a disk in use | Machines deleted, 2 disks kept |
| `destroy` repeated without options | Refused: the disks were still there |
| `destroy --delete-volumes` afterwards | 2 disks deleted; 0 in the account |

### Second test: `rollout`, autoscaling and a down node

The same day, with autoscaling from 2 to 4 nodes (it only reached 3, because the load fit), the image `stardust-agent:0.1.1` and 3 apps, each with a disk. The SHA-256 of the data was identical after each step.

| Test | Result |
|---|---|
| Firewalls when creating the cluster | DigitalOcean did not apply `base`; `apply` put it back and finished fine |
| Autoscaling removes a node with a disk, 1st attempt | **Failed**: cut of 751 s, and the node was not removed |
| The same, with the fix | Cut of 9 s; the machine was deleted after releasing the disk |
| `rollout` without permission for 1-replica apps | Refused and changed nothing |
| `rollout` of 2 nodes, `small` → `medium`, with a temporary node | 10 min 30 s, plus 15 waiting because of the failure below; cuts of 17 to 18 s |
| Power off the node with the disk through the API | Recovered by itself on another node in 369 s |
| `destroy` without options | Refused |
| `destroy --delete-volumes`, with 3 disks attached | 15 resources and 3 disks deleted in 44 s |

The power-off was not entirely abrupt: Talos managed to close the pods. A real power cut may take longer.

### Third test: Canine

The same day: 2 `medium` `web` nodes, Canine restored from its backup, an app with 2 replicas and a 1 GiB volume, and PostgreSQL (Bitnami 18.12.31) as an *add-on*.

| Test | Result |
|---|---|
| Firewalls when creating the cluster | DigitalOcean failed for the third time in a row; fixed by itself |
| First deploy with a volume | Disk created, 2 replicas on the same node, write correct; cut of 71 s |
| Second deploy | Identical data; cut of 62 s |
| PostgreSQL add-on | 1 GiB disk with the `stardust` class |
| Drain the node of both | Identical data (file and 50,000 rows). PostgreSQL moved by itself; **the app was 309 s without responding** on the first drain |
| `destroy --delete-volumes` | 15 resources and 2 disks deleted |

### Fourth test: draining nodes with Canine

The same day, agent image 0.1.3. A `web` app with 2 replicas, a `worker` service and a scheduled task, all with the same 1 GiB volume.

| Test | Result |
|---|---|
| Stop the agent while it starts | 10 of 10, between 0.9 and 9.7 s (in 6, before listening) |
| Several services with a volume | All on the same node; `web` and `worker` use the disk |
| Scheduled task | It failed when writing; with the fix, 2 of 2 runs correct |
| Drain the node, twice, without help | The app came back by itself: 75 and 78 s from the drain order (30 of stop, about 12-15 of disk and start, and 30 of Canine's wait). File identical and `worker` kept writing |

### Fifth test: watcher for powered-off nodes (2026-12-07)

Cluster `lq2-do` (1 control node and 2 `web`, `small`, in `nyc3`) with agent 0.1.8, MySQL, Redis and the app from [`examples/apps/laravel-queue`](../examples/apps/laravel-queue). It is the same test as [mysql.md](mysql.md#losing-the-databases-node-2026-12-07), which without the watcher took 6 min 48 s. The MySQL node was powered off through the API, with Redis and the apps on the other.

| What | Without the watcher | With the watcher |
|---|---|---|
| The watcher marks the node | — | 42 s after the power-off |
| MySQL back on the other node | 6 min 48 s | about 80 s |
| Jobs lost | 0 of 753 | 0 of 171 |
| Most delayed job | 11 min 16 s | 80 s |
| The mark is removed when the node is powered on | — | 8 s after it responded |

Of the 80 s, 42 are the watcher's wait (40 s without a response before asking); the rest is attaching the disk, pulling the MySQL image on the other node (16 s) and starting. The watcher started first on a worker node and not on the control node: the preference is a score, not a rule. When its pod was deleted it went back to the control node.

### Sixth test: the disk driver on the control plane (2026-12-08)

On Google Cloud, without the watcher, MySQL was stopped for 30 minutes because the disk driver was on the down node: Kubernetes does not recreate a StatefulSet pod whose node does not respond, and without a driver no disk changes machine. Since December 8, 2026 the driver runs on the control plane on DigitalOcean too.

Cluster `mcpdb-do` (1 control node and 2 `web`, `small`, in `nyc3`), with MySQL `tienda` and 200 rows. The MySQL node (`web-2`) was abruptly powered off through the API.

| What | Result |
|---|---|
| Deploy with volumes and MySQL | 5 min 37 s; the driver ended up on `mcpdb-do-cp-1` |
| The driver after the power-off | Stayed on the control plane |
| The watcher marks the node | 48 s after the power-off |
| MySQL back on the other node | 83 s, with its 200 rows |

As in the fifth test, the disk attached as soon as the watcher marked the node. What changes is that it is no longer necessary for the down node not to be the driver's.

## Watcher for powered-off nodes

Since agent 0.1.8, with `platform.storage`, `stardust-node-guard` runs in the `stardust-storage` namespace, with the disks token (which could already read droplets). Every 15 s it looks at the worker nodes that have not responded for 40 s and asks DigitalOcean about their machine:

- **Off or deleted:** it puts the `node.kubernetes.io/out-of-service` mark on the node, and Kubernetes deletes its pods and releases its disks at that moment.
- **On, or any doubt:** it does nothing. A hung machine may keep writing to its disk; Kubernetes releases it after 6 minutes, as before. It writes this once in its log (`kubectl logs -n stardust-storage deploy/stardust-node-guard`).
- When the node responds again, it removes the mark (only its own).

It can only read and change the nodes' marks. A cluster created earlier gets it with `platform --yes` (or `platform_plan` and `platform_apply`).

On **Vultr** it does the same since agent 0.1.12, asking about the instance by the node's label: only `stopped` counts as off. Tested on December 7, 2026 in `ewr`, with MySQL on a worker node:

| Step | Result |
|---|---|
| Power off the MySQL node's server (`halt`) | Node marked after 94 s; MySQL ready on the other node after 123 s, with its 6 rows |
| Power on the server | It did not come back: it still had the Talos ISO attached and the installer started ([vultr.md](vultr.md#how-a-node-starts)) |
| Detach the ISO by hand | Node `Ready` and without the mark after 23 s |

On Vultr it takes longer to mark than on DigitalOcean (94 s versus 42 s): the instance takes a while to show as `stopped` after the `halt`.

## Problems found

- **The load balancer cut HTTPS connections (unexplained, and not repeated).** In another test, with Traefik and an app but without Canine, there were no cuts: 5,250 of 5,250 connections in batches, for 1 hour, with two drains, a Traefik restart and a nonexistent certificate. During each drain there were isolated failures (502, 404 and cut connections): in the first, about 5 s, and in the second, about 6 s. **Those in the second were not Traefik's**, which had its two copies on the other node: the test app had its own on the drained node, without a disruption budget, and was shut down instantly. In the first, Traefik and the app coincided, and it cannot be separated how much was each one's. In the first: It began about 35 s after the app came back from the first drain and grew from 11% to between 20 and 35%. "Connection reset" before encryption, from two clients, with either node as the only destination, with another entry port (8443) and after restarting Traefik. Over HTTP, 750 of 750 correct. From inside the cluster, to port 30443 of both nodes, 800 of 800 without cuts (528 answered 503 because it coincided with a deploy). The firewalls were applied. Either the destination closed or the balancer failed; the traffic was not captured. The balancer only checks the health of port 30080.
- **Canine's scheduled tasks could not write to the disk** if the image does not use root: Canine gives group 1001 to services and not to tasks. Fixed with a rule and tested on the cluster. An existing task does not get it when redeployed without changes: you have to change it or create it again.
- **Canine splits commands on spaces** and does not respect quotes: `sh -c '...'` does not work.

- **When draining a node, the app with a disk takes a while to come back**: the new pods were left unscheduled ("didn't match pod affinity rules"). On the first drain the app was 309 s without responding and did not come back until the node was reactivated; whether it would have come back by itself was not checked. On the second, recreating the pending pods scheduled them right away (89 s of cut in total). Cause (scheduler code 1.37): they look for the old ones, which are still shutting down, and when a pod disappears only the ones that it *rejected* are retried. Fixed: the rules add a rejection on a node label that does not exist, which prevents nothing and makes it retry. With a real 1.37 scheduler and simulated nodes, the pods were scheduled in 0.7 s (3 of 3); without the fix they were still pending after 2 minutes. Tested afterwards on a cluster: the app comes back by itself. Apps deployed with the earlier rules keep their affinity and do not get the fix when redeployed.
- **The disruption budget from before the disk was still there** and could block the drain. Fixed: it is removed by itself within 5 minutes at most. Tested on the cluster.

- **Cluster Autoscaler evicted the disk driver** from the node it was going to remove, and its mark kept it from coming back. Nobody unmounted the disk. Fixed and tested: it tolerates any mark and is not evicted.
- **Pausing autoscaling took 15 minutes** because the agent was starting and was not yet listening for the stop order. 0.1.2 fixes it only in part: in the test it stopped in 4 and 3 s, and on the third attempt it hung. 0.1.3, which is the default, uses `tini` as the first process; it stopped 10 of 10 times.

- **The `base` firewall was not applied to the nodes** when creating the cluster, although DigitalOcean showed its tag. `apply` finished fine with a warning (it could not move the state), and the API became unreachable. It was recovered by removing and putting back the tag by hand. `peers` was applied and blocked the rest. stardust's check only looked at the tags and did not detect it. Now `apply` and `rollout` check each droplet's firewalls and put the tag back if any is missing. In the second test the failure repeated and `apply` fixed it by itself.
- `destroy` leaves the empty tag `stardust-<cluster>-volumes`. It costs nothing.

## What is left to test

- Losing a node without it powering off in an orderly way (machine or network failure). The watcher does not act if the machine is still on.
- That the watcher marks a node deleted from the dashboard (it treats it as off; tested only in the tests).
- That the agent deletes a dead node whose disk is not released.
- Reattaching a kept disk to a new cluster.
- Why the load balancer cut HTTPS connections.
- The limit of disks per node.
