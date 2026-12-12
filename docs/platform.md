# Platform: everything with a single `apply`

> **Tested on DigitalOcean on December 4, 2026:** one `apply` created 3 machines, the disks, a MySQL, a 2-instance PostgreSQL and 2 apps connected to them (one with encrypted secrets) in **12 minutes**; most of it is installing the PostgreSQL operator and its first backup (the time of each step, measured on December 7, is in [the steps of `apply`](#tested-on-digitalocean-on-december-7-2026)). Repeating `platform --yes` took 12 s and changed nothing. Removing the PostgreSQL from the spec kept it, with a warning.

The `platform` section of `stardust.yaml` says what the cluster needs besides the machines. `apply` installs it in this order: **machines → disks → MySQL → PostgreSQL → Redis → Convex → apps**. `plan` shows that order as a numbered list of steps, and `apply` says at the end how long each one took ([the steps](#the-steps-of-apply)).

```yaml
platform:
  storage: true                      # DigitalOcean disks; the databases need them
  mysql:
    - { name: tienda, size: 20 }     # GiB of disk
  postgres:
    - { name: blog, size: 10, instances: 2 }   # GiB of each instance
  redis:
    - { name: cola, memory: 256Mi }  # for queues; size: GiB of disk, 1 by default

apps:
  - name: web
    image: ghcr.io/su-usuario/tienda
    port: 80
    secrets: secrets/tienda.env      # encrypted variables, see apps.md
    database: tienda                 # gets DB_HOST, DB_PASSWORD, DATABASE_URL...
    redis: cola                      # gets REDIS_URL, REDIS_HOST, REDIS_PORT, REDIS_PASSWORD
```

With the repository and two passwords (`STARDUST_SECRETS_PASSWORD` and `STARDUST_BACKUP_PASSWORD`), the same cluster can be brought up at any time:

```bash
bun run cli -- plan  stardust.yaml               # says what it will install, and fails right away if a variable is missing
bun run cli -- apply stardust.yaml --plan-id <id>
```

| Piece | Needs | Detail |
|---|---|---|
| `storage` | `STARDUST_CSI_TOKEN` | [volumes.md](volumes.md). On DigitalOcean, Vultr, Google Cloud and AWS (not tested there yet) |
| `mysql` | `storage`, `STARDUST_BACKUP_*` | One instance and an encrypted daily dump; [mysql.md](mysql.md) |
| `postgres` | `storage`, `STARDUST_BACKUP_*` | Replicas on other nodes and continuous backup; [postgresql.md](postgresql.md) |
| `redis` | `storage` | A Valkey instance kept on its disk, without backups; [redis.md](redis.md) |
| `convex` | `storage`, a `postgres` of the platform | A self-hosted Convex backend and its dashboard, data in that PostgreSQL; [convex.md](convex.md) |
| `telemetry` | A witness with `telemetry`, `STARDUST_BACKUP_PASSWORD` | Sends the metrics of nodes, pods and databases to the witness, which stores them and shows them in Grafana; [telemetry.md](telemetry.md). It is installed after the databases, to give an exporter to each MySQL and Redis |

## The steps of `apply`

After the machines, `apply` does a list of steps inside the cluster. `plan` shows it numbered before approval, and it is the same one `apply` runs; `platform` without `--yes` shows those of the platform. For the example above, without a domain on the app:

```text
After the machines, apply does these steps inside the cluster, several at once when they do not need each other, and says how long each took:
  1. Volumes on DigitalOcean disks
  2. MySQL: what its databases share, with where their backups go (after 1)
  3. MySQL 'tienda' (20 GiB) (after 2, 1)
  4. cert-manager, for the certificates PostgreSQL uses inside the cluster
  5. CloudNativePG, the PostgreSQL operator (after 4)
  6. The backups plugin of PostgreSQL (after 5)
  7. PostgreSQL 'blog' (2 x 10 GiB) (after 6, 1)
  8. Redis 'cola' (256Mi of memory, 1 GiB of disk) (after 1)
  9. No telemetry: taken out, if the cluster had it (after 3, 7, 8)
  10. Check that the images of the apps exist and their secret variables can be read (after 3, 8, 4)
  11. Apps: web (after 10, 3, 8, 4)
```

Each step declares which ones it needs before it (the disks before any database; cert-manager, the operator and the backups plugin before a PostgreSQL; the databases an app uses before the app) and does not finish until what it installs is ready. Since December 8, 2026, those that do not need each other **run at the same time**, up to 4: cert-manager and the PostgreSQL operator while the disks are installed, MySQL and Redis at the same time as PostgreSQL, and Traefik while the databases are created. `plan` says after which ones each goes.

At the end, `apply` writes `Time of each step:` with how long each step took and the total. If a step fails, the ones that need it do not start; the others continue. `apply` says which ones failed, why and which were not done, and the machines stay created. Fix the cause and repeat `platform --yes` and then `apps --yes`; each step skips what is already there.

### Tested on DigitalOcean on December 7, 2026

A new cluster in `nyc3`: 1 control node and 2 workers (`small`), a load balancer, disks, a MySQL, a 2-instance PostgreSQL, a Redis and 2 apps, one with a domain. The complete `apply` took **16 min 31 s**: 8 min 11 s the machines and 8 min 20 s the steps inside the cluster. Everything came up: 3 `Ready` nodes, the three databases, Traefik and the apps with their replicas.

| Step | Time |
|---|---|
| Disks | 31 s |
| MySQL: what its databases share | 7 s |
| MySQL `tienda` | 1 min 1 s |
| cert-manager | 1 min 27 s |
| CloudNativePG | 40 s |
| PostgreSQL backups plugin | 47 s |
| PostgreSQL `blog` (2 instances, with its first backup) | 2 min 27 s |
| Redis `cola` | 23 s |
| Telemetry (there was none: nothing to remove) | 1 s |
| Traefik, cert-manager and the Let's Encrypt issuer | 19 s |
| Apps `hello` and `worker` | 37 s |

What it showed:

- **PostgreSQL is half of what happens inside:** 5 min 21 s between cert-manager, the operator, the plugin and the database. MySQL, 1 min 8 s.
- **Of the machines, the slowest part is uploading the Talos image to the account: 4 min 39 s**, and it is uploaded again with each cluster. The load balancer took 2 min 22 s and the machines 32 s.
- **A step that fails.** A second `apply` with an image that does not exist (`plan` with no changes on the machines) repeated the platform steps in 31 s without changing anything, and stopped at the apps check: it said the cause (`... does not exist yet. Push it first.`), the step that failed and the two that were not done (Traefik and the apps). The apps that were already running continued as before.
- `destroy --delete-volumes` deleted the 15 resources and the 4 disks; nothing was left in the account.

**A failure in a platform step, on December 8, 2026.** An `apply` lost its connection to the cluster while creating the PostgreSQL: it said the step that failed and the five that were not done. `platform --yes` repeated in 29 s, skipped what was already done and created the Redis; `apps --yes` deployed the apps in 34 s. It found that the database had been left without its first backup and that repeating did not make it: now `platform` makes it when an existing database has no complete backup, and says so (51 s in the test).

Not tested: the steps on Vultr and Google Cloud, a standby and the traffic, and telemetry as a step.

### Steps at the same time, on December 8, 2026

The same cluster (`nyc3`, 1 control node and 2 `small` workers, a load balancer, disks, MySQL, 2-instance PostgreSQL, Redis and 2 apps, one with a domain), without a cache.

| | One at a time (December 7) | At the same time |
|---|---|---|
| Inside the cluster | 8 min 20 s | **3 min 52 s** |
| Complete `apply` | 16 min 31 s | **10 min 4 s** |

Now the longest path is the PostgreSQL one: cert-manager (30 s), the operator (21 s), the plugin (20 s) and the database with its first backup (2 min 21 s). Everything else fits beside it.

We also tried not waiting for the first complete backup of a new database: the backup took only **11 s** (most of the step is creating the database with its 2 instances) and the total inside the cluster went down from 3 min 52 s to 3 min 36 s. It is not worth leaving the database without a restorable backup: it was discarded and `apply` still waits for it.

The first attempt found two failures that the tests did not see, now fixed:

- **Two steps created the databases' namespace at the same time** and one failed with `AlreadyExists`: `kubectl apply` reads and then creates. Now an `apply` that collides like this is repeated.
- **The apps check reads whether their databases exist**, so it goes after them; Traefik does not, and it is installed meanwhile.

`destroy` deleted the 15 resources and the 4 disks; nothing was left.

In the code there are two layers: `src/steps.ts` orders and runs steps without knowing anything about clusters, and `src/cluster-steps.ts` turns a spec into the steps inside the cluster. That second layer is the one another tool (Pulumi, for example) could replace some day; what is done on request (`rollout`, backups, restores, `failover`, autoscaling, the witness, `destroy`) stays outside it.

## Rules

- **Each step can be repeated.** What is already there is left as it is: an existing database keeps its data and its disk, even if its `size` changes. Two things do follow the spec: a Redis's memory and a **PostgreSQL's instances** ([postgresql.md](postgresql.md#changing-the-instances)).
- **`platform` and `apps` leave their section in the applied spec**, the one the next `plan` and a standby cluster compare. Before, only a complete `apply` did that.
- **A database is never deleted by editing the file.** If a database in the cluster is no longer in `platform`, `apply` keeps it and says so. It is deleted by hand.
- **If the platform fails, the apps are not deployed**, since they might depend on it. The machines do stay created. Fix the problem and run `platform --yes` and then `apps --yes`.
- A name cannot be repeated among MySQL, PostgreSQL, Redis and Convex: they live in the same namespace, with a service named after them.
- `cost` includes the disks of the databases, of Redis and of Convex (0.10 USD per GiB a month). It does not include what the backups take up in the bucket.

## Without `apply`

`platform --yes` installs only what is missing from the section, on a cluster that already exists. The separate commands (`storage`, `mysql-create`, `postgres-create`...) were removed on December 8, 2026: they did the same without leaving it written in the spec.
