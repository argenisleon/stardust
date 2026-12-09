# PostgreSQL with continuous backups

**[Tested on DigitalOcean](#test-on-digitalocean)** on 2026-12-03. It is phase 4 of [volumes.md](volumes.md).

> The standalone commands `postgres`, `postgres-create`, `postgres-replica` and `postgres-promote` were removed on December 8, 2026: they did what the spec already does, without leaving it written in the spec. The tests in this document name them because they were run with them.

## What is used

These are ready-made pieces; stardust only installs and configures them.

| Piece | Version | What for |
|---|---|---|
| [CloudNativePG](https://cloudnative-pg.io) | 1.30.2 | Creates PostgreSQL, its replicas and the automatic change of primary |
| [Barman Cloud plugin](https://cloudnative-pg.io/plugin-barman-cloud/) | 0.16.0 | Continuous backups to Spaces and recovery |
| cert-manager | the one from the [apps](apps.md) | The plugin needs it. If it is missing, the platform installs it |

The manifests of both are accepted by a real Kubernetes 1.37 API, without nodes. **CloudNativePG 1.30 says "tested, but not supported" for Kubernetes 1.37**; 1.31, expected for December 2026, does support it.

## Daily backup and continuous backup

| | Daily `pg_dump` | Continuous |
|---|---|---|
| Data that can be lost if the cluster is lost | Up to 24 hours | At most 1 minute (it was 5; 122 s in the test with 5) |
| Recover an exact moment | No | Yes, within the retention window |
| A node goes down | It waits for the disk | It moves to the replica: 8 to 25 s in the tests |

## Encryption

Current backups are encrypted **before leaving** the cluster. The official plugin does not do that, but it supports **SSE-C**: a key of your own is sent with every request, and whoever stores the data encrypts with it without keeping it. Spaces supports it: tested on 2026-12-03 with temporary files, in nyc3.

| Test on Spaces | Result |
|---|---|
| Upload and read with the key, also in parts and by ranges | Correct, identical content |
| Read without the key, or with another | Rejected (400) |
| Query without the key | Rejected (400) |
| Copy inside the bucket without the key | Rejected (501) |

| | Encrypts before leaving | Theft of the Spaces key | The provider can read them | Status |
|---|---|---|---|---|
| Barman Cloud alone | No | They can be read | Yes | Official |
| **Barman Cloud + SSE-C** | No | **They cannot be read** (they can be deleted) | Only while it processes a request | **Official** |
| pgBackRest (Opera) 0.10.0 | Yes | They cannot be read (they can be deleted) | No | Experimental; only recovering up to the last backup has been tested, and not with Spaces |
| pgBackRest (Dalibo) 0.0.3 | Not looked at | – | – | Experimental |

**Barman Cloud + SSE-C** is used. A backup that you do not know how to recover is useless, and this is the option with the most tested recovery. The names and sizes of the files are not encrypted. The key is derived from `STARDUST_BACKUP_PASSWORD`, so there is no other secret to keep; **without it nothing can be recovered**. To change it, another path must be used.

## How to use it

| Command | What it does |
|---|---|
| `platform --yes` or `apply`, with the database in `platform.postgres` of the spec ([platform.md](platform.md)) | Installs CloudNativePG, the plugin and the backup configuration, and creates each database: 2 instances on different nodes, `stardust` disk, daily full backup and continuous log |
| `postgres-backup --name X` | Full backup now |
| `postgres-backups` | Lists what can be recovered |
| `postgres-restore --name X --from Y [--at fecha] [--from-cluster C]` | Creates **another** database with the data of `Y` at that moment. It never writes over the original |
| `apply` of the standby cluster, with `pair` or `standby` in the spec ([standby.md](standby.md)) | Creates in it a replica of each database, which receives every change as it happens; see [Synchronous replica](#synchronous-replica-in-another-cluster) |
| `failover --yes` | Turns the standby's replicas into the primary databases. It cannot be undone |

Connection from an [app](apps.md): the address and the password are kept in a secret of the `databases` namespace; they are copied as `DATABASE_URL` into the app's `<app>-env` secret.

## Replica in another cluster

**[Tested on DigitalOcean](#test-of-the-replica-between-clusters)** on 2026-12-04, between two regions. This is the replica that only reads from the bucket, with no connection between the clusters. It was created by the `postgres-replica` command without `--sync`, which no longer exists: today a standby's replica is always the [synchronous](#synchronous-replica-in-another-cluster) one, which reads from the bucket in this same way when its direct connection is cut. What follows describes that part.

The replica does not connect to the other cluster. It reads from the bucket the change log that the primary database already stores as a continuous backup, and applies it. That is why it keeps working when the other cluster does not respond, and no port has to be opened between them.

```mermaid
flowchart LR
  A[Primary database<br>cluster A] -- stores every change --> B[(Backup bucket)]
  B -- reads and applies --> C[Read-only replica<br>cluster B]
  C -- stores its own backups --> B
```

Both clusters use the same `STARDUST_BACKUP_` variables: the same bucket and the same password.

- **Delay of up to 1 minute.** The primary stores a piece of the log when it fills up (16 MB) or after a minute (`archive_timeout`, `POSTGRES.archiveSeconds`). What did not reach the bucket is lost on promotion. **Promoting waits for nothing**: it applies what is already in the bucket; 12 s until accepting writes in the test.
- **Databases created before this change still have 5 minutes** until their `archive_timeout` is changed (`kubectl -n databases patch clusters.postgresql.cnpg.io <base> --type merge -p '{"spec":{"postgresql":{"parameters":{"archive_timeout":"60s"}}}}'`); PostgreSQL applies it without restarting.
- **Promotion is manual and cannot be undone.** From that moment they are two different databases. If the old primary comes back and someone writes to it, that data is not in the new one.
- **To go back to cluster A**, the old database is deleted there and copied again from B's: `apply` of A does it when it is allowed to replace its databases ([standby.md](standby.md)). There is no orderly switch without loss: CloudNativePG allows it with its "distributed topology", which is not used here.
- **The replica stores its own backups from the start**, in its own folder. That way, when it is promoted nothing else has to be changed. It takes up in the bucket the same as the primary.
- **The first full backup of the replica is not awaited**: it finishes with the next change of the primary, and with an unused database it can take a while. On promotion a full one is stored before finishing.
- **The password changes on promotion.** While it is a replica, the primary's users apply. On promotion, CloudNativePG sets the one from the `<name>-app` secret of cluster B, which is the one the apps of that cluster must use.
- **The bucket must be outside cluster A's cloud.** If they are in the same one and it goes down, the replica stops receiving changes, although it can be promoted with what it already had.
- **The disk** (`--size`) must be at least as big as the primary's.

## Synchronous replica in another cluster

**[Tested on DigitalOcean](#test-of-the-synchronous-replica)** on 2026-12-04, between New York and Toronto: when A was destroyed while writing, no confirmed row was lost. The replica in cluster B receives every change from A as it happens, over a direct connection, and A **does not confirm a commit until B has it on disk**. If A is lost while B was connected, nothing that was confirmed is lost.

```mermaid
flowchart LR
  A[Primary<br>cluster A] -- every commit waits for B --> B[Replica<br>cluster B]
  A -. if B does not respond, it waits for its local replica .-> A2[Local replica<br>cluster A]
  A -- every change, in under 1 min --> S[(Bucket)]
  S -. if the connection is cut .-> B
```

| Step | Where | What |
|---|---|---|
| 1 | Specs of A and B | The `pair` section in both, or `standby` in B, with the databases ([standby.md](standby.md)). Port `30432` of A is open **only** to B's node IPs |
| 2 | Cluster B | `plan` and `apply`: creates the replica of each database |
| Every month | Cluster B | `apply` again: renews the copied certificate and the addresses |
| If A is lost | Cluster B | `failover b.yaml --yes` |

What B's `apply` does with each database:

- **In A**: adds to the database a `NodePort` service on port `30432` that always points to the primary instance, and the synchronous list `FIRST 1 ("<B>-tienda", tienda-1, tienda-2)`.
- **In B**: copies A's certificate authority (`ca.crt`, never its key), the replication certificate and the `tienda-app` secret with A's user and password (with B's addresses). Then it creates the replica with the direct connection in addition to the bucket. **On promotion the password does not change**: B's apps use the same secret before and after.
- **At the end**: it waits until A shows the replica as `streaming sync` in `pg_stat_replication`. If it does not arrive in 10 minutes, it says so; the replica keeps working from the bucket.

How it behaves:

| Situation | Confirmed data that is lost | Writes in A |
|---|---|---|
| Everything works | None | Each commit waits for a round trip to B |
| B cut off or behind | Up to 1 minute if A is lost in that time | They continue: it waits for its local replica |
| B and A's local replica down | – | **They stop** until one comes back: a commit is never confirmed with a single copy |

- **Latency**: each `INSERT`, `UPDATE` or `COMMIT` adds the round trip between the clouds: 1 to 5 ms in the same zone, about 65 ms between New York and San Francisco. Reads do not change.
- **What is guaranteed is B's disk, not what is read in B**: a read in B can be milliseconds behind.
- **A needs 2 instances**; with only one, `apply` refuses, because each cut of B would stop its writes.
- **The connection is encrypted and uses a certificate**: CloudNativePG only lets the replication user in with a certificate signed by A's authority. The firewall is a second barrier.
- **`apply` of B must be repeated every month**: CloudNativePG renews its certificates (they last about 3 months) and the copy in B expires. If it expires, B continues from the bucket and A writes with its local replica; nothing stops, but synchrony is lost. It must also be repeated if the node IPs of either cluster change (autoscaling, replacing a machine), and `inbound` in A must be updated first.
- **Going back to A after promoting B** is the same as before: delete the database in A and copy it from B, now in the opposite direction. `apply` of A does it.
- **Why not `dataDurability: preferred`**: CloudNativePG does not support it with replicas from outside the cluster. The `FIRST` priority with the local replica behind it has the same effect.

## Changing the instances

The instances of a database that already exists follow the spec: change `instances` and run `apply`, or `platform --yes` (with the agent, `platform_plan` and `platform_apply`). It serves to give a database created with one instance the second one that a [standby cluster](standby.md) requires.

- Each instance goes on a different node: asking for more instances than nodes outside the control plane is rejected before anything is changed.
- A database that a standby follows in sync does not go below 2: it refuses and says so.
- The disk does not change with `size`: it stays the one that was created.

Tested on DigitalOcean (`nyc3`) on December 7, 2026, with a 1 GiB database and 100 rows in a cluster of 2 `web` nodes:

| Step | Result |
|---|---|
| From 1 to 2 instances with `platform --yes` | 68 s; the second instance on the other node, the 100 rows, disruption budget enabled and the `safe-to-evict` mark on both pods |
| Repeat it without changes | "already there", nothing touched |
| From 2 to 1 | 15 s; the 100 rows |
| The applied spec | It ended with `instances: 2`, and a `plan` afterwards showed no changes |

Not tested: with a standby following it (the refusal to go below 2 is only in the automated tests), and from 2 to 3.

## Slow statements in the logs

CloudNativePG writes everything PostgreSQL logs to the container's output as JSON lines, so they reach [`logs`](apps.md#logs), `app_logs` and the witness's [logs](telemetry.md#logs) as they are. stardust sets no logging parameter of its own (only `archive_timeout`), so by default PostgreSQL logs errors, connections refused and checkpoints, but **no slow statement**. With `slowQueries` on the database, the statements slower than that many seconds are logged (`log_min_duration_statement`):

```yaml
platform:
  postgres: [{ name: pedidos, size: 10, slowQueries: 0.5 }]   # seconds; off without it
```

Each comes as a JSON line whose `record.message` is `duration: 1001.853 ms  statement: …`: read them with `stardust logs shop --app pedidos --grep duration`. Changing it on a running database (`platform_plan`/`platform_apply`) needs **no restart**: CloudNativePG reloads the parameter.

Tested on DigitalOcean on December 9, 2026, with the [MySQL test](mysql.md#tested-on-digitalocean-2026-12-09): a new database with `slowQueries: 0.5` logged a `pg_sleep(1)`, live and on the witness; taking it out of the spec and `platform --yes` removed the parameter without restarting the pod, and a `pg_sleep(1)` afterwards was not logged. Not tested: changing the threshold through the MCP, and with 2 instances (CloudNativePG applies it to each).

## Decisions

- **30-day retention**, as in the daily backup. A restored database uses another path, and the plugin does not clean up the previous paths (issue 1253): they are deleted by hand.
- **With 2 instances the last writes can be lost** if the primary dies suddenly, because the replica is asynchronous. Making it synchronous would stop writes when a node is missing.
- **With 1 instance no disruption budget is created**: it would prevent draining its node. With 2, CloudNativePG changes the primary before draining it.
- **Images pinned by digest**, like the rest. The manifests are downloaded at install time and rejected if they are not the reviewed ones.
- **Each database stores in its own folder**, with the creation date (`postgres/<cluster>/app-20261203t221500z`). That way, creating another one with the same name never overwrites the backups of the previous one.
- **With another password, the platform refuses to change anything**: the existing databases could not read their backups.
- **With 2 or more instances, autoscaling can remove the node of one**, and moving the primary cuts for a few seconds. With 1 it does not remove it, because it would be an outage.
- **When draining a node with all the others occupied by the database, autoscaling adds one**: the evicted instance does not fit next to the other. It is removed on its own afterwards.
- **`--at` waits for that moment to be stored**, up to 1 minute.
- **Memory of each instance:** it requests 512 MiB and at most 1 GiB. For now it cannot be changed.

## Cost

| What | USD per month |
|---|---|
| 2 disks of 10 GiB | 2 |
| Spaces | Included in the subscription that is already paid, up to its limit |
| Memory | What is requested per instance; a bigger node may be needed |

## Tests

| Phase | What | Where |
|---|---|---|
| 4a | Spaces accepts SSE-C | Done |
| 4b | Implementation and tests, also against a real 1.37 API without nodes | Done |
| 4c | Done, [results](#test-on-digitalocean): create, drain the primary's node, kill the primary, recover an exact moment, **destroy the cluster and recover in another** | DigitalOcean |

## Test on DigitalOcean

2026-12-03 and 04: two clusters, one after destroying the other, with 1 control plane and 2 `web` `medium` nodes. 2 GiB database with 2 instances, with a program that wrote about 4 rows per second and noted each confirmation.

| Test | Result |
|---|---|
| `postgres --yes` | 53 s, with cert-manager |
| `postgres-create` | 2 min 18 s, with the first full backup |
| Files in Spaces | 37 of 37 are rejected without the key and read with it |
| Drain the primary's node | 7.5 s without writing |
| Kill the primary (`--force`) | 25 s without writing; at 61 s, when checked, there were already 2 instances |
| Confirmed writes lost in both | 0 of 633 |
| Recover a deleted table, to an exact moment, in another database | 1,000 identical rows; 4 min 9 s. The original kept working |
| Destroy the cluster and its disks while writing, and recover in another with a different name | 7 min 9 s from having nothing (2 min 46 s the database). The last 122 s (500 rows) were lost; no gaps in the previous 11,767, and it can be written to with the new password |

## Test of the replica between clusters

2026-12-04: two clusters at once, A in `nyc3` and B in `sfo3`, each with 1 control plane and 2 `web` `medium` nodes. 2 GiB database with 2 instances in each, Spaces bucket in `nyc3`, and a program that wrote about 3 rows per second in A.

| Test | Result |
|---|---|
| `postgres-replica` in B | 4 min 33 s until ready, with its 2 instances. Its first full backup finished on its own |
| Replica delay, 12 minutes of samples | Between 5 s and about 4 min 30 s, in 5-minute cycles: it advances all at once when A stores a piece of the log |
| Second instance of the replica | Always 1 or 2 s behind the first. The PostgreSQL bug that CloudNativePG warns about did not appear |
| Destroy A and its disks while writing | 33 s |
| `postgres-promote` in B | 59 s in total; it accepted writes at 12 s, and the rest was the full backup |
| Rows after promoting | 3,711, no gaps; the last one from less than 1 s before destroying A |
| Write in B with the password from its secret | Correct, and the second instance followed it |

**Losing less than 1 s was luck**: A had just stored a piece of the log. According to the samples, the normal loss is between a few seconds and 5 minutes, depending on the moment. The local log of confirmed writes was not saved, so it was not possible to count one by one how many were lost.

## Test with Cloudflare R2

2026-12-04: a cluster in `nyc3` (1 control plane, 2 `web` `medium` nodes) with the backups in an R2 bucket instead of Spaces. The `STARDUST_BACKUP_` variables are the same; only their values change:

```
STARDUST_BACKUP_ENDPOINT=<account id>.r2.cloudflarestorage.com
STARDUST_BACKUP_BUCKET=stardust-backups
STARDUST_BACKUP_ACCESS_KEY / STARDUST_BACKUP_SECRET_KEY = an R2 key with "Object Read & Write" for that bucket only
```

**Region.** Everything that talks to the bucket (stardust's listing, the PostgreSQL plugin and rclone in the MySQL dumps) signs with `us-east-1` unless `STARDUST_BACKUP_REGION` is defined. Spaces and R2 accept `us-east-1` (checked on both); the variable is only needed with storage that demands its own, such as Amazon S3 outside `us-east-1`. If it is defined, it reaches all of them equally.

| Test | Result |
|---|---|
| `postgres-create` of 2 GiB, with its first full backup | 2 min 44 s |
| Full backup and change log in R2 | They arrived, encrypted with SSE-C; without the key R2 does not hand them over |
| `postgres-backups` | It failed: stardust deduced the region from the server name, and in R2 the account ID is there. It is no longer deduced (see below) |
| `postgres-restore` from R2 to another database | 2 min 8 s; 1,999 rows without gaps, identical to the original, and it accepts writes |
| The key outside its bucket | It cannot list the account's other buckets |

## Test of the synchronous replica

2026-12-04: A in `nyc3` and B in `tor1`, each with 1 control plane and 2 `web` `medium` nodes. Database `tienda` of 2 GiB with 2 instances in each; backups in Spaces.

| Test | Result |
|---|---|
| `--sync` with the port still closed in A | It refused without changing anything and showed the exact `inbound` block, with B's 3 IPs |
| `plan` of A after adding `inbound` | Only the firewall changed; nothing replaced |
| First connection | **It failed**: kube-proxy (nftables mode) only served the port on the nodes' private IP. The command waited 10 minutes, said so, and the replica continued from the bucket. Fixed, see below |
| After the fix | B connected as `streaming sync`; A's local replica, `potential` |
| Repeat the command (renew) | 10 s; it confirmed synchrony on its own |
| Latency per commit, 1 connection | 1.55 ms without `--sync`; **23 ms** with B in Toronto |
| Latency with 8 connections at once | 27 ms per commit, 296 per second in total |
| B off (hibernation) | A kept writing, waiting for its local replica: 7 ms per commit |
| B on again | In sync again after 24 s, with the same last row as A |
| Destroy A while a program in B wrote to it | 33 s. The last row A confirmed (31,471) was already in B before promoting it |
| `postgres-promote` in B | 68 s. **0 of the 330 rows confirmed to the program were missing**; 31,471 rows without gaps, and B accepts writes |

2026-12-05, second test ([in mysql.md](mysql.md#test-of-the-replica-in-another-cluster)): with the password copied, **B's `app` user logged in with A's password after promoting**, and again none of the 291 confirmed rows was missing.

**kube-proxy fix.** With `inbound` in the spec, Talos configures kube-proxy with `--nodeport-addresses=0.0.0.0/0`, so the port also answers on the public IP. Talos only writes kube-proxy when the cluster is created, so in an existing one `apply` changes that parameter directly. Tested this way in A. The provider's firewall still lets through only the ports and addresses of `inbound`.

## From Claude Code, with the MCP tools (2026-12-07)

Cluster `mcppg-do` in nyc3 (1 control node and 2 `web`, `small`) with `platform: { storage: true, postgres: [{ name: tienda, size: 1 }] }` and the backups in Cloudflare R2, all through the MCP server the way the agent uses it:

| Step | Result |
|---|---|
| `plan` with `specFile` and `apply` | 8 min 13 s; `tienda` with 2 instances of 1 GiB. |
| A row, `database_backup`, note the time, another row | The backup finished in 13 s. |
| `database_backups` | It listed `tienda-20261207t071718z`: the database's **archive**, not the backup that `database_backup` gave (`tienda-20261207t071948z`). It looked as if the backup was missing; now both messages say what each one is. |
| `database_restore_plan` to `tienda2` with `at` (the noted time) and 1 instance | It said what it would create, 0.10 USD a month, and gave an id. |
| `database_restore` with another name | It refused. |
| `database_restore` | 81 s. `tienda2` had only the row from before that time; `tienda`, both. |
| `destroy_plan` and `destroy` without saying what to do with the 3 disks | It refused; that id stops being valid and another `destroy_plan` must be requested. |
| `destroy` with `volumes: delete` | It deleted 14 resources and the 3 disks in 54 s; nothing was left in the account. The backups remain in R2. |

## Losing the primary's node (2026-12-07)

Cluster `pgg-do` (1 control node and 2 `web`, `small`, in `nyc3`) with agent 0.1.8 and its [node watcher](volumes.md#watcher-for-powered-off-nodes), two databases and one writer per database that inserts a numbered row per second and notes whether it was confirmed. The primary of `tienda` (2 instances) and the only instance of `solo` were on the same node, and the writers on the other. That node was turned off through the DigitalOcean API.

| | `tienda`, 2 instances | `solo`, 1 instance |
|---|---|---|
| Writes that failed | 8 (about 8 s) | 58 (about 62 s) |
| Confirmed rows that were missing | 0 of 454 | 0 of 391 |
| What happened | The replica became primary | The watcher flagged the node at 46 s; the disk was released then and the database started on the other node |
| When the node was turned on | The down instance came back as a replica, with the same 1,018 rows | — |

- **With 2 instances the shutdown did not touch the disks**: CloudNativePG changed primary while Talos shut down the node. The down instance waited (`Pending`) until its node came back, because it cannot share a node with the other.
- **With 1 instance, the disk waited for the watcher**: without it it would have been about 7 minutes, like [MySQL](mysql.md#losing-the-databases-node-2026-12-07).
- The watcher removed the mark 15 s after the machine was turned on.
- **The test found a bug**: the first `apply` was cut off while installing PostgreSQL, right after the backup plugin. `platform --yes` considered PostgreSQL installed and failed when creating the database (`namespaces "databases" not found`). Now it also checks the backup secret, which is applied last, and finishes the installation.

## Problems found

- **Autoscaling did not remove any node that had a database**, not even the one it had added itself when draining another: 17 minutes without candidates. Fixed with the `safe-to-evict` mark; applied by hand in the test, it removed the node in 12 minutes without cutting writes (it moved a replica). **The code change has not been tested with a new cluster.**

## What is left to test

- For the replica between clusters: going back to the original cluster, a replica that has followed for days, and two different clouds (the tests were between DigitalOcean regions). Counting lost writes is already done for `--sync` (none); without `--sync` it is still not counted.
- For the synchronous replica: a new cluster created with `inbound` from the start (the kube-proxy fix through Talos configuration was only tested on an existing one), the renewal after the certificate really expires, and other providers (`inbound` compiles for all four, but it was only tested on DigitalOcean).
- A replica between clusters that reads from R2 (the replica was tested with Spaces, and R2 with a single database).
- That autoscaling removes the **primary's** node.
- Losing a node that hangs without shutting down, with its disk still attached: the watcher does not act if the machine is still on, and the disk is released after 6 minutes.
- That backups older than 30 days are deleted.
- A large database: backups and recovery take time according to its size.
- Upgrading CloudNativePG and PostgreSQL.
