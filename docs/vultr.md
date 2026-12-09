# Vultr

> **Tested on December 7, 2026** in `ewr` (New Jersey): first deployment, disks, a Redis and `destroy`. What is missing is in "Tested", at the end.

A cluster on Vultr is described like any other, with `provider: vultr`:

```yaml
name: shop
provider: vultr
region: ewr
adminCidrs: ["203.0.113.7/32"]
controlPlane: { size: small, count: 1 }
pools:
  - { name: web, size: small, count: 2 }
platform:
  storage: true        # Vultr disks; see volumes.md
```

## The API key

On Vultr a key has the permissions of its user, and it only works from the addresses that user allows.

1. Create a user just for stardust (*Account → Users*), with the API enabled and **only** the permissions that `requirements` lists: instances, ISOs and firewall, plus load balancers if the spec has one.
2. In that user's *Access Control*, allow your public address with `/32`. Do not turn on "Allow all IPv4".
3. Save the key with `credentials` (or in Infisical), as `VULTR_API_KEY`.

**If your connection goes out through several addresses** (two internet providers, or a router that spreads the load), allow all of them. Vultr rejects every connection that arrives from one that is not on the list, with `Unauthorized IP address: …`, and `plan` and `apply` fail from time to time. `check` says which address was rejected.

**A limited key cannot read the account.** `check` accepts it as valid if it can read the instances, and warns that it cannot list what else it allows.

## How a node starts

Vultr has no Talos images, so stardust uploads the Talos ISO to the account (one per cluster) and each server boots from it. Talos is then installed on the disk, with the installer of the same version.

- The ISO is downloaded from the Talos image factory. The factory answers with a redirect to a signed address that **lasts one hour**, and Vultr does not follow redirects: `plan` resolves that address and leaves it in the plan. **Apply the plan within an hour**; `plan` warns you when the ISO is about to be created. After the hour, `apply` refuses that plan without changing anything (`expired at ...`): plan again.
- Once created, the ISO does not change even if each `plan` resolves a different address. A new Talos version replaces it.
- When a node has already joined the cluster, `apply` detaches the ISO from it so that a reboot or a resize boots from the disk and not from the installer. It does this **one server at a time**: Vultr reboots each one when the ISO is detached, and `apply` waits for its node to come back before moving to the next. If one does not come back, it stops there, leaves the others with their ISO and says which one to look at in the Vultr panel.
- A node that joined more than 10 minutes ago, stopped responding and still has the ISO attached is stuck in the installer: `apply` removes the ISO and it comes back from its disk.

## Limits

