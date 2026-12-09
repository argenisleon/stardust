# Witness

> **[Tested on DigitalOcean](#test) on December 6, 2026**, with the witness in San Francisco and a cluster in New York: test alert, "not responding" and "resolved" through ntfy, and replacing the machine without touching the cluster. Not tested on a cloud: Hetzner, Vultr, Google Cloud (new, only with automated tests and `tofu validate`) and email over SMTP (tested only with automated tests). The alerts for a replica that is not in sync were tested on December 7 with MySQL between DigitalOcean and Vultr ([standby.md](standby.md#with-mysql-and-the-witnesss-alerts)).

The [monitor](monitor.md) can live in Cloudflare or in a **witness**: a small machine on a provider different from the clusters', which is also open-source software from end to end. The clusters report to it every minute and it sends the alerts. The rules are the same as in Cloudflare (one alert per incident, another when it ends, "not responding" after 3 minutes without a signal).

Why on a third provider? If each cluster watched the other, there would be no way to tell a down cluster from a network cut between them, and if both went down nobody would alert. The witness sees them from outside.

## How it works

- **One machine**: the smallest one of the provider, with Debian 13, that only accepts connections on port 443. It has no SSH open.
- **A fixed address**: the provider's reserved IP. If the machine is replaced (when the server or its settings change), the address stays and the clusters need no changes.
- **Its own certificate**: OpenTofu generates it for that address, valid for 10 years. Each cluster receives that certificate and trusts only it. No domain or external authority is needed.
- **The server**: a file for [Bun](https://bun.sh) (a fixed version, checked against its published checksum) that stores the reports in SQLite. It runs as a user systemd creates for it, which can only write to its folder.
- **Automatic security updates** from Debian (unattended-upgrades).

| Provider | Machine | Fixed address | Approx. total per month |
|---|---|---|---|
| Hetzner | cx23 | Primary IPv4, 0.50 € | 6.49 € |
| Vultr | vc2-1c-1gb, 5 USD | Reserved IP, 3 USD | 8 USD |
| DigitalOcean | s-1vcpu-1gb, 6 USD | Reserved IP, free while assigned | 6 USD |
| Google Cloud | e2-small, 12.23 USD in us-central1 (plus a 10 GiB boot disk, 1 USD) | Static IPv4 in use, 3.65 USD | 16.88 USD |

With [telemetry](telemetry.md) the machine is bigger and has a volume: see the prices there. Telemetry is on DigitalOcean, Vultr and Google Cloud; not on Hetzner, because its machines accept at most 32 KiB of boot data and the witness with telemetry needs about 54 KiB.

**Where to put it:** on a provider that none of the clusters it watches use, and that goes for the metrics witness too. If it shares a cloud with the primary cluster, an outage of that cloud takes down the cluster, its metrics and the alerts at the same time.

### On Google Cloud

The Google Cloud witness (`provider: gcp`) has its own network and subnet (`stardust-witness-<name>`), so it shares nothing with the project's clusters and the rules of the `default` network (which open SSH to everyone) do not reach it. The network lets in only what its rules allow (443, and 53 with `dns`) and lets everything out. The machine has no service account: it calls no Google API.

Google Cloud's Debian images do not ship cloud-init: the Google agent runs the startup script from the metadata (`startup-script`). So, on Google Cloud, stardust gives the same startup as a script: it writes the same files, installs the same packages and runs the same commands as the cloud-config of the other providers, in its own systemd unit (so an agent update does not cut it off), and leaves a marker when it finishes so it does not repeat on every reboot. Changing the script replaces the machine, like changing the user data on the other providers. The settings and the certificate key go in that script, so anyone with permission to see the machine in the project can read them: a project just for the witness avoids that.

Region: one from the catalog (`us-central1`, `us-east1`, `europe-west1`, `europe-west3`, `southamerica-east1`); the zone is the first one of the region, as with the clusters. Credentials: `GOOGLE_CREDENTIALS` (the JSON key of a service account with the roles `requirements` gives) and `GOOGLE_PROJECT`. `gcp_setup` does not take a witness spec yet: the account is created by hand ([tokens.md](tokens.md#witness)), and the Compute Engine API must be enabled in the project.

## Alerts

By email, by [ntfy](https://ntfy.sh) (phone notifications) or by both. If one fails, it is enough that the other arrives. If neither arrives, the witness tries again every minute.

| Variable | What for |
|---|---|
| `STARDUST_BACKUP_PASSWORD` | The key the clusters report with, the same one they already have. Required. |
| `STARDUST_SMTP_URL` | Email: `smtps://usuario:contraseña@host:465` (SMTP with TLS; user and password URL-encoded). For example, the SMTP credentials of Amazon SES. |
| `STARDUST_MONITOR_FROM`, `STARDUST_MONITOR_TO` | Sender and recipient of the email. |
| `STARDUST_NTFY_URL` | ntfy: the address of a topic, like `https://ntfy.sh/un-nombre-dificil-de-adivinar`. On ntfy.sh anyone who knows the name can read the topic. |

The witness provider's token needs, on DigitalOcean, the `reserved_ip` permission, which the clusters' token does not have. These values are read when planning and travel to the machine without being written to `main.tf.json`. They do stay in the plan and in the OpenTofu state (`.stardust/witness-<name>/`), like the clusters' secrets.

## Usage

A file for the witness, next to the cluster specs:

```yaml
# testigo.yaml
witness:
  name: testigo
  provider: hetzner     # hetzner, vultr, digitalocean or gcp; different from the clusters'
  region: fsn1
```

```sh
stardust requirements testigo.yaml                 # which credentials it needs, with which permissions
stardust check testigo.yaml                        # tests them by only reading, creating nothing
stardust witness testigo.yaml                      # plan: what it creates and how much it costs
stardust witness testigo.yaml --plan-id <id>       # creates it and waits for it to respond (about 3-5 minutes)
stardust witness testigo.yaml --test               # sends a test alert on each channel
```

On Vultr, `stardust vultr-setup testigo.yaml` creates the witness's user and key, with only its permissions, instead of doing it by hand in the panel. For that the spec carries `adminCidrs: ["<your address>/32"]`: a new Vultr user allows no address ([tokens.md](tokens.md#let-stardust-create-the-vultr-users)).

And in each cluster's spec:

```yaml
monitor: { witness: testigo.yaml }
```

```sh
stardust monitor a.yaml --yes
stardust monitor b.yaml --yes
```

To change the settings (another email, add ntfy), repeat the plan and the `--plan-id`: the machine is replaced and for about 3 minutes nobody is watching. The clusters keep reporting to the same address.

To stop watching a cluster: `stardust monitor a.yaml --remove --yes`. To delete the witness: `stardust witness testigo.yaml --remove --yes`. It leaves nothing in the account: on DigitalOcean the machine carries no tags, which would outlive the witness. Until 2026-12-06 it carried `stardust-witness`; if it is left empty in the account, you can delete it by hand. On a witness created before, the next plan removes the tag; the DigitalOcean provider changes it without recreating the machine, but check that the plan says `update` and not `replace` (this has not been tested).

## DNS on the witnesses

> **[Tested on DigitalOcean](#dns-test) on December 6, 2026** with one witness, and [with two](#test-with-two-witnesses) on December 7. Not tested: Hetzner and Vultr.

The open alternative to Cloudflare's load balancer for a [standby cluster](standby.md): the witnesses answer the DNS of the apps' domains.

- **How:** [PowerDNS](https://www.powerdns.com) on each witness, with one Lua record per domain. It gives the IP of A's load balancer while A answers 200 to the app's `healthcheck` over HTTPS, and B's when it does not. Each witness checks on its own every 5 seconds, and a cluster is considered down after 2 failures in a row.
- **TTL of 30 seconds:** the change takes that long plus whatever some resolvers keep. Visitors reach the clusters directly, so their IPs are public and there is no DDoS protection.
- **Certificates:** B must already have a valid certificate when it receives visitors, and also to pass the HTTPS check. That is why B's `apply` copies the domains' certificates from A. cert-manager on B accepts them until their renewal date, and every `apply` copies them again: it is a good idea to apply B once a month (the same as the PostgreSQL certificate asks for).
- **Security:** the zone only changes with an admin key that comes from `STARDUST_BACKUP_PASSWORD`, different from the clusters'. The witness's server receives the described records (name, IP, path) and writes the Lua itself, after validating each value. Nobody can put code into PowerDNS. Its API only listens inside the machine.

### Usage

In each witness's spec, the delegated zone and the witness's name as the name server (outside the zone):

```yaml
witness:
  name: testigo
  provider: hetzner
  region: fsn1
  dns:
    zone: apps.ejemplo.com          # the apps' domains go inside: tienda.apps.ejemplo.com
    nameserver: ns-testigo.ejemplo.com
```

In B's spec:

```yaml
standby:
  of: a.yaml
  databases: [tienda]
  traffic: { witness: [testigo.yaml, testigo2.yaml] }   # two witnesses on different providers
```

B's `apply` says what to put, once, in the DNS of the zone above (where `ejemplo.com` is managed today):

```
apps.ejemplo.com NS ns-testigo.ejemplo.com
apps.ejemplo.com NS ns-testigo2.ejemplo.com
ns-testigo.ejemplo.com A <witness IP>
ns-testigo2.ejemplo.com A <second witness IP>
```

With a single witness it works, but if that witness goes down, the domains stop resolving: the site goes down even though A and B are fine. That is why two are recommended, on providers different from each other and from the clusters'.

**If a witness is down when the zone changes** (in a `failover`, for example), it does not receive it, and when it comes back it would answer the old one: with A back, it would send part of the visitors to A. To avoid that, each zone carries a version number (`serial`), higher than that of any witness that answers, and the list of witnesses. Each witness asks the others every minute, and at startup, and takes a zone with a higher number. `failover` and `apply` say which witness did not receive it. Witnesses created before December 7, 2026 do not do this: you have to apply their spec again, which replaces the machine and keeps the IP. No name server runs on the clusters: Talos uses port 53 on the nodes with its own DNS, and the DigitalOcean and Hetzner load balancers do not receive UDP.

## Limits

- **The witness is a single machine.** If it goes down, traffic and databases carry on the same, but nobody alerts. For now nothing watches the witness.
- **Replacing the machine loses the list of clusters.** It is filled in again with each cluster's next report, but a cluster that was already down at that moment does not appear until it comes back.
- **Metrics are separate.** With `telemetry` in its spec, the witness also stores the clusters' metrics and shows them in Grafana: [telemetry.md](telemetry.md).
- **It only watches what the clusters report.** It does not yet check from outside that the apps respond.
- **It decides nothing.** It alerts, but it does not do the failover. That is still `stardust failover`.

## Test

On DigitalOcean, on December 5 and 6, 2026: witness `prueba` in sfo3 and cluster `wt-a` in nyc3 (1 small control plane and 1 small node, 1-instance PostgreSQL), alerts through ntfy.

| Step | Result |
|---|---|
| Creating the witness | It responded 2 min 7 s after `--plan-id` (OpenTofu, cloud-init, Bun and the service). |
| `--test` | The alert reached ntfy. |
| `stardust monitor wt-a.yaml --yes` | The cluster's job reported to the witness with `--cacert` (its own certificate, for the reserved IP). |
| Suspending the cluster's job | "not responding" arrived 3 min 51 s after the last report. |
| Resuming it | "resolved" within a minute. |
| Changing a setting (another ntfy topic) | The machine was replaced in 2 min 44 s. The IP and the certificate stayed and the cluster kept reporting unchanged. |
| Deleting | Witness and cluster destroyed. |

What the test found, already fixed:

- DigitalOcean no longer offers Debian 12: the witness uses Debian 13 on the three providers.
- The DigitalOcean token needs the `reserved_ip` permission (create, read, update, delete), which the clusters do not use.

## DNS test

On DigitalOcean, on December 6, 2026: cluster `dns-a` in nyc3, its standby `dns-b` in tor1 (PostgreSQL in sync) and the witness `dns-prueba` in sfo3, with the zone `stardust-prueba.example.com` delegated to it from Cloudflare.

| Step | Result |
|---|---|
| PowerDNS on the witness | LMDB, API and port 53 fine. `ifurlup` **does not verify** the TLS certificate; it moves to the second group when the first fails, and the old records are deleted. |
| Stopping A's app | The witness answered with B in about 6 s; 1.1.1.1 and 8.8.8.8, in 30 s or less. B served HTTPS with the certificate copied from A. |
| Starting it again | The DNS went back to A in 24 s or less. |
| `failover b.yaml --yes` | 72 s: it stopped A's apps, promoted PostgreSQL (all 100 rows, and it accepts writes) and left the DNS only on B, even though A's app responded. |
| Deleting | All three destroyed, and the Cloudflare test records deleted. |

What the test found:

- PostgreSQL with 2 instances needs 2 nodes: each instance goes on a different one.
- Two `apply` at the same time on the same computer ran out of memory and left the state lock taken. They are applied one at a time.

## Test with two witnesses

On DigitalOcean, on December 7, 2026: the witnesses `dns-prueba` in sfo3 and `dns-prueba2` in ams3, with the zone `stardust-prueba.example.com` delegated to both from Cloudflare. No clusters: the zones were sent with stardust's code (`trafficFor(...).switch`), with documentation addresses (192.0.2.1 for A and 192.0.2.2 for B).

| Step | Result |
|---|---|
| Creating both | 2 min 8 s and 2 min 49 s. |
| Zone to A | Both witnesses, 1.1.1.1, 8.8.8.8 and Cloudflare's and Google's DNS over HTTPS answered A. |
| Powering off witness 2 | 36 of 36 queries to 1.1.1.1, 8.8.8.8 and 9.9.9.9, over 2 minutes, answered fine with the other one. |
| Zone to B with witness 2 off | Witness 1 took it, and stardust warned that 2 did not. |
| Powering on witness 2 | It answered after 39 s, and already with B: it took it from witness 1. Checking every 2 s, it never answered the old zone. |
| Deleting | Both witnesses and the 4 Cloudflare records. The second one's fixed IP took less than a minute to disappear from the account, after OpenTofu considered it deleted. |

What was changed because of this test, before running it: the zone's version number and the query between witnesses (above).

## From Claude Code

The witness's token is saved like a cluster's: `requirements`, `credentials` and `check` accept its spec (it starts with `witness:`), and save it encrypted in `~/.stardust/credentials/witness-<name>.enc`; so does `credentials-set` on the command line. The MCP tools are `witness_plan` and `witness_apply` (with plan and cost), `witness_test` and `witness_remove_plan`/`witness_remove`. Tested on 2026-12-06 through the MCP server, as the agent uses it: with the token saved with `credentials-set` (not in the environment), `requirements` and `check` accepted the witness spec; `witness_plan` gave the cost (6 USD per month on DigitalOcean); `witness_apply` created it; `witness_test` sent the alert and it reached the ntfy channel; `witness_remove` refused with a wrong identifier and, with the one from `witness_remove_plan`, deleted the 6 resources without leaving a machine or a reserved address.
