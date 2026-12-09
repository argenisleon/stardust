# Cold standby

> **Not tested in a real cloud yet.** The automatic tests cover the spec, the steps of an activation, reading the age of the backups, and the hourly MySQL dumps. What has been tested in real clouds is each piece on its own: restoring PostgreSQL from another cluster's backups ([postgresql.md](postgresql.md)), creating clusters on DigitalOcean and Vultr, and the witness DNS switching after a failover ([standby.md](standby.md)). Restoring MySQL from another cluster's dumps is not tested ([mysql.md](mysql.md)).

A cold standby is a cluster in another cloud that **does not exist until you need it**. While the main cluster works, all that exists is the standby's spec file and the main cluster's backups, which are already in a bucket outside its cloud. Nothing extra is paid. When the main cluster is lost, a single command creates the standby, restores the databases from the newest backups, starts the apps and sends the visitors to it.

A [warm standby](standby.md) is the other choice. It runs all the time with copies of the databases kept in sync, so it costs a second cluster, but a failover takes about 3 minutes and loses nothing.

| | Warm standby (`standby`, `pair`) | Cold standby (`standby: { cold: true }`) |
|---|---|---|
| Cost while it waits | A whole second cluster | Nothing beyond the backups bucket, which the main cluster pays anyway |
| Time until it serves | About 3 minutes | 15 to 30 minutes or more: the machines are created, then the backups are loaded |
| Data lost when the main cluster is gone | None that was committed | PostgreSQL: up to about 1 minute. MySQL: up to the last dump (a day, or an hour with `backups: hourly`) |
| Data lost when the main cluster still answers | None | None: its apps are stopped and a last backup is saved first |

## The spec

```yaml
# b.yaml, next to a.yaml
name: shop-b
provider: vultr
region: ewr
# ... pools with loadBalancer 443 -> 30443, like the main cluster
platform:
  storage: true              # disks for the restored databases
standby:
  of: a.yaml                 # the main cluster's spec
  databases: [shop, sales]   # PostgreSQL or MySQL of its platform
  cold: true
  traffic: { witness: [witness.yaml, witness2.yaml] }   # optional; Cloudflare is not supported here
apps:                        # the same apps as the main cluster, with the same domains
  - { name: web, image: ghcr.io/acme/shop:main, port: 8080, domain: shop.example.com, healthcheck: /up, database: shop }
  - { name: queue, image: ghcr.io/acme/shop:main, command: [php, artisan, queue:work], database: shop }
```

On the main cluster, dump MySQL every hour so a cold standby loses an hour at most instead of a day:

```yaml
# a.yaml
platform:
  storage: true
  postgres: [{ name: shop, size: 10 }]
  mysql: [{ name: sales, size: 5, backups: hourly }]
```

`backups: hourly` dumps at minute 45 of each hour. Hourly dumps are kept for 2 days. After that, only the dumps of the 03:00 and 04:00 hours are kept, like the daily ones, for 30 days. On a database that already exists, `platform_plan`/`platform_apply` (or `apply`) changes its schedule. PostgreSQL needs nothing: it already saves each change within a minute.

## What must be true before you need it

1. **The bucket is outside the main cluster's cloud.** If the main cluster is on DigitalOcean and its backups are in DigitalOcean Spaces, losing DigitalOcean loses both. Use Cloudflare R2, for example (`cloudflare_setup`).
2. **The standby's credentials are saved** (`credentials` with `b.yaml`): the token of its provider, and the **same** `STARDUST_BACKUP_*` values as the main cluster, which are the same bucket, keys and password. `check` with `b.yaml` tries them.
3. **The backups are there.** `standby_ready` (`stardust standby-ready b.yaml`) reads the bucket with those keys and says how old the newest backup of each database is. It only reads. Run it after setting up, and now and then.
4. **With `traffic: { witness }`**, the witnesses must answer the domains before you need them. `standby_ready` with `setDns: true` (`--set-dns`) makes them answer with the main cluster's address. Then delegate the zone to them once, as [witness.md](witness.md#dns-en-los-testigos) says. An activation only changes the address they answer. Run it again if the main cluster's load balancer changes address. Without `traffic`, an activation prints the address to point the domains at, and you change the DNS yourself.
5. **Deploy from the same folder.** The main cluster's state on this computer is how an activation asks whether it still answers and stops its apps.

## Activating

`plan` refuses a cold standby, so it is never created by mistake. Use the activation commands instead:

- From the agent: `activate_plan` with `b.yaml`, then `activate` with the plan id, after you approve it.
- From the command line: `stardust plan b.yaml --activate`, then `stardust apply b.yaml --plan-id <id>`.

The plan shows the machines, the monthly cost from then on, how old each backup is, and these steps:

1. **If the main cluster answers**, stop its apps and save a last backup of each database, so nothing is lost. If it does not answer, go on with what the bucket has.
2. **Restore** each database from the newest backup of the main cluster. PostgreSQL replays every change in the bucket, so it is up to about a minute old. MySQL loads the newest dump.
3. **Start every app**, including the queues and schedulers that a warm standby keeps stopped.
4. **Send the visitors here.** With witnesses, every domain points only at this cluster, even if the main one comes back. If the main cluster answered, its certificates are copied first. Otherwise cert-manager asks for new ones once the DNS points here, so HTTPS works a few minutes later.

There is no undo. From then on, the main cluster's databases must not be used again.

**If a step fails**, the machines exist and are billing. Fix what it says and run `activate_plan` and `activate` again. Databases already restored are left as they are. A database whose restore was cut off is refused: the message says how to delete it so it is restored from the start.

## Afterwards

`activate` ends with the change to make in `b.yaml`: take out the `standby` section and put the databases in `platform` (MySQL keeps `backups: hourly` if it had it). Until then, `plan` refuses this spec and says so. After that change, `b.yaml` is an ordinary main cluster.

To be protected again, destroy the old main cluster once it answers, since its databases are out of date. Then make a new standby of `b.yaml` in another cloud, cold or warm.

## Limits

- **Cloudflare Load Balancing is not supported.** It needs both clusters to exist. Use the witnesses' DNS, or no `traffic` and change the DNS yourself.
- **A Redis is not restored.** It starts empty, so queued jobs are lost ([redis.md](redis.md)).
- **No automatic drill yet.** `standby_ready` checks the backups, but nothing yet activates a copy on a schedule to prove the whole path works. It is in `TODO.md`.
- **The time it takes** depends on the provider and the size of the backups. The machines take about 5 to 16 minutes (see [cache.md](cache.md): a cache in the account makes it faster), and each database takes as long as loading its data.
