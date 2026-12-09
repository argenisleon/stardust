# Sync monitor

> **[Tested on DigitalOcean](#test) on December 5, 2026**, with a synchronous PostgreSQL replica between New York and Toronto: the alerts for a cut replica, back to normal and lost cluster all arrived. Not tested with clusters: the MySQL checks (tested only with automated tests).

A replica in another cluster ([PostgreSQL](postgresql.md#synchronous-replica-in-another-cluster), [MySQL](mysql.md#replica-in-another-cluster)) only protects the data while it is connected. If it is cut, the primary database goes on alone without saying anything. The monitor alerts **by email**:

| When | Subject |
|---|---|
| A cluster reports that a replica is not in sync | `[stardust] <cluster>: sin sincronía` |
| A cluster stops reporting for 3 minutes (its cloud, its network or the cluster went down) | `[stardust] <cluster>: no responde` |
| Everything is fine again | `[stardust] <cluster>: resuelto` |

One email per incident, not one per minute.

## How it works

> The monitor can also live in a **[witness](witness.md)**: a small machine at a third provider, with open software, instead of Cloudflare. You choose it in the cluster spec with `monitor: { witness: testigo.yaml }`; without that line it is Cloudflare. What runs in the clusters is the same in both cases.

- **Outside the clusters**: a Cloudflare Worker (`stardust-monitor`) with a D1 database. Every minute it checks the last report of each cluster and sends the emails with Email Routing. If it watched from one of the clusters, it would not alert when that one goes down.
- **In each cluster**: a task every minute in the `databases` namespace that finds what to look at by itself and reports it to the Worker:
  - PostgreSQL primary with a replica in another cluster: `sync_state = 'sync'`.
  - PostgreSQL replica: that it is receiving (`streaming`) and that the copied certificate does not expire in less than 15 days. The date is written by the standby's `apply` in the secret (`stardust.dev/expires`); copies made before this version are not checked until it is repeated.
  - MySQL primary with semi-synchronous commits: at least one replica connected.
  - MySQL replica not promoted: that it receives from the primary.
- **Permissions of the task**: read the databases and enter their pods, like the stardust commands. Nothing outside `databases`.
- **Key**: the clusters identify themselves with a key derived from `STARDUST_BACKUP_PASSWORD`, which they all already have. There is no other secret to keep.
- **Cost**: 0. The Worker, D1 and the emails to a verified address fit in the Cloudflare free plan (about 2,900 calls per day per cluster, with a limit of 100,000).

## Set up Cloudflare, once

1. In the domain's zone, **Email Routing** on a subdomain (for example `alertas.ejemplo.com`), so the main domain's email is not touched.
2. In **Email Routing → Destination addresses**, add the address that receives the alerts and open the link Cloudflare sends to it. Without verification, `monitor` refuses.
3. An account API token with **Workers Scripts: Edit**, **D1: Edit** and **Email Routing Addresses: Read**.

| Variable | What |
|---|---|
| `STARDUST_CLOUDFLARE_TOKEN` | The token |
| `STARDUST_CLOUDFLARE_ACCOUNT` | The account id (32 characters) |
| `STARDUST_MONITOR_FROM` | Sender, in the subdomain with Email Routing: `stardust@alertas.ejemplo.com` |
| `STARDUST_MONITOR_TO` | The verified address |

It also needs the `STARDUST_BACKUP_*` variables.

## Commands

| Command | What it does |
|---|---|
| `monitor a.yaml` | Shows what it would do |
| `monitor a.yaml --yes` | Creates or updates the Worker and its database, and installs the task in cluster `a`. Safe to repeat |
| `monitor b.yaml --yes` | The same for `b`: there is a single Worker for all the clusters |
| `monitor a.yaml --remove --yes` | Stops watching `a` (if it is destroyed, without this a "no responde" would be sent) |

To see the last report of each cluster:

```bash
curl -H "authorization: Bearer <clave>" https://stardust-monitor.<subdominio>.workers.dev/status
```

## Limits

- The Worker checks every minute and a cluster is considered lost after 3 minutes without reporting: the alert arrives in about **4 minutes**.
- The monitor alerts, it **does not promote**: deciding whether the other cloud is lost is still up to a person (`failover`).
- If Cloudflare goes down, there are no alerts.
- An incident gets a single email even if what is reported changes; the current detail is in `/status`.

## Test

2026-12-05: A (`mon-a`) in `nyc3` and B (`mon-b`) in `tor1`, each with 1 control plane and 2 `web` `medium` nodes. Database `tienda` in A with 2 instances and its `--sync` replica in B.

| Test | Result |
|---|---|
| Worker alone, with a fictitious cluster | "no responde" and "resuelto" arrived. The first alert took a few minutes longer: a newly created cron takes a while to start |
| `monitor a.yaml --yes` and `monitor b.yaml --yes` | Both reported "in sync" on their first run, 21 and 26 s |
| B's replica turned off (hibernated) | Within a minute A reported "replica mon-b-tienda is not in sync" and B "not receiving from the other cluster"; one email per cluster |
| B's replica turned on | Within a minute, both "resuelto" |
| Certificate check | **Failed**: the image does not ship `openssl`, so it was never checked. Now the date written in the secret is read. With 1 day it alerted; with 60 days, it did not |
| Destroy A (33 s) | B alerted "not receiving" in 40 s; "mon-a: no responde" arrived **3 min 40 s** after A's last report |
| `monitor --remove --yes` on both | The monitor was left with no clusters; A no longer existed and was only removed from the Worker |

## From Claude Code

With the MCP tools `monitor_plan` and `monitor_apply` (with `remove: true` to stop watching), in two steps. Tested through the MCP on December 6, 2026 on DigitalOcean, with a cluster and its standby (`mcpfo-a` in nyc3, `mcpfo-b` in tor1): both reported `ok` a minute after `monitor_apply` and, with `remove: true`, each cluster's task and its row in D1 were deleted. Once, removing the monitor failed with `ECONNRESET` when talking to the Worker; with another `monitor_plan` it worked. Not tested through the MCP: the monitor with a witness and the alerts (they were tested from the command line, above).
