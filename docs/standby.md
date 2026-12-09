# Standby cluster in another cloud

> **Tested on DigitalOcean** on December 6, 2026 with PostgreSQL, with MySQL (there and back), with [a witness's DNS](witness.md#dns-test) and with [the primary turned off during the failover](#test-with-a-not-answering). And on December 7, [between two clouds](#test-between-two-clouds): the primary on DigitalOcean and the standby on Vultr. And on the 8th, [on Google Cloud](#on-google-cloud-with-a-witnesss-dns). Not tested: `traffic: cloudflare` (it needs paid Load Balancing). The replicas are tested separately: [PostgreSQL](postgresql.md#synchronous-replica-in-another-cluster) and [MySQL](mysql.md#replica-in-another-cluster).

A cluster B can be the **standby** of a cluster A in another cloud. B has a synchronous copy of A's databases and the same apps. If A is lost, one command makes B the primary, and Cloudflare sends visitors to B.

```yaml
# b.yaml
name: tienda-b
provider: digitalocean
region: tor1
# ... pools with loadBalancer 443 -> 30443, like A
platform:
  storage: true            # the disks of the copies
standby:
  of: a.yaml               # A's spec, from this one's folder
  databases: [tienda]      # from A's platform: PostgreSQL or MySQL, depending on A; a Redis is not copied (see redis.md)
  traffic: cloudflare      # optional: Cloudflare in front of both,
                           # or { witness: [testigo.yaml, testigo2.yaml] }: the witnesses' DNS
apps:                      # the same as A, with the same domains
  - { name: web, image: ghcr.io/acme/tienda:main, port: 8080, domain: tienda.ejemplo.com, healthcheck: /up, database: tienda }
  - { name: cola, image: ghcr.io/acme/tienda:main, command: [php, artisan, queue:work], database: tienda }
```

A needs, in its spec, the port of each database (`inbound`) open to B's nodes. If it is missing, B's `apply` says what to put.

## Pair: both specs the same, nothing to edit after a failover

> **[Tested on DigitalOcean](#test-of-the-pair) on December 8, 2026**, between two regions, with PostgreSQL and MySQL: a full round trip (A → B → A) without editing any spec. Not tested: between two clouds, with `traffic`, with the primary turned off during the failover, and a `failover` that is left half done (these last two only with automated tests).

With `standby`, the file says who the standby is, and after every `failover` both specs have to be edited. With `pair`, both specs carry the same thing and neither says who the primary is: stardust reads it from the clusters.

```yaml
# a.yaml                                  # b.yaml
platform:                                 platform:
  storage: true                             storage: true
  postgres: [{ name: tienda, size: 10 }]    postgres: [{ name: tienda, size: 10 }]
pair:                                     pair:
  with: b.yaml                              with: a.yaml
  databases: [tienda]                       databases: [tienda]
  traffic: { witness: [testigo.yaml] }      traffic: { witness: [testigo.yaml] }
```

The databases in `pair.databases` go in `platform` in both specs, with the same engine. `traffic` is optional, as in `standby`. With `traffic`, each cluster is checked over HTTPS at the app's `healthcheck`, or at `/` if it has none: give each app with a domain a route that answers 200 fast (in Laravel 11, `/up`); `validate` warns when it is missing. A spec carries `pair` or `standby`, not both.

**How the role is decided.** `plan` and `apply` look at the pair's databases in both clusters:

| What it finds | This cluster's role |
|---|---|
| Neither has the databases | Primary: the first one applied creates them |
| The other has them and this one does not | Standby: copies them synchronously |
| This one's are copies | Standby |
| This one's accept writes and the other did not take over | Primary |
| Both accept writes and the other took over later (`failover`) | Standby: deletes its own, with their disks, and copies them again |

`plan` says the role before applying, for example `Pair with 'a': 'b' stands by ('a' holds the databases)`, and warns when `apply` would delete databases. In that case `apply` refuses, changing nothing, unless you pass `--replace-databases` (`replaceDatabases` in the MCP).

**The full cycle, without touching files:**

1. `plan` and `apply` of A: it stays as the primary. Wait for it to finish before planning B.
2. `plan` and `apply` of B: it creates its machines and stops, because A's firewall does not yet let B's nodes through.
3. `plan` and `apply` of A again: only its firewall changes. A keeps running.
4. `plan` and `apply` of B again: it copies the databases and stays as the standby.
5. `failover b.yaml`: B becomes the primary. No spec is edited.
6. When A answers, `plan` and `apply --replace-databases` of A, as it is: it stays as the standby. `plan` warns that it deletes its pre-failover databases, and without that option `apply` refuses.

**The databases' port opens by itself.** With `standby` you have to write, in the primary's spec, the `inbound` lines with the standby's node addresses. With `pair`, every `plan` and every `rollout` reads the other cluster's node addresses and opens to them the port of the pair's databases (30432 for PostgreSQL, 30306 for MySQL), in both directions. That is why steps 2 to 4: B's addresses do not exist until B is created. If the other cluster changes nodes, this one's next `plan` updates the addresses. The `inbound` rules that the spec already has are kept.

**When it cannot know, it refuses and changes nothing:**

- This cluster does not answer.
- The other does not answer and this one does not have the databases yet: creating them empty could leave two primaries.
- Both have databases that accept writes and neither took over from the other.
- The other's databases are copies of this one's, and this one no longer has them: do `failover` to the other first.

If the other does not answer but this one is already the primary, it goes on and says so. In `plan`, a role that cannot be read is only a warning: the machines' plan is shown anyway, because it may be what is needed to recover the cluster.

**A `failover` that was left half done** (it promoted the databases and failed to start the apps or to move visitors) is repeated with the same spec and finishes what was missing.

**Limits:**

- Both clusters are deployed from the same folder, as with `standby`: stardust reads the other with the state that its `apply` left there.
- From anywhere else (the team gateway, GitHub Actions) stardust does not see the other cluster and decides only from this one's databases. This is correct once the standby already has its copies; do the first `apply` of each cluster from the folder of both. A `plan` made from there keeps the other cluster's addresses left by the last `apply`, so it does not close the port.
- If the standby's autoscaler puts a database's copy on a new node, the primary does not let it through until its next `plan` and `apply`. The monitor alerts about the replica being out of sync.
- The copy takes the disk size and the instances that the database has in the primary's spec.
- A Redis is not copied: each spec carries its own.
- Not tested: moving from `standby` to `pair` on clusters that already run.
- To move from `standby` to `pair`: in the standby's spec, put the databases in `platform` and change `standby: { of: ... }` to `pair: { with: ... }`; in the primary's, add `pair`. Nothing changes in the clusters.

### Pair without databases: the database outside both clusters

> **[Tested on DigitalOcean](#test-of-the-pair-without-databases) on December 8, 2026**, between two regions: a round trip A → B → A without editing any spec or deleting anything. Not tested: between two clouds, with `traffic`, and with the primary turned off during the `failover`.

When the apps use a database that is in no cluster (AWS RDS, for example), `pair` goes without `databases`:

```yaml
# a.yaml (DigitalOcean)                   # b.yaml (Google Cloud)
pair:                                     pair:
  with: b.yaml                              with: a.yaml
  traffic: { witness: [testigo.yaml] }      traffic: { witness: [testigo.yaml] }
```

Both clusters run the same apps against the same database. The standby has its apps with a port (the web) running and those without a port (queues, scheduled tasks) stopped, so they do not run twice. `failover` stops the primary's apps if it answers, starts the standby's and sends the visitors; there is nothing to promote.

**The role is kept in a mark.** Without databases, each cluster keeps its role in the `stardust-pair` ConfigMap of `kube-system`, which `apply` writes and `failover` moves, with the same logic as the table above: "main" counts as databases that accept writes and "standby" as copies. When coming back from a `failover`, the old primary becomes the standby with its `apply` without deleting anything, so `--replace-databases` is not needed. If both were marked as primary without a `failover` between them, `plan` refuses and says which mark to delete.

**What it protects and what it does not:** it protects from the fall of one of the two clusters' clouds, not from the fall of the database. If the database falls, both fall.

**Careful:** if the primary does not answer during the `failover` and comes back later, its queues and tasks run again against the same database as those of the new primary. Stop them, or destroy that cluster, as soon as it comes back; `plan` and `apply` of that cluster leave it as the standby and stop them.

Both clusters go out to the internet through their nodes' addresses: if the database only lets certain addresses in, those of both must be there.

The `standby` section can also go without `databases` (`standby: { of: a.yaml }`) and then it does not need `platform.storage`; after a `failover` the specs are edited as always with `standby`.

#### Test of the pair without databases

On DigitalOcean, on December 8, 2026: `pa-a` in nyc3 and `pa-b` in tor1, each with 1 control node and 1 worker, without databases or `platform`, with a web app (`hello`, with a port) and a background one (`worker`, without a port). Both specs with `pair: { with: ... }` and nothing else. No file was edited during the whole test.

| Step | Result |
|---|---|
| `plan` and `apply` of A | 5 min 12 s. `plan` said A would be the primary (B was not deployed); the mark stayed at `main` and both apps running |
| `plan` and `apply` of B | 3 min 25 s, in a single pass (there is no databases port to open). Mark `standby`; `hello` running and `worker` at 0 |
| `failover` to B, with A answering | 14 s. It stopped A's apps, marked B as the primary (`took-over-from: pa-a`) and started `worker` in B |
| `plan` and `apply` of A again | The plan did not touch machines and said A stays as the standby (`'pa-b' took over from it`). `apply` in 40 s, without `--replace-databases`: mark `standby`, `hello` running, `worker` at 0 |
| `plan` of B afterwards | `'pa-b' is the main cluster` |
| `destroy` of both | At the same time, 12 resources each. Nothing was left in DigitalOcean |

What it found: the standby listed its stopped apps under "Running", right above the line that said they were stopped. Fixed: it no longer lists them as running.

### Test of the pair

On DigitalOcean, on December 8, 2026: `pr-a` in nyc3 and `pr-b` in tor1, each with 1 control node and 2 workers, PostgreSQL `tienda` (2 instances) and MySQL `ventas`, a web app and a background one. Both specs with `pair` and without any `inbound` line. No file was edited during the whole test.

| Step | Result |
|---|---|
| `plan` and `apply` of A | `plan` said A was the primary. Created in 8 min, with its databases and its two apps |
| `plan` and `apply` of B | `plan` said B stayed as the standby. It created the machines in 7 min and stopped: A's firewall did not let its nodes through, and it said to repeat A |
| `plan` and `apply` of A again | The plan only changed the firewall (1 resource). 1 min; A kept running |
| `plan` and `apply` of B again | No machine changes. It copied the two databases in 6 min; the background app stayed stopped |
| Data | 100 PostgreSQL rows and 5 MySQL rows written in A were in B within 3 s; B rejected a write |
| `failover a.yaml` | Refused: A was already the primary |
| `failover b.yaml` | 111 s. It stopped A's apps, promoted both databases and started B's background app. B accepted writes (150 and 7 rows) |
| `plan` and `apply` of A, without touching its spec | `plan` said A stayed as the standby and that it would delete its databases with their disks. No machine changes. In 4 min 17 s it deleted the two old databases and copied them from B: 150 and 7 rows |
| `failover a.yaml` (the way back) | 73 s. A accepted writes (175 and 8 rows) |
| `plan` and `apply` of B, without touching its spec | B stayed as the standby in 5 min 27 s: it deleted its databases, which had already been promoted once, and copied them from A: 175 and 8 rows |
| `destroy` of both | 1 min each: 14 resources and 3 disks deleted in each cluster. No machine, disk or firewall of the test was left in the account |

What it found, and was changed:

- **A MySQL that had already been promoted could not become a standby again.** It was found while writing the automated tests, before the cloud: `apply` saw it as a copy and refused. Now it replaces it, as with PostgreSQL. The last step of the table checks it.
- **The first `apply` of a pair cluster warned for no reason** that the ports might answer only on the private addresses and asked to apply again. It looked for `kube-proxy` before it existed; the cluster already starts with that option. It no longer warns.

## What B's `apply` does

In this order, after the machines and the platform:

1. **Databases**:
   - Creates the synchronous copy of each missing database ([PostgreSQL](postgresql.md#synchronous-replica-in-another-cluster), [MySQL](mysql.md#replica-in-another-cluster)), with the size and the instances it has in A.
   - Renews PostgreSQL's copied certificate when less than 30 days are left. For this it is enough to apply B once a month, or when the [monitor](monitor.md) alerts about it.
2. **Apps**: deploys the apps. Those without a port (queues, scheduled tasks) stay **stopped**, because while B is the standby its databases are read-only. The web apps run and answer what only reads.
3. **Visitors**:
   - With `traffic: cloudflare`: creates or updates in Cloudflare one load balancer for each domain of B's apps. It is the same configuration described below.
   - With `traffic: { witness: [...] }`: copies the domains' certificates from A to B and sends the zone to each witness ([DNS on the witnesses](witness.md#dns-on-the-witnesses)).

If B has already been promoted, `apply` refuses and says what to change in the spec.

## Cloudflare in front of both

- **Where the traffic comes in:** the domain no longer points to an IP. Cloudflare receives the visitors (proxy) and sends them to the load balancer of A's pool. If A does not answer, it sends them to B's.
- **Check of each cluster:** Cloudflare does it every minute over HTTPS, from several places, at the `healthcheck` of the first app with a domain (or at `/`). A cluster is considered down after 2 failures in a row.
- **No DNS wait:** the change is immediate, because the domain points to Cloudflare and not to the clusters.
- **Certificates:** B gets its Let's Encrypt certificate when it starts receiving visitors. Until then it uses a Traefik one of its own, which Cloudflare accepts with the zone's SSL mode **Full**. With **Full (strict)** it would not work.
- **What it creates and how it recognizes it:** one monitor and one pool per cluster, with the names of both and its own (`stardust_a_b_a`, `stardust_a_b_b`), which do not change after a `failover`. And one load balancer per domain, with the description `stardust`. The pools that were called only `stardust-<cluster>` (before December 8, 2026) are renamed on B's next `apply`, without being created again.
- **A load balancer that is not stardust's:** if the domain already has in Cloudflare a load balancer without the `stardust` description, `apply` refuses and changes nothing. To hand it over to stardust, delete it or give it that description.
- **A domain removed from the apps:** B's `apply` deletes its load balancer. From then on the domain has no address in Cloudflare.
- **`destroy`:** before deleting the machines, it takes the cluster out of the load balancers. If the other cluster is still deployed from this folder, or Cloudflare sees it answering, each domain goes only to it. If none is left, it deletes the load balancer, and the domain is left without an address until you point it somewhere else. Then it deletes the pools and monitors that nobody uses anymore. `destroy_plan` shows it beforehand, and both need the spec's Cloudflare credentials.

**Important**: if A falls, Cloudflare sends the visitors to B **only**, but B's databases stay read-only until `failover`. What writes (forms, purchases, queues) fails in the meantime. Promoting is still a person's decision: if A were only cut off from B, promoting without stopping A would leave two primary databases with different data. The [monitor](monitor.md) alerts by email.

| Costs | How much |
|---|---|
| Cloudflare Load Balancing | 5 USD a month, with 2 origins; it is activated in the Cloudflare dashboard |
| The copies in B | That of their disks, like one more database |
| B's machines | Those of its spec |

### What it needs in Cloudflare

| Variable | What |
|---|---|
| `STARDUST_CLOUDFLARE_TOKEN` | A token with **Account → Load Balancing: Monitors and Pools: Edit** and **Zone → Load Balancers: Edit** of the domain's zone |
| `STARDUST_CLOUDFLARE_ACCOUNT` | The account id |

Load Balancing has to be activated in the account (Traffic → Load Balancing).

## `failover`

```bash
npm run cli -- failover b.yaml          # shows what it would do
npm run cli -- failover b.yaml --yes
```

1. **If A answers, it stops its apps** (and their autoscalers) so that nobody writes to A. This is the case of a deliberate switch, or of a partial outage.
2. **Promotes** all the databases in `standby.databases` at the same time. First they apply everything they already received and then they accept writes, with the same passwords.
3. **Starts B's apps**, also those that were stopped.
4. **With `traffic`**: all the domains go only to B. With Cloudflare, A is left **disabled** in the load balancer; with the witnesses, the domains come to point only to B. If A comes back, it does not receive visitors.
5. **Marks each promoted database** with the cluster it took over from (A) and the time (`stardust.dev/took-over-from`, `stardust.dev/took-over-at`).
6. Says what to change in B's spec (remove `standby` and put its databases in `platform`) and how to protect B with A again.

If a promotion fails, it does not start the apps or move the visitors. It can be repeated and it continues with what is missing.

## Being protected again: A as B's standby

When A answers again, it can become B's standby instead of being destroyed:

1. In `b.yaml`: remove `standby`, put its databases in `platform` and open each database's port to A's nodes (`inbound`, 30432 for PostgreSQL and 30306 for MySQL). If it is missing, A's `apply` says exactly what to put. `plan` and `apply` of B.
2. In `a.yaml`: remove those databases from `platform` and add `standby: { of: b.yaml, databases: [...], traffic: ... }`. `plan` and `apply` of A.

A's `apply` finds its pre-failover databases, which accept writes and cannot follow B. If B's database has the mark that it took over from A, it **deletes them together with their disks** and copies them again from B. What A wrote after the failover is lost. This only happens if A did not answer during the failover and its apps went back to writing; A's `plan` warns about it beforehand.

Since that cannot be undone, `apply` only deletes with `--replace-databases` (`replaceDatabases: true` in the MCP). Without the option it refuses before touching the machines, names the databases and changes nothing; with the same plan id and the option, it goes on. The tests below predate this option (2026-12-08): today those `apply` of A need it.

Without that mark it deletes nothing and stops. It also stops if A's takeover is more recent than B's: that way an old mark, from an earlier failover in the other direction, cannot delete the database that is the primary today.

Another option is to destroy A and create a standby in another cloud with `standby: { of: b.yaml, ... }`. Its `apply` leaves B as the primary.

**Tested:** the full A → B → A cycle with PostgreSQL from the command line (below here) and with MySQL through the MCP ([further down](#mysql-there-and-back-through-the-mcp)).

### Test of the way back

On DigitalOcean, on December 6, 2026: `rj-a` in nyc3 (primary), `rj-b` in tor1 (standby) and the witness `dns-prueba` in sfo3, with PostgreSQL `tienda` of 2 instances and the witness's DNS in front.

| Step | Result |
|---|---|
| Create A, and B as the standby | A in 10 min 18 s. B's first `apply` **failed**: it looked for the old databases before installing PostgreSQL. Fixed (now it looks after installing each engine) and tested on the same B: synchronous replica, copied certificate and zone on the witness. |
| 100 rows in A and `failover b.yaml --yes` | 1 min 44 s. B had the 100 rows and was marked `took-over-from=rj-a` with the time; the DNS, only on B. |
| 50 more rows in B | B with 150; A's old copy, with 100. |
| B as the primary and A as the standby (the specs as described above) | B's `apply` only changed the firewall (the deploy of its apps failed once: `kubectl apply` could not read from the API the schema it validates with, and it was repeated by hand; now stardust repeats it by itself, because at that point it has not sent anything yet). A's `apply` took 2 min 31 s: it deleted `tienda` with its 2 disks, created the synchronous replica with B and put the DNS with failover back, now with B as the primary. |
| Check | A with the 150 rows (100 from A and 50 from B) and in recovery. B waits for A on every commit (`streaming sync`), and a new row in B reached A in under 2 s. In DigitalOcean, 4 disks: A's 2 new ones and B's 2; none loose. |
| Stop B's app | The witness answered with A in 3 s, and A served HTTPS with a valid certificate. When B's app came back, the DNS went back to B. |
| Delete | A and B, 15 resources and 2 disks each; the witness, 6. No machines, disks, load balancers, IPs or disk labels in the account, and the Cloudflare test records deleted. |

### Test with A not answering

On DigitalOcean, on December 6, 2026: `dn-a` in nyc3 (primary), `dn-b` in tor1 (standby) and the witness in sfo3, as in the previous test. This time A was turned off all at once, without telling anyone: the 3 machines, from the DigitalOcean API.

| Step | Result |
|---|---|
| Create A, and B as the standby | A in 7 min 50 s. B's first `apply` stopped, as it should: A's firewall did not let B's nodes reach 30432, and it said what to put in `inbound`. With that in A (only the firewall), B was in sync with A. |
| 100 rows in A; turn off A's 3 machines | The witness gave B's IP within 28 s. |
| `failover b.yaml --yes` with A off | 2 min 50 s. It said "'dn-a' does not answer. If it comes back, its apps will run against its old databases". B had the 100 rows, was marked `took-over-from=dn-a`, accepted 50 more rows and served HTTPS with a valid certificate. |
| Turn A on | It came back by itself, with its app serving (200) on its old database, which accepts writes: 10 rows were written to it. The DNS **stayed on B**, even though A answered again. |
| A as B's standby | A's `plan` did not change machines. `apply` took 2 min 38 s: it deleted the old database with its disks and copied the 150 rows from B. The 10 rows written in A after the failover were lost, as warned. A follows B synchronously (a new row in B reached A) and the DNS goes to B, with A as backup. In DigitalOcean, 4 disks and none loose. |
| Delete | A, B, the witness and the Cloudflare records. |

What was changed: a standby's `plan` now says that what was written in it after the failover is lost (before it only said that it deleted the database).

Not tested: with `traffic: cloudflare` (A is left disabled in its load balancer after the failover, and it remains to check that `apply` enables it again as a standby).

### Test between two clouds

On December 7, 2026: the primary `xc-a` on DigitalOcean (`nyc3`) and the standby `xc-b` on Vultr (`ewr`), each with 1 control node and 2 workers. PostgreSQL `tienda` of 1 GiB with 2 instances and 100 rows; no apps or `traffic`.

| Step | Result |
|---|---|
| `apply` of the primary, with PostgreSQL | 7 min 45 s |
| `apply` of the standby on Vultr, until it had the nodes | 5 min 4 s |
| `apply` of the standby, create the copy | 2 min 40 s; it ended with the 100 rows |
| Write a row in DigitalOcean | In Vultr instantly; Vultr shows as the primary's synchronous replica (`sync`) |
| Write in Vultr before the `failover` | Rejected: read-only |
| Turn off the primary's 2 worker nodes and `failover` in Vultr | 142 s; the 101 rows were there, and it accepted writes |
| `destroy` of both, with their disks | Vultr: 27 resources and 4 disks. DigitalOcean: 14 resources and 2 disks in 41 s |

What had to be done by hand, and what it taught:

- **The addresses of Vultr's nodes** have to be allowed on the key of their disks before the standby can create the copy ([vultr.md](vultr.md)). `apply` lists them; the copy waits until then.
- **The primary needs 2 instances** of the database. It was created with 1, and stardust does not change the instances of a database that already exists: it was raised to 2 in the cluster with `kubectl`.
- **Applying the standby while the primary is being created** fails with a warning that said "this cluster" when it was talking about the primary. Now it names the primary and says to wait for its `apply`.
- **`destroy` of the turned-off primary** says to use `restore-state` and then `destroy`, and that is how it worked. A `destroy` cut off halfway left the folder without its state; `restore-state` recovered it from the copy on disk.

#### With apps, visitors and the way back

The same day, the full case: `xd-a` on DigitalOcean (`nyc3`) and `xd-b` on Vultr (`ewr`), each with a load balancer in front of 2 worker nodes, the app `hello` at `tienda2.stardust-prueba.example.com` on PostgreSQL `tienda`, and `traffic: { witness: [testigo.yaml] }` with a witness on DigitalOcean (`sfo3`).

| Step | Result |
|---|---|
| `apply` of the standby on Vultr: copy, app, copied certificate and zone to the witness | All in one `apply`; the DNS ended up pointing to the primary |
| Turn off the primary's 3 servers | The witness's DNS moved to Vultr in 26 s |
| Visit the app on Vultr before the `failover` | 200 over HTTPS, with the domain's certificate; write to the database, rejected |
| `failover` on Vultr | 139 s; the 100 rows were there and it accepted 50 more |
| The domain through a public resolver (1.1.1.1) | Points to Vultr and answers 200 with a valid certificate |
| Turn on the old primary | Its API came back in 70 s; the DNS stayed on Vultr |
| The way back: `apply` of Vultr as the primary and of the old one as its standby | 33 s and 2 min 39 s; it deleted its old database with its disks and copied the 150 rows; the DNS stays on Vultr, with DigitalOcean as backup |
| `destroy` of both and of the witness | DigitalOcean: 15 resources and 2 disks. Vultr: 33 resources and 2 disks. Nothing was left in either cloud or in Cloudflare |

What it taught:

- **Vultr's load balancer did not answer**: the firewall allowed its public address, which is not where it reaches the nodes from. Fixed ([vultr.md](vultr.md)).
- **Let's Encrypt gives 5 certificates per week for the same domain.** The earlier tests had used them up with `tienda.stardust-prueba…`, and the primary was left without a certificate; the standby said so ("the main cluster has no certificate yet"). It went on with another name. In a repeated test, change the domain name.
- **The `apps` command did not update the applied spec** that the standby compares: after changing the domain with `apps`, the standby said that the primary did not serve that domain until a full `apply` of the primary was done. Fixed afterwards: `apps` and `platform` leave their section in the applied spec (tested on a single cluster: the new domain ended up in the applied spec; it was not repeated with a standby).
- **Applying the standby while the primary is being applied** fails when reading its state. You have to wait for it to finish.

#### With MySQL and the witness's alerts

The same day: `xm-a` on DigitalOcean (`nyc3`) with MySQL `ventas`, `xm-b` on Vultr (`ewr`) as its standby, and both with `monitor: { witness: testigo.yaml }`, a witness on DigitalOcean (`sfo3`) that alerts through ntfy. The Vultr cluster was deployed with the users and keys that `vultr_setup` creates ([tokens.md](tokens.md#let-stardust-create-the-vultr-users)), not with keys made by hand.

| Step | Result |
|---|---|
| Create the witness | 2 min 34 s |
| `apply` of the primary with MySQL, and open its port 30306 to Vultr's 3 nodes (`inbound`) | 4 min 18 s and 41 s |
| `apply` of the standby: MySQL `ventas` as a synchronous copy | The copy ended with the 10 rows. Before, it stopped for 5 minutes with the disk in `Pending`: see below |
| `monitor` on both | 4 s each |
| Turn off the standby's MySQL | Alert "xm-b: sin sincronía" after 17 s: `MySQL ventas: no recibe de xm-a/ventas` |
| Turn it on again | "xm-b: resuelto" after 54 s |
| Turn off the primary's 3 servers | "xm-b: sin sincronía" after 45 s; "xm-a: no responde" after 2 min 46 s |
| `failover` on Vultr | 113 s; the 10 rows were there and it accepted another. A minute later, "xm-b: resuelto" |
| `destroy` of the standby with its disk | 27 resources and 1 disk, after the fix below |
| `destroy` of the turned-off primary | Refused: it cannot read the state of a cluster that does not answer. With `restore-state` first, it works |

What it taught:

- **`apply` said that Vultr already allowed all the nodes, and it allowed none.** On a new cluster, the machines exist before the nodes register; `apply` read none and took it for granted. MySQL's disk stayed in `Pending` with `Unauthorized IP address`. Now `apply` waits for the spec's nodes (up to 3 minutes) and, if they are missing, warns and says to call `vultr_setup_plan`.
- **`destroy` could not list the disks** with the key that `vultr_setup` created: its user only allowed the nodes, and `destroy` calls Vultr from the computer. Now that user also allows the addresses in `adminCidrs`.
- **The primary did not alert** that it was left without a replica during the 23 s that the standby's MySQL was off: its every-minute check did not fall in that interval. The standby alerted.
- **A turned-off primary cannot be destroyed without `restore-state`**: `destroy` says so.

Repeated afterwards with two new clusters (`xn-a` and `xn-b`), already with the fixes, for what the first time was not checked:

| Step | Result |
|---|---|
| `vultr-setup --yes` before the first `apply` | The disks user was born allowing the addresses in `adminCidrs` |
| First `apply` on Vultr | It allowed only the 3 node addresses (`Access Control of stardust-xn-b-disks: +…`); MySQL's disk ended up `Bound` with no manual step |
| Write to the copy on Vultr | Rejected 5 times out of 5 (`mysql` ended with an error; its text was not noted down) and the copy kept its 5 rows; `read_only` and `super_read_only` at 1 |
| Turn off the copy and write to the primary | The first commit took 6.1 s (the wait for the replica) and the next less than 1 s: the primary does not stall |
| Turn on the copy | After 18 s it had the same 8 rows and the primary counted a semi-synchronous replica again |
| Destroy the standby and create it again with the same name | `apply` allowed the 3 new addresses and removed the 3 of the previous nodes |
| `destroy` of the standby and of the primary | At the first try: 27 resources and 1 disk on Vultr, 14 and 1 on DigitalOcean |

The commit times include the `kubectl exec` call (2.4 s with the replica connected), so they are only useful to compare with each other.

Not tested between two clouds: `traffic: cloudflare`.

#### On Google Cloud, with a witness's DNS

On December 8, 2026: the primary `gsa` on Google Cloud (`us-central1`) and the standby `gsb` on Google Cloud (`us-east1`), each with 1 control node and 2 workers behind a load balancer, the app `hello` at `tienda-g.stardust-prueba.example.com` on PostgreSQL `tienda` (2 instances of 10 GiB, backups in R2), and `traffic: { witness: [testigo.yaml] }` with a witness on DigitalOcean (`sfo3`). The service accounts and their keys were made by `gcp_setup` ([google-cloud.md](google-cloud.md#gcp_setup-preparing-the-project-with-no-manual-steps)).

| Step | Result |
|---|---|
| `apply` of the primary | Machines, volumes and PostgreSQL in 7 min 51 s; the apps failed because of a network cut on this computer while downloading cert-manager and `apps` deployed them in 49 s |
| `apply` of the standby, first time | Machines in 3 min 29 s; it stopped because it was missing the backup keys, which `requirements` did not ask for and `credentials` would not let you save (fixed, below) |
| Open the primary's port 30432 with `rollout` | 27 s, without touching nodes. **It detached the primary's PostgreSQL disks** (below) |
| `apply` of the standby, with the primary repaired | 59 s: synchronous copy (`sync` on the primary), app, copied certificate and zone on the witness |
| Turn off the primary's 3 machines (`instances stop`) | The witness's DNS moved to the standby in 26 s |
| The standby before the `failover` | 200 over HTTPS with the domain's certificate; write, rejected |
| `failover` | 136 s; the 150 rows were there and it accepted 50 more |
| The domain through a public resolver (1.1.1.1) | Points to the standby and answers 200 with a valid certificate |
| `destroy` of both and of the witness | 3 min 6 s and 3 min 19 s, at the same time, with their disks; the witness in 39 s. Nothing was left in Google, DigitalOcean or Cloudflare |

What it found:

- **OpenTofu detached the disks of Google's machines.** The disk controller attaches them, OpenTofu does not know them and, on any `apply`, `rollout` or autoscaler change, it removed them from the machine. Kubernetes kept believing they were attached and PostgreSQL gave `Input/output error`. Fixed (agent 0.1.20): Google's machines ignore attached disks; the primary's plan, with the disks in place, no longer changes the machines. To recover a database like that it is enough to delete its pods: the controller attaches the disks again; it came back with its 100 rows.
- **A standby needs the primary's backup keys**, `STARDUST_BACKUP_*` with the same values: it makes the copy from them. `requirements` did not ask for them if the standby had no databases of its own, and `credentials` refused to save them. Fixed: it asks for them, with the note that they are the primary's, and does not offer `cloudflare_setup` or `spaces_setup`, which would create another bucket.
- As in the other clouds, the primary needs the `inbound` that the standby says, and the standby's `apply` is repeated afterwards.

## Limits

- Both clusters are deployed from the same folder, because B's `apply` uses A's state to reach it.
- Only the domains of B's apps go through the load balancer, and A must serve the same ones.
- With Cloudflare, A's pool is left disabled after a `failover`: it does not receive visitors even if A comes back. It does not have to be deleted: when A becomes the standby, its `apply` enables it again, and if A is destroyed, `destroy` deletes it.
- With `standby` (not with `pair`), the primary does not know it has Cloudflare in front. If its load balancer is rebuilt and its address changes, the standby's `apply` has to be repeated so that Cloudflare learns it; with `pair`, the primary's `apply` updates it by itself. And when deleting both, it is better to destroy the standby last: the primary's `destroy` does not touch Cloudflare.
- `destroy` needs both clusters in the same folder to know whether the other is still deployed. If it is not, it checks whether Cloudflare sees it answering.

## From Claude Code

The `stardust-deploy` skill does it with the MCP tools `failover_plan` (what would happen, with an id) and `failover` (does it with that id, after an explicit yes). It cannot be undone. To create the standby, `plan` receives the spec file (`specFile`), not its text: `apply` reads A's spec from that folder.

### Tested through the MCP

On December 6, 2026 on DigitalOcean, all with the MCP tools, as the agent uses it: A `mcpfo-a` in nyc3 and B `mcpfo-b` in tor1 (1 control plane and 2 small nodes each), PostgreSQL `tienda` of 2 instances and a background app.

| Step | Result |
|---|---|
| `plan` and `apply` of A | 9 min 23 s. |
| `apply` of B, with the spec as text | It created the machines, but not the copy: it did not know in which folder A's spec was. **Fixed**: `plan` accepts `specFile`. |
| `apply` of B with `specFile` | It said which `inbound` to put in A, changing nothing. |
| `rollout_plan` and `rollout_run` of A | The port was open in 25 s. |
| `apply` of B again | The copy, in sync (`sync`), with the 100 rows, and the background app stopped. |
| `failover` with a wrong id | Refused. |
| `failover_plan` and `failover` | 73 s: it stopped A's app, promoted `tienda` (the 175 rows, and it accepts writes) and started the app in B. |
| B as the primary: without `standby` and with `tienda` in `platform` | `plan` without changes; `apply` left the database as it was (`already there`), with its rows. |
| `destroy_plan` and `destroy` of both | Destroyed with their disks; nothing was left in DigitalOcean. |

### MySQL, there and back, through the MCP

On December 6, 2026 on DigitalOcean: A `mcpmy-a` in nyc3 and B `mcpmy-b` in tor1 (1 control plane and 1 small node each), MySQL `tienda` of 10 GiB and a background app.

| Step | Result |
|---|---|
| `plan` and `apply` of A | 6 min 42 s. |
| `apply` of B | It asked for the `inbound` 30306 in A; with `rollout_plan` and `rollout_run` of A (25 s) and another `apply`, the copy followed A in semi-synchronous mode, read-only, with the 130 rows, and the new ones arrived. |
| `failover_plan` and `failover` to B | 18 s: it stopped A's app, B accepted writes with the 145 rows and started its app. |
| B as the primary, with `inbound` for A | `apply` left the database as it was. |
| A as B's standby | `apply` deleted A's pre-failover database, with its disk, and copied it from B: the 150 rows, also those written in B after the failover. |
| `failover` back to A | 19 s, without losing rows (153). |
| `destroy` of both | Destroyed with their disks. |

What it found: A's `platform` step said that it kept `tienda` and that it should be deleted by hand, right before the standby's step replaced it. It no longer says so for the databases of the `standby` section.
