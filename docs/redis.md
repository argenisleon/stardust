# Redis: queues and caches inside the cluster

> **Tested on DigitalOcean on December 6 and 7, 2026**; see "Tested" at the end.

For apps that need a queue (Laravel, Sidekiq, BullMQ, Celery…) or a cache. stardust installs **Valkey**, which speaks the same protocol as Redis and has a BSD license: Redis clients work unchanged.

```yaml
platform:
  storage: true                       # Redis's disk
  redis:
    - { name: cola, memory: 256Mi }   # size: GiB of disk, 1 by default

apps:
  - name: web
    image: ghcr.io/su-usuario/tienda
    port: 80
    redis: cola
  - name: worker                      # no port: runs in the background
    image: ghcr.io/su-usuario/tienda
    command: [php, artisan, queue:work]
    redis: cola
```

Each app with `redis:` gets `REDIS_URL`, `REDIS_HOST`, `REDIS_PORT` and `REDIS_PASSWORD`, along with its other secret variables. It can only be reached from inside the cluster.

## How it works

- **One instance, with its own disk.** Every write goes to a file on the disk (AOF), which is flushed every second: a restart or a node change keeps the jobs. If its node shuts down, Redis comes back on another node with all the written jobs: in under a minute if it was stopped before the node went down, and in a minute and a half if the node went down first, because the [node watcher](volumes.md#watcher-for-powered-off-nodes) releases its disk when it sees the machine is off (tested with [MySQL](mysql.md#losing-the-databases-node-2026-12-07); without the watcher it took 6 or 7 minutes). Meanwhile the apps cannot enqueue: they must retry the connection. If the node hangs without shutting down, Kubernetes does not move Redis until the machine comes back or is deleted (not tested).
- **It never discards data to make room** (`maxmemory-policy noeviction`). A queue that loses keys loses jobs. When memory is full, it rejects new writes with `OOM command not allowed`, and the app sees the error when it enqueues.
- **`memory`** is the container's memory. Data can use 75% of it; the rest is left for rewriting its file and for connections. Size it for the jobs that can pile up if the workers stop.
- **No backups.** What a queue holds is meant to be processed, not kept. If you use it for data that matters, store that data in a database.
- **It is not copied to a standby cluster** ([standby.md](standby.md)). The standby sets up its own Redis in its `platform`, which starts empty. If there is a failover, the jobs that were waiting in the primary's queue are lost.

## Changing the memory

Change `memory` in the spec and run `platform --yes`, or `platform_plan` and `platform_apply` from the agent. Redis restarts for a few seconds with the new memory, the same password and its jobs. The disk (`size`) does not change once created.

## Laravel

```dotenv
QUEUE_CONNECTION=redis     # older apps read QUEUE_DRIVER
REDIS_CLIENT=predis        # or phpredis, if the image has the redis extension
CACHE_DRIVER=redis         # optional
```

Those variables go in the app's secrets file ([apps.md](apps.md#passwords)). stardust sets `REDIS_HOST`, `REDIS_PORT` and `REDIS_PASSWORD`.

**Do you need Redis?** Laravel can also keep the queue in the database (`QUEUE_CONNECTION=database`, with its `jobs` migration). For a few jobs per minute that is enough and adds nothing to the cluster.

## Tested

On DigitalOcean (nyc3), on December 6, 2026, with 1 control node and 1 worker node `s-2vcpu-4gb`:

- **Create:** `platform --yes` installed the volumes and the `cola` Redis in **28 s**. The first test found a bug: with Redis as the only piece of the platform, the `databases` namespace was not created; it is fixed now.
- **Apps:** a background app received the four variables, authenticated with `REDIS_URL` and enqueued a job every 5 s.
- **Restart:** when the Redis pod was deleted, it came back in **6 s** with the same 14 jobs.
- **Memory:** from 128Mi to 256Mi with `platform_plan`/`platform_apply` (the MCP tools) in **10 s**. It kept the password and the jobs. Repeating `platform --yes` answered "already there" without restarting it.
- **Full:** writing past 192 MB of data, Redis answered `OOM command not allowed`, both to the script and to the app that was enqueueing. It deleted no jobs and the container did not restart.
- **Destroy:** `destroy --delete-volumes` deleted the 12 pieces and Redis's disk.

### Changing nodes (December 7, 2026)

On DigitalOcean (nyc3), with 1 control node and 2 worker nodes `s-2vcpu-4gb`, agent 0.1.7, and an app that enqueued one job per second (each job holding its time in milliseconds). The cluster was created in 5 min 18 s.

| What | Redis not accepting jobs | Jobs lost |
|---|---|---|
| Shut down its node from the DigitalOcean API (`power_off`) | 53.5 s, until it came back on the other node with its disk | 0: the last job before the shutdown was still in the list |
| Shut down its new node with `talosctl shutdown --force` | 45.8 s | 0 |

- **Both shutdowns were orderly.** Talos receives the shutdown from DigitalOcean and the kubelet stops the pods before going down, even with `--force` (which only skips the drain). That is why Kubernetes recreates Redis right away and the disk is released without waiting. A node that hangs without shutting down, or that loses its network, could not be provoked: DigitalOcean firewalls do not filter the private network and Talos does not let you stop the kubelet. That case is still not tested.
- **The app that was enqueueing restarted 3 times** while Redis was not answering, because it exited on the first connection error, and it carried on by itself when Redis came back. An app that retries does not restart.
- **The nodes powered on again** came back `Ready` in 25 to 70 s. The pods that died with their node stay listed as `Error`; they do not count for their app.

### A real Laravel worker (December 7, 2026)

With the app in [`examples/apps/laravel-queue`](../examples/apps/laravel-queue) (Laravel 12 and `predis`), in the cluster of the [MySQL](mysql.md#losing-the-databases-node-2026-12-07) test: `php artisan migrate --force` ran against the platform's database, and `queue:work` processed each job in about 10 ms, with the `REDIS_*` and `DB_*` variables that stardust sets and only `QUEUE_CONNECTION=redis` and `REDIS_CLIENT=predis` added. When Redis was moved to another node, the producer could not enqueue for 5 s and `predis` reconnected by itself.

Not tested: a node that hangs without shutting down, and a standby cluster with its own Redis.