- **Sizes:** Vultr only lets you size up, not down. `scale` and `rollout` reject it before starting.
- **Disks:** NVMe only in `ewr` and `ams`; in the other regions, HDD of 40 GB at least ([volumes.md](volumes.md#vultr)).
- **Watch for powered-off nodes** since agent 0.1.12: if a node powers off, its disks are released in about 2 minutes instead of 6 ([volumes.md](volumes.md#watcher-for-powered-off-nodes)).
- **Deploying from GitHub Actions** ([ci.md](ci.md)) only exists for DigitalOcean.
- `sao` has no load balancers.

## Tested

On December 7, 2026, in `ewr`, with a key limited to instances, ISOs, firewall, disks, load balancers and reserved addresses, and Talos v1.14.7 with Kubernetes v1.37.0.

| Step | Result |
|---|---|
| `plan` and `apply` of 1 control plane node and 2 worker nodes (27 resources) | 4 min 41 s, with the calls to Vultr in series; the 3 nodes `Ready` |
| Uploading the Talos ISO (366 MB) | Between 21 s and 3 min 50 s, depending on the day; with the slow ISO, the full `apply` took 7 min 32 s |
| Creating each server | 22 to 23 s |
| Adding a third worker node (`count: 3`) | `apply` in 1 min 35 s; the node `Ready` 2 min after starting, with the same ISO and Talos v1.14.7 |
| Second `plan` with no changes in the spec | No changes: the ISO is not replaced |
| Disk controller (`vultr-csi` v0.19.1) on Talos | Started on the 3 nodes and registered; read the region from the metadata service |
| A 1 GiB disk (NVMe) for a pod | Created, attached and written in 15 s |
| Moving the pod to another node | The disk followed it with its data; 47 s counting the pod shutdown |
| Growing the disk from 1 to 2 GiB while running | 68 s, without losing the data |
| Platform Redis (`redis: [{ name: cache }]`) | Created in 20 s; after moving to another node it was back in 19 s with the key written |
| `destroy` with disks, without saying what to do with them | Refused and listed the cluster's 3 disks by name, with their cost |
| `destroy --delete-volumes` | 27 resources and 3 disks in 22 s; the account was left with no servers, ISOs, firewalls or disks |
| `destroy` without disks | 21 resources in 37 s, and 32 in 43 s with the fourth node |
| `check` with the limited key | `ok`: it can read the instances |

What the test found, already fixed:

- **The ISO disappeared after 30 s** and `apply` waited for it forever (more than 8 minutes): Vultr does not follow the factory's redirect. Now `plan` resolves it.
- **Nodes ended up on Talos v1.14.0** with the catalog at v1.14.7: when installing from the ISO, the default installer was used. Now the installer of the spec's version is used.
- **`check` treated a limited key as invalid**, because it cannot read the account.
- **The load balancer did not respond.** The firewall allowed the load balancer's public address, and Vultr reaches the nodes from another one: the rule now names the load balancer as the source, which is how Vultr asks for it. Along the way, two Vultr responses that made every `plan` show a change are ignored.
- **No disk was created** with a key that could create disks: the controller first lists the file systems (VFS) and Vultr answered 403. Now `requirements` asks for `VFS: list, read` and `check` verifies it.

The disk controller's key was another key of the same user as the deployment, not one from a separate user as `requirements` asks; the addresses of the 3 nodes were added by hand in *Access Control* after the `apply`, which lists them.

The first part of the test was done from a connection that goes out through two addresses, with only one allowed in Vultr: one in four connections was rejected. With OpenTofu's parallel calls, almost every `plan` failed; it had to be run in series (`TF_CLI_ARGS_plan=-parallelism=1`, and the same for `apply` and `destroy`) and the ones that went out through the rejected address had to be repeated. With all the addresses allowed it is not needed.

It is also tested as the **standby of a DigitalOcean cluster**, with PostgreSQL in sync and `failover` ([standby.md](standby.md#test-between-two-clouds)).

Also tested, in that standby test: a **load balancer** in front of a pool (created in 1 min 20 s), an **app** with its domain and certificate, Vultr as the **primary** after a `failover` with its own database of 2 instances, and a `plan` with no changes after all of that.

Also tested on December 7: **MySQL** as a sync copy of one on DigitalOcean, its `failover`, the witness alerts and a cluster deployed with the users from `vultr_setup` ([standby.md](standby.md#with-mysql-and-the-witnesss-alerts)).

**Autoscaling:** tested on 2026-12-07 from 2 to 3 nodes and back, with the keys from `vultr_setup` ([tokens.md](tokens.md#on-a-real-cluster-the-same-day)). The autoscaler needs to read the ISO and the firewall and to update the firewall, besides the instances.

**The Talos ISO is detached** once Talos is installed: Vultr boots the server from the ISO it was created with, and if it stayed attached, any reboot that goes through the firmware (a resize, a reboot, Vultr maintenance) would boot it again and Talos would stop and not come back. `apply` and the autoscaler detach it (Vultr reboots each server from its disk, about a minute). In a cluster created before 2026-12-07, the next `apply` does it. Tested with a `rollout` of the control plane from `medium` to `large` ([tokens.md](tokens.md#with-infisical-a-load-balancer-and-rollout-cluster-vlb-the-same-day)).

Also on December 7, in `ewr`, with the users from `vultr_setup`: **MySQL created on Vultr** with `platform` (5 rows), a backup with `mysql-backup` in 14 s, and `mysql-restore` to another database in 50 s with the 5 rows from the backup; and the **watch for powered-off nodes** ([volumes.md](volumes.md#watcher-for-powered-off-nodes)).

That test found that **a new cluster did not start**: `apply` detached the Talos ISO right after installing, Vultr rebooted the servers all at once and the etcd and kubelet binaries ended up corrupt on the disk (`exec format error`). It was already fixed when the test was repeated: the ISO is detached only from a node that has already joined the cluster. In the repeat, `apply` warned that no node had joined yet and left the ISOs attached, as it says it will.

### High availability, HDD disks and `rollout`

On December 7, 2026, in `mia` (Miami): 3 control plane nodes behind the API load balancer, 2 `small` worker nodes and a Redis with a 40 GiB disk. With the users from `vultr_setup`.

| Step | Result |
|---|---|
| `vultr_setup` with a user that already existed, without permission for load balancers | The plan said "its policy gains load balancers" and added it; the `apply` created the load balancer |
| `plan` and `apply` | 10 min; the 5 nodes `Ready`; the kubeconfig points to the load balancer |
| Redis with a disk in a region without NVMe | 40 GiB disk (HDD) created and attached in 19 s; it wrote and read |
| Powering off a control plane node (`halt`) | The API answered through the load balancer in 18 of 24 checks over 163 s |
| Powering that node on | It did not come back: it started the ISO installer. With the ISO detached by hand, `Ready` after 8 s |
| `apply` again, so it detaches the ISOs | It detached the remaining 4 **at the same time**; the API failed in 5 of 60 checks and that `apply` ended with an error while installing the platform. The cluster recovered by itself |
| `rollout` from `small` to `medium` with the one-replica Redis | It refused until given `--allow-disruption`, as it should |
| `rollout --allow-disruption` | 16 min 27 s: temporary node, each node drained, resized in place and back, temporary node deleted. Redis kept its data |
| `destroy --delete-volumes` | 39 resources and 1 disk; the account was left with no servers, disks, ISOs, firewalls or load balancers |

What it found, **not fixed yet** (it is in `TODO.md`):

- **A sudden power-off can leave a corrupt image on the node's disk**, and Kubernetes keeps using it. The same image (`csi-attacher`) worked on three nodes and crashed with a segmentation fault (code 139) on the control plane node powered off with `halt` two minutes after downloading it; on another control plane node it failed the same way after the ISO reboot, with the cause unconfirmed. With the disk controller's helpers down, no disk is attached or released: the first `rollout` stopped before touching a machine ("these disks are still attached") and the Redis stayed in `ContainerCreating`. It was solved by hand: `kubectl cordon` on the two nodes and deleting the `csi-vultr-controller-0` pod so it started on the third.
- **A node stuck in the installer is not rescued by `apply`**: the ISO is only detached from a node that has already joined, and this one does not join. You have to detach it in the Vultr panel (*Settings → Custom ISO → Remove ISO*).
- **The ISOs are detached from all nodes at the same time**, with a reboot of each: in a cluster with data it is a brief outage of everything.
- **Vultr limits how many users are created in a period** ([tokens.md](tokens.md#let-stardust-create-the-vultr-users)): the test reused the users of a cluster that had already been destroyed.
- After the `rollout`, `plan` proposes updating the Talos configuration of the 5 nodes, without creating or deleting anything. It was not the `rollout`: it happened in every cluster with a load balancer, right after the first `apply`. Vultr returns the load balancer's servers sorted by their id and stardust gave them in the order of the nodes, so every `plan` saw a change in the load balancer; and since its address is unknown during that change, also in each node's Talos configuration. Fixed on December 8, 2026: stardust gives them sorted. Checked in `ewr` with 3 control plane nodes, 1 worker and the API load balancer: the `plan` right after the `apply` proposed those 5 changes; with the fix, none, without applying anything. The `rollout` was not repeated with the fix.

It was not checked from another address that the API load balancer rejects anyone who is not in `adminCidrs`.

### Images after a sudden power-off: a safeguard, not proven

containerd unpacks an image without forcing it to be written to disk. So that a power cut shortly after a download does not leave the image with empty files, all nodes (on any cloud) now carry in their Talos configuration the containerd option `image_pull_with_sync_fs`, which syncs the disk when each download finishes. And a configuration change that asks for a reboot is held until the node's next reboot (`staged_if_needing_reboot`), instead of rebooting nodes during an `apply`.

Tested on December 7, 2026 in `ewr`, with one control plane node and one worker:

| Step | Result |
|---|---|
| `apply` of the change in a cluster that was already running | 15 s, without rebooting any node; the option ended up in the node's containerd configuration (`cri.toml`) |
| With the option: 4 images downloaded and the machine powered off (`halt`) 35 s later | All 4 worked on return |
| With the option: 4 larger images (Python, Node, Go, PostgreSQL) and `halt` 3 s after the last one | All 4 worked on return |
| **Without the option**, same node: another 4 images and `halt` 3 s later | **All 4 also worked** |

Repeated the same day in `mia`, where one of the corruptions appeared, with two clusters at once: one with the option and one without it.

| Step, in both clusters | With the option | Without the option |
|---|---|---|
| 4 images and `halt` between 16 and 53 s later | 4 of 4 fine | 4 of 4 fine |
| 4 larger images and `halt` 2 s after the last one | 4 of 4 fine | 4 of 4 fine |
| 8 images on the control plane node and its ISO detached 9 s later | 7 of 7 fine | 7 of 7 fine |
| The server rebooted (`reboot`) 5 s after starting 4 downloads | 3 of 3 fine | 3 of 3 fine |

In the last two rows one image does not count, the same in both clusters: a quotes error in the Python command, and a Java tag that does not exist.

That is: **in 4 attempts and 2 regions the corruption was not reproduced, with the option or without it, so it is not proven that the option prevents it or what the cause is.** What was seen in the two incidents (`exec format error` in etcd and kubelet after detaching the ISO of a freshly installed cluster; code 139 in `csi-attacher` on two control plane nodes in `mia`) is still unexplained. It was also not checked whether the option was active in the first two rounds in `ewr`: the loose file cannot be seen from a pod, and the merged configuration, where it does appear, was looked at afterwards. The option stays as a reasonable, cheap safeguard.

### The ISO, one server at a time

Tested on December 8, 2026 in `ewr`, with 1 control plane node and 2 workers, watching the nodes every 10 s.

| Step | Result |
|---|---|
| First `apply` of a new cluster | 7 min 37 s (before, 9 min 9 s); it detached the 3 ISOs one at a time and the 3 nodes came back `Ready` from their disk |
| Nodes down at the same time during the detach | One, except for one reading where the control plane node and a worker were seen: with a single control plane node, while it reboots nobody updates the state of the others. It was not checked that the worker was really down |
| A worker returned to the installer (ISO attached again and rebooted) | `apply` did not touch it while it had been in the cluster for less than 10 minutes, and as soon as it reached them it removed the ISO and it came back `Ready`, without touching the Vultr panel |
| `apply` and `plan` afterwards | `apply` with nothing to do in 5 s; `plan` with no changes |
| `destroy` | 27 resources; the account was left with no servers, ISOs, firewalls or disks |

The test found two bugs, already fixed: the first `apply` read the nodes before writing the cluster access file, so none counted as joined and it left all the ISOs attached after waiting 5 minutes; and the last node took about 4 minutes too long to count as back.

Not tested: a cluster of 3 control plane nodes, and the detach done by the autoscaler (the same code, since agent 0.1.21) with a new node.

**Not tested yet:** the scheduled daily backup of a database created on Vultr (the backup requested by hand was tested), the `rollout` of the control plane nodes, that the API load balancer rejects other addresses, and the regions `sao`, `scl`, `mex`, `fra` and `ams`.
