# MySQL

> **Tested on DigitalOcean on December 4, 2026** with a test copy of a Laravel app (web, queue and scheduled tasks). `mysql`, `mysql-create`, `mysql-backup`, `mysql-backups` and `mysql-restore` worked the first time: a 400-row table with UTF-8 text came back with the same checksum. `apps-env` loaded 31 variables into 3 apps and restarted them. Losing the database node was tested on December 7: it came back on another node in 6 min 48 s without losing anything ([below](#losing-the-database-node-2026-12-07)). Recovering from another cluster's dumps was tested on December 8, in the activation of a cold standby ([cold-standby.md](cold-standby.md#test)).

> The standalone commands `mysql`, `mysql-create`, `mysql-replica`, `mysql-promote` and `apps-env` were removed on December 8, 2026: they did what the spec already does, without writing it down in the spec. The tests in this document name them because they were done with them.

An app that needs MySQL has two paths, and on both it gets the same variables:

| | How | When |
|---|---|---|
| **MySQL in the cluster** | The database in `platform.mysql` of the spec, and `database: <name>` in the app | To not depend on a managed service |
| **External MySQL** | Its credentials in the app's secrets file (`secrets-set`, see [Passwords](apps.md#contraseñas)) | One already exists (for example, the one on the previous platform) or you want a managed one |

## MySQL in the cluster

A MySQL 8.4 instance with its disk (`storage`), and a daily dump to Spaces, encrypted before it leaves the cluster.

| What | How it is |
|---|---|
| Its node goes down | The database comes back on another node with its disk: about 80 s if the machine shut down, thanks to the [node watcher](volumenes.md#vigía-de-nodos-apagados) (agent 0.1.8); about 7 minutes if it is still on but does not respond ([tested](#losing-the-database-node-2026-12-07)) |
| The cluster is lost | The last dump is recovered: what changed after it is lost, **up to 24 hours** (or since the last `mysql-backup`). With [hourly dumps](#hourly-dumps), up to 1 hour |
| Encryption | rclone encrypts each dump with a key derived from `STARDUST_BACKUP_PASSWORD`. The bucket key alone cannot read them. Without the password nothing can be recovered |
| Retention | 30 days; old dumps are deleted after a new one is saved. Hourly dumps: see [Hourly dumps](#hourly-dumps) |

To not lose data if the cluster is lost, add a [replica in another cluster](#replica-in-another-cluster). To not have a cut when a node goes down, use a managed MySQL as an external service.

It needs the `STARDUST_BACKUP_*` variables from [postgresql.md](postgresql.md) and the disks (`storage: true` in the `platform` section).

| Command | What it does |
|---|---|
| `platform --yes` or `apply`, with the database in `platform.mysql` of the spec ([plataforma.md](plataforma.md)) | Saves the bucket key and the encryption key in the cluster, and creates the `app` database, the `app` user and its daily dump at 03:45 UTC (or hourly, see [Hourly dumps](#hourly-dumps)) |
| `mysql-backup --name X` | Dump now |
| `mysql-backups [--from-cluster C]` | Lists the dumps, such as `X/20261204t034500z` |
| `mysql-restore --name Y --from X [--at date] [--from-cluster C] --yes` | Creates **another** database with the last dump of `X` before that date. It never writes over the original |

The address and passwords are left in the `X-app` secret of the `databases` namespace, with the same keys as the PostgreSQL databases.

### Hourly dumps

> **Partly tested on DigitalOcean on December 8, 2026** ([cold-standby.md](cold-standby.md#test)): a database with `backups: hourly` got the schedule `45 * * * *`, and its dumps were restored in another cluster. Not tested yet: the cleanup of hourly dumps after 2 days, and changing the schedule of an existing database.

By default a database is dumped every day at 03:45 UTC. A MySQL database in `platform` can take `backups: hourly`:

```yaml
platform:
  storage: true
  mysql: [{ name: sales, size: 5, backups: hourly }]
```

- **Schedule**: hourly dumps run at minute 45 of each hour.
- **Retention**: they are kept 2 days. After that, only those of the 03 and 04 hours stay, like the daily ones, for 30 days.
- **A database that already exists**: `platform_plan` and `platform_apply` (or `apply`) change the schedule of its backup job. Nothing else about the database is touched.
- **What it is for**: a cold standby restored from the dumps ([cold-standby.md](cold-standby.md)), where a daily dump would lose up to a day. It costs more storage in the bucket for those 2 days.

### Bring the data from another database

```bash
mysqldump --single-transaction --routines --triggers --set-gtid-purged=OFF -h <source> -u <user> -p <database> > dump.sql
kubectl -n databases exec -i X-0 -- sh -c 'mysql -u root -p"$MYSQL_ROOT_PASSWORD" app' < dump.sql
```

## Replica in another cluster

**[Tested on DigitalOcean](#test-of-the-replica-in-another-cluster)** on 2026-12-05, between New York and Toronto: when A was destroyed while being written to, no confirmed row was lost. A replica in cluster B receives each change of A's database at once, with MySQL replication in **semi-synchronous** mode. A confirms a commit when B has received it. If B does not respond within 5 s, A goes on alone until B comes back, so its writes do not stop because of B.

| Step | Where | What |
|---|---|---|
| 1 | Specs of A and B | The `pair` section in both, or `standby` in B, with the databases ([standby.md](standby.md)). Port `30306` of A is opened **only** to the IPs of B's nodes |
| 2 | Cluster B | `plan` and `apply`: creates the replica of each database |
| If A is lost | Cluster B | `failover b.yaml --yes` |

What B's `apply` does with each database:

- **On A, without restarting it**: turns on the change identifiers (GTID, through the steps MySQL allows while running), the `clone` and semi-synchronous plugins, and a `stardust_repl` user that only connects over TLS. All with `SET PERSIST`. It also opens port `30306` on its nodes.
- **On B**: creates the database with A's passwords and **clones it** over TLS, verifying A's certificate authority. Then it leaves it read-only and connects it to A. It knows the IPs of all of A's nodes and moves to another if one fails.
- **At the end**: waits for A to count B as a semi-synchronous replica.
- **On promotion**: applies everything B already received, stops following A and accepts writes. **The passwords do not change**, because B is a clone of A: B's apps are not touched.

| Situation | Confirmed data lost if A is lost |
|---|---|
| B connected | None: B already received every confirmed commit |
| B cut off | What was written since the cut. B catches up by itself when it returns; A keeps its log for 30 days |

- **Latency**: each commit adds the round trip between the clouds, as in PostgreSQL (23 ms between New York and Toronto).
- **The first commit after losing B takes 5 s**: it is what A waits before going on alone.
- **GTID with `enforce_gtid_consistency`**: MySQL rejects a few statements that cannot be replicated safely, such as `CREATE TABLE ... SELECT` inside a transaction. Laravel does not use them in its normal migrations.
- **No continuous copy to the bucket**: if A and B are lost at the same time, the daily dump remains.
- **If `apply` is cut off halfway**, repeat it as is: B's database is marked with what comes next (`stardust.dev/replica-of`) and whether it was already cloned (`stardust.dev/cloned`), and it continues from there. `failover` marks it as promoted, and then `apply` refuses to touch it.

### Test of the replica in another cluster

2026-12-05: A in `nyc3` and B in `tor1`, each with 1 control plane and 2 `web` `medium` nodes. MySQL database `tienda` of 2 GiB.

| Test | Result |
|---|---|
| Command with the port closed on A | It refused without changing anything and showed the `inbound` block with B's 3 IPs |
| A's `apply` with `inbound` | Firewall and kube-proxy in the same `apply`; nothing replaced |
| First run | **Failed** twice, from two errors that were fixed: the replication user's password went over 32 characters, and the clone does not carry `gtid_mode` to B |
| Repeat after the failure | It continued from the clone already made, in 29 s |
| From scratch, in one go | It created, cloned and connected. **The final wait failed**: after being left alone, A does not mark semi-synchronous mode as active again until the next commit. Now it waits for B to be connected and up to date |
| Latency per commit | 8.9 ms without waiting for B; **29 ms** waiting for it |
| B turned off | The first commit took 5.0 s; the next ones, 7.9 ms. A did not stop |
| B turned on again | Back to semi-synchronous after 16 s, with the same 652 rows as A |
| Destroy A while a program on B wrote to it | 33 s, with its 3 disks |
| `mysql-promote` on B | 11 s. **0 of the 218 confirmed rows were missing**; it accepts writes with the same passwords |

In the same test, a PostgreSQL replica with `--sync`: **0 of 291 confirmed rows were missing**. After promoting it, the `app` user connected with A's password without changing anything. `postgres-promote` failed to save the full copy because the instances were restarting. Repeated by hand, the copy worked. Now it waits for the database to be ready and retries the copy.

## Give the database to the apps

Put `database: <name>` in the app in the spec: it connects it on every `apps --yes` or `apply` (see [Passwords](apps.md#contraseñas)).

- It adds `DATABASE_URL`, `DB_HOST`, `DB_PORT`, `DB_DATABASE`, `DB_USERNAME` and `DB_PASSWORD`, which win over those in the secrets file. It works with MySQL and PostgreSQL databases in the cluster.
- **For an external service**, do not set `database`: save its credentials in the app's secrets file with `secrets-set` (with the agent, `app_secrets_edit`).

## From Claude Code, with the MCP tools (2026-12-06)

Cluster `mcpdb-do` (1 control node and 1 `web`, `small`, in `nyc3`) with `platform: { storage: true, mysql: [{ name: tienda }] }` and the copies in Cloudflare R2, all through the MCP server as the agent uses it:

| Step | Result |
|---|---|
| One row in `tienda` | `1, antes de la migracion` |
| `database_backup` | "Saved a dump of 'tienda'." |
| `database_backups` | Listed `tienda/20261206t201349z` |
| `database_restore_plan` (to `tienda2`) | Said what it would create and its cost, 1 USD a month, and gave an identifier |
| `database_restore` with other arguments | It refused |
| `database_restore` | `tienda2` had the row |
| `destroy_plan` and `destroy` without saying what to do with the disks | Listed the 2 disks with their cost and refused to delete |
| `destroy` with `volumes: delete` | Deleted the 12 resources and the 2 disks; nothing was left |

PostgreSQL uses the same tools (`engine: postgres`), [tested through the MCP](postgresql.md#desde-claude-code-con-las-herramientas-mcp-2026-12-07) on December 7, 2026.

## Losing the database node (2026-12-07)

Cluster `lq-do` (1 control node and 2 `web`, `small`, in `nyc3`) with MySQL `tienda`, Redis `cola` and the app from [`examples/apps/laravel-queue`](../examples/apps/laravel-queue): a producer that queues one numbered job per second and Laravel's `queue:work`, which saves each one in MySQL. Redis and the apps were moved to the other node beforehand, so the shutdown only touched the database. The MySQL node was shut down from the DigitalOcean API.

| What | Result |
|---|---|
| MySQL back on the other node, with its data | 6 min 48 s |
| Jobs lost | 0 of 753 |
| Most delayed job | 11 min 16 s |
| Retries | 6 jobs needed 2 or 3 attempts |

- **Almost all the time was the disk.** MySQL takes longer than Redis to stop, the node shut down before it released its disk, and Kubernetes only forces it to release at 6 minutes. Redis, which stops in an instant, came back in under a minute in the same situation ([redis.md](redis.md#cambiar-de-nodo-7-de-diciembre-de-2026)).
- **Laravel's worker exits when it loses the database** (it exits with code 0, on purpose) and Kubernetes restarts it with ever longer waits: 6 exits in 6 minutes, and the last wait was 5 minutes. That is why the queue did not move until 4 and a half minutes after MySQL came back. The jobs wait in Redis and are not lost, but they are delayed. Since then stardust limits those waits to 30 s in the kubelet ([apps.md](apps.md#procesos-de-fondo)).
- **The producer noticed nothing**: it only writes to Redis.

**With the node watcher (agent 0.1.8), the same day:** the same test in cluster `lq2-do`. The watcher marked the shut down node at 42 s and MySQL came back in about 80 s, without losing any of 171 jobs; the most delayed one waited 80 s. Details in [volumenes.md](volumenes.md#quinta-prueba-vigía-de-nodos-apagados-2026-12-07).
