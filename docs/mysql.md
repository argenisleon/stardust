# MySQL

> **Tested on DigitalOcean on December 4, 2026** with a test copy of a Laravel app (web, queue and scheduled tasks). `mysql`, `mysql-create`, `mysql-backup`, `mysql-backups` and `mysql-restore` worked the first time: a 400-row table with UTF-8 text came back with the same checksum. `apps-env` loaded 31 variables into 3 apps and restarted them. Losing the database's node was tested on December 7: it came back on another node in 6 min 48 s without losing anything ([below](#losing-the-databases-node-2026-12-07)). Recovering from another cluster's dumps was tested on December 8, in the activation of a cold standby ([cold-standby.md](cold-standby.md#test)).

> The standalone commands `mysql`, `mysql-create`, `mysql-replica`, `mysql-promote` and `apps-env` were removed on December 8, 2026: they did what the spec already does, without leaving it written in the spec. The tests in this document name them because they were done with them.

An app that needs MySQL has two paths, and on both it receives the same variables:

| | How | When |
|---|---|---|
| **MySQL in the cluster** | The database in the spec's `platform.mysql`, and `database: <name>` in the app | Without depending on a managed service |
| **External MySQL** | Its credentials in the app's secrets file (`secrets-set`, see [Passwords](apps.md#passwords)) | One already exists (for example, the one from the previous platform) or you want a managed one |

## MySQL in the cluster

A MySQL 8.4 instance with its disk (`storage`), and a daily dump to Spaces encrypted before it leaves the cluster (or an hourly one, below).

| What | How it is |
|---|---|
| Its node goes down | The database comes back on another node with its disk: about 80 s if the machine was shut down, thanks to the [node watcher](volumes.md#watcher-for-powered-off-nodes) (agent 0.1.8); about 7 minutes if it is still on but not answering ([tested](#losing-the-databases-node-2026-12-07)) |
| The cluster is lost | The latest dump is recovered: what changed after it is lost, **up to 24 hours** (or since the last `mysql-backup`) |
| Encryption | rclone encrypts each dump with a key derived from `STARDUST_BACKUP_PASSWORD`. They cannot be read with the bucket key alone. Without the password nothing can be recovered |
| Retention | 30 days; old dumps are deleted after a new one is saved |

To avoid losing data if the cluster is lost, add a [replica in another cluster](#replica-in-another-cluster). To avoid an interruption when a node goes down, use a managed MySQL as an external service.

It needs the `STARDUST_BACKUP_*` variables from [postgresql.md](postgresql.md) and disks (`storage: true` in the `platform` section).

| Command | What it does |
|---|---|
| `platform --yes` or `apply`, with the database in the spec's `platform.mysql` ([platform.md](platform.md)) | Stores the bucket key and the encryption key in the cluster, and creates the `app` database, the `app` user and its daily dump at 03:45 UTC |
| `mysql-backup --name X` | Dump now |
| `mysql-backups [--from-cluster C]` | Lists the dumps, such as `X/20261204t034500z` |
| `mysql-restore --name Y --from X [--at fecha] [--from-cluster C] --yes` | Creates **another** database with the latest dump of `X` before that date. It never writes over the original |

The address and passwords are kept in the `X-app` secret in the `databases` namespace, with the same keys as the PostgreSQL databases.

**Hourly dumps.** With `backups: hourly` on the database (`mysql: [{ name: sales, size: 5, backups: hourly }]`), it is dumped at minute 45 of every hour instead of once a day at 03:45 UTC. Hourly dumps are kept for 2 days; after that only those of the 03 and 04 hours stay, like the daily ones, for 30 days. On a database that already exists, `platform_plan`/`platform_apply` (or `apply`) changes the schedule of its backup job. It is meant for a [cold standby](cold-standby.md), which is restored from the dumps: with daily dumps it could lose up to a day. Tested on DigitalOcean on December 8, 2026 (the schedule, and a restore of its dumps in another cluster); the cleanup after 2 days and changing the schedule of an existing database are not tested yet.

### Bring the data from another database

```bash
mysqldump --single-transaction --routines --triggers --set-gtid-purged=OFF -h <origen> -u <usuario> -p <base> > volcado.sql
kubectl -n databases exec -i X-0 -- sh -c 'mysql -u root -p"$MYSQL_ROOT_PASSWORD" app' < volcado.sql
```

## Replica in another cluster

**[Tested on DigitalOcean](#test-of-the-replica-in-another-cluster)** on 2026-12-05, between New York and Toronto: when A was destroyed while writing, no committed row was lost. A replica in cluster B receives every change of A's database right away, with MySQL replication in **semi-synchronous** mode. A confirms a commit when B has received it. If B does not answer within 5 s, A carries on alone until B comes back, so its writes do not stop because of B.

| Step | Where | What |
|---|---|---|
| 1 | Specs of A and B | The `pair` section in both, or `standby` in B, with the databases ([standby.md](standby.md)). A's port `30306` is opened **only** to B's nodes' IPs |
| 2 | Cluster B | `plan` and `apply`: creates each database's replica |
| If A is lost | Cluster B | `failover b.yaml --yes` |

What B's `apply` does with each database:

- **On A, without restarting it**: it turns on change identifiers (GTID, for the steps MySQL allows while running), the `clone` and semi-synchronous plugins, and a `stardust_repl` user that can only connect over TLS. All with `SET PERSIST`. It also opens port `30306` on its nodes.
- **On B**: it creates the database with A's passwords and **clones it** over TLS, verifying A's certificate authority. Then it leaves it read-only and connects it to A. It knows the IPs of all of A's nodes and switches to another if one fails.
- **At the end**: it waits for A to count B as a semi-synchronous replica.
- **On promotion**: it applies everything B has already received, stops following A and accepts writes. **The passwords do not change**, because B is a clone of A: B's apps are not touched.

| Situation | Committed data lost if A is lost |
|---|---|
| B connected | None: B has already received every committed commit |
| B cut off | What was written since the cut. B catches up by itself when it returns; A keeps its log for 30 days |

- **Latency**: each commit adds the round trip between the clouds, as in PostgreSQL (23 ms between New York and Toronto).
- **The first commit after losing B takes 5 s**: that is what A waits before carrying on alone.
- **GTID with `enforce_gtid_consistency`**: MySQL rejects a few statements that cannot be replicated safely, such as `CREATE TABLE ... SELECT` inside a transaction. Laravel does not use them in its normal migrations.
- **No continuous copy to the bucket**: if A and B are lost at the same time, the daily dump remains.
- **If `apply` is cut off halfway**, repeat it the same way: B's database is marked with what follows (`stardust.dev/replica-of`) and whether it was already cloned (`stardust.dev/cloned`), and it continues from there. `failover` marks it as promoted, and then `apply` refuses to touch it.

### Test of the replica in another cluster

2026-12-05: A in `nyc3` and B in `tor1`, each with 1 control plane and 2 `web` `medium` nodes. MySQL database `tienda` of 2 GiB.

| Test | Result |
|---|---|
| Command with the port closed on A | Refused without changing anything and showed the `inbound` block with B's 3 IPs |
| A's `apply` with `inbound` | Firewall and kube-proxy in the same `apply`; nothing replaced |
| First run | **Failed** twice, from two bugs that were fixed: the replication user's password was over 32 characters, and the clone does not carry `gtid_mode` to B |
| Repeat after the failure | Continued from the clone already made, in 29 s |
| From scratch, in one go | Created, cloned and connected. **The final wait failed**: after being left alone, A does not mark semi-synchronous mode as active again until the next commit. Now it waits for B to be connected and up to date |
| Latency per commit | 8.9 ms without waiting for B; **29 ms** waiting for it |
| B turned off | The first commit took 5.0 s; the following ones, 7.9 ms. A did not stop |
| B turned on again | Back to semi-synchronous after 16 s, with the same 652 rows as A |
| Destroy A while a program on B wrote to it | 33 s, with its 3 disks |
| `mysql-promote` on B | 11 s. **0 of the 218 committed rows were missing**; it accepts writes with the same passwords |

In the same test, a PostgreSQL replica with `--sync`: **0 of 291 committed rows were missing**. After promoting it, the `app` user logged in with A's password without changing anything. `postgres-promote` failed when saving the full backup because the instances were restarting. Repeated by hand, the backup worked. Now it waits for the database to be ready and retries the backup.

## Give the database to the apps

Put `database: <name>` on the app in the spec: it connects it on every `apps --yes` or `apply` (see [Passwords](apps.md#passwords)).

- It adds `DATABASE_URL`, `DB_HOST`, `DB_PORT`, `DB_DATABASE`, `DB_USERNAME` and `DB_PASSWORD`, which win over those in the secrets file. It works with MySQL and PostgreSQL databases in the cluster.
- **For an external service**, do not set `database`: store its credentials in the app's secrets file with `secrets-set` (with the agent, `app_secrets_edit`).

## Slow queries in the logs

MySQL writes its own errors to the container's output, so they reach [`logs`](apps.md#logs), `app_logs` and the witness's [logs](telemetry.md#logs). Its **slow query log** and its general log go to files inside the container, which neither `kubectl logs` nor Vector read. With `slowQueries` on the database, the queries slower than that many seconds reach them too:

```yaml
platform:
  mysql: [{ name: tienda, size: 5, slowQueries: 2 }]   # seconds, from 0.01; off without it
```

- mysqld runs with `--slow-query-log=ON --long-query-time=<seconds>` and writes the file to a folder of the pod (`emptyDir`, at most 200 MiB). It cannot write straight to `/dev/stderr`: that belongs to root, and mysqld runs as the `mysql` user.
- A second container of the pod, `slow-queries`, with the same image (nothing new to pull), prints every new line of that file (`tail -F`) and empties it when it passes 50 MiB. It asks for 5m of CPU and 16 MiB of memory.
- Read them with `logs` and the database's name: `stardust logs shop --app tienda --grep Query_time`. Each slow query comes as `# Query_time: … Rows_examined: …` and the statement, labelled `tienda-0/slow-queries`.
- **Turning it on, changing the threshold or turning it off on a database that already runs restarts MySQL** (about a minute offline with its one instance): its pod changes. `platform_plan` lists it in the step's title, and `platform_apply` says `restarted to …`. The general log stays off: it writes every query.

### Tested on DigitalOcean (2026-12-09)

In a cluster of 2 small nodes (`nyc3`) sending its logs to a witness in `tor1`:

| Step | Result |
|---|---|
| A new database with `slowQueries: 1`, then `SELECT SLEEP(2)` | The query (`Query_time: 2.006410`) in `logs tel-do --app tienda` live, labelled `tienda-0/slow-queries`, and on the witness with `source: witness` |
| From 1 to 2 s on the running database (`platform --yes`) | MySQL restarted (2 min 31 s the whole `platform`); afterwards `SLEEP(1)` was not logged and `SLEEP(3)` was |
| `logs --since 30m` on the pod one minute old | Read the witness, and found the query of the pod before the restart |
| After `destroy`, `logs` with its spec file | The cluster does not answer, so it read the witness: both queries were there |

Not tested: the file emptied at 50 MiB, a database with heavy traffic (how many lines a low threshold writes), and turning it on through the MCP (`platform_apply`; the CLI's `platform` runs the same code).

## From Claude Code, with the MCP tools (2026-12-06)

Cluster `mcpdb-do` (1 control plane node and 1 `web`, `small`, in `nyc3`) with `platform: { storage: true, mysql: [{ name: tienda }] }` and the backups in Cloudflare R2, all through the MCP server as the agent uses it:

| Step | Result |
|---|---|
| A row in `tienda` | `1, antes de la migracion` |
| `database_backup` | "Saved a dump of 'tienda'." |
| `database_backups` | Listed `tienda/20261206t201349z` |
| `database_restore_plan` (to `tienda2`) | Said what it would create and its cost, 1 USD a month, and gave an id |
| `database_restore` with other arguments | Refused |
| `database_restore` | `tienda2` had the row |
| `destroy_plan` and `destroy` without saying what to do with the disks | Listed the 2 disks with their cost and refused to delete |
| `destroy` with `volumes: delete` | Deleted the 12 resources and the 2 disks; nothing was left |

PostgreSQL uses the same tools (`engine: postgres`), [tested through the MCP](postgresql.md#from-claude-code-with-the-mcp-tools-2026-12-07) on December 7, 2026.

## Losing the database's node (2026-12-07)

Cluster `lq-do` (1 control plane node and 2 `web`, `small`, in `nyc3`) with MySQL `tienda`, Redis `cola` and the app in [`examples/apps/laravel-queue`](../examples/apps/laravel-queue): a producer that enqueues one numbered job per second and Laravel's `queue:work`, which saves each one in MySQL. Redis and the apps were moved to the other node beforehand, so that the shutdown would only touch the database. The MySQL node was shut down from the DigitalOcean API.

| What | Result |
|---|---|
| MySQL back on the other node, with its data | 6 min 48 s |
| Jobs lost | 0 of 753 |
| Most delayed job | 11 min 16 s |
| Retries | 6 jobs needed 2 or 3 attempts |

- **Almost all the time was the disk.** MySQL takes longer than Redis to stop, the node shut down before it released its disk, and Kubernetes only forces it to let go after 6 minutes. Redis, which stops instantly, came back in under a minute in the same situation ([redis.md](redis.md#changing-nodes-december-7-2026)).
- **Laravel's worker exits when it loses the database** (it exits with code 0, on purpose) and Kubernetes restarts it with ever longer waits: 6 exits in 6 minutes, and the last wait was 5 minutes. That is why the queue did not move until 4 and a half minutes after MySQL came back. Jobs wait in Redis and are not lost, but they are delayed. Since then stardust caps those waits at 30 s in the kubelet ([apps.md](apps.md#background-processes)).
- **The producer noticed nothing**: it only writes to Redis.

**With the node watcher (agent 0.1.8), the same day:** the same test on the `lq2-do` cluster. The watcher marked the shut down node after 42 s and MySQL came back in about 80 s, without losing any of 171 jobs; the most delayed one waited 80 s. Details in [volumes.md](volumes.md#fifth-test-watcher-for-powered-off-nodes-2026-12-07).
