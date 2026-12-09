# Apps in `stardust.yaml`

The app is declared in the same file as the cluster. GitHub Actions builds the image on every `push` and the cluster deploys the new one within a minute. It replaces Canine, retired on December 4, 2026.

> **Tested on DigitalOcean on December 4, 2026** with the app in [`examples/apps/hello`](../examples/apps/hello). See [Test on DigitalOcean](#test-on-digitalocean).

```mermaid
flowchart LR
  A[git push] --> B[GitHub Actions<br/>builds the image]
  B --> C[GHCR]
  C -. polls every minute .-> D[deployer<br/>in the cluster]
  D --> E[changes the image<br/>pod by pod]
```

## Declare the app

```yaml
apps:
  - name: tienda
    image: ghcr.io/su-usuario/tienda   # in lowercase; without a tag it follows "latest"
    port: 3000
    domain: tienda.com                 # optional
    healthcheck: /health               # optional
    cpu: 250m                          # vertical scaling
    memory: 256Mi
    autoscale: { min: 2, max: 8 }      # horizontal scaling; or replicas: 2
    env:
      NODE_ENV: production
```

| Field | What it does | If missing |
|---|---|---|
| `image` | GHCR image. With a tag, the cluster follows it; with `@sha256:…` it stays on that image | Required |
| `port` | Port the app listens on; it also receives it as `PORT` | It is a [background process](#background-processes): no traffic, `domain` or `healthcheck` |
| `command` | Replaces the image's `CMD`, as in Docker Compose; the `ENTRYPOINT` still runs | The image's `CMD` |
| `stopSeconds` | Seconds to finish its work after it is told to shut down (SIGTERM) | 30 |
| `domain` | Publishes the app at `https://<domain>` with a Let's Encrypt certificate | Reachable only from inside the cluster |
| `domains` | Instead of `domain`: a list of domains, all serving the app under one certificate ([several domains](#several-domains)) | Reachable only from inside the cluster |
| `healthcheck` | Path that answers 200 when the replica can serve | Counts as ready as soon as it opens the port |
| `metrics` | Its own metrics, in Prometheus format, for [telemetry](telemetry.md): `{}` reads them on its `port` and `/metrics`; `{ port, path }` on another port or path (an app without `port` needs this); `{ enabled: false }` does not read them even if it has a port named `metrics` | Read only if some container port is named `metrics` |
| `cpu`, `memory` | What each replica requests. Memory is also its limit | `100m` and `256Mi` |
| `replicas` | Fixed number of replicas | 2 |
| `autoscale` | Between `min` and `max` replicas, to keep CPU use near `cpuPercent` (70) | Fixed replicas |
| `env` | Environment variables. **Do not put passwords here**: they stay in the file. You can use the database's with `$(NAME)`, for example `WORDPRESS_DB_PASSWORD: "$(DB_PASSWORD)"`: Kubernetes fills in the value, which does not stay in the file | None |

Use `replicas` or `autoscale`, not both. Images from `ghcr.io` (public or private, with the token from [requirements](tokens.md)) and **public** Docker Hub images are supported, written in full: `docker.io/library/nginx:1.29`, `docker.io/valkey/valkey:9.2`. The ghcr.io token is never sent to Docker Hub. Nodes pull from Docker Hub without an account, with its pull limit per address; for an app's own image, ghcr.io is better.

The group that receives traffic needs a load balancer from 80 to 30080 and from 443 to 30443, as in [`examples/digitalocean-apps.yaml`](../examples/digitalocean-apps.yaml).

### Several domains

An app can answer on several domains, for example the root domain, `www` and its customers' domains. Instead of `domain`, write `domains` with the list:

```yaml
apps:
  - name: tienda
    image: ghcr.io/su-usuario/tienda
    port: 3000
    domains: [tienda.com, www.tienda.com, tienda.cliente-a.com, tienda.cliente-b.com]
```

- Each domain goes to the app, and **all of them share a single** Let's Encrypt certificate (the `<app>-tls` secret).
- The first is the main one: the traffic load balancer of a `standby` or a pair checks the cluster with it. For everything else, order does not matter.
- `domain: x` is the same as `domains: [x]`, and still works. You cannot set both on the same app.
- A domain cannot be repeated in the list or appear in two apps. Each one is a lowercase host name, without `https://`.
- With `standby` or `pair` and `traffic`, **all** the domains of all the apps go to the primary cluster and change together in a `failover`; both clusters must serve the same ones. With the witnesses' DNS, they must also all be inside its zone: a customer's domain in another zone can only go with `traffic: cloudflare`, which creates one load balancer per domain.

**Let's Encrypt limits** (tell the user before changing the list):

| Limit | Value | What it means here |
|---|---|---|
| Names per certificate | 100 | `domains` allows at most 100 |
| New certificates per registered domain | 50 every 7 days | `tienda.com` and `www.tienda.com` both count for `tienda.com` |
| Certificates with exactly the same names | 5 every 7 days | Recreating the cluster many times, or removing and re-adding the same list, uses it up |
| Failed validations per name and account | 5 per hour | A domain that does not point to the cluster fails on every cert-manager attempt |
| New orders per account | 300 every 3 hours | Not reached with a few apps |

Because there is one certificate, **a single domain that does not yet point to the load balancer is enough to make the whole app's certificate fail**: Let's Encrypt validates each name over HTTP and does not issue the certificate if one fails. If the app already had one, the previous one keeps being served, and it does not include the new domains. So:

- Point each new domain's DNS to the load balancer's IP **before** adding it to the list.
- Every change to the list requests a new certificate with all the names: group the changes instead of adding domains one at a time many times a week.
- If a customer stops pointing their domain at the cluster, remove it from the list: at the next renewal it would make everyone's certificate fail.

**Not tested in a cloud yet** (tests only): the certificate with several names, a domain that does not point to the cluster, adding and removing domains, and those of a standby ([tests](tests.md#not-tested-yet)).

## Build the image

```bash
bun run cli -- apps-workflow stardust.yaml --name tienda > deploy.yml
```

From Claude Code, the `apps_workflow` MCP tool returns the same file and the agent saves it. Save that file in the app's repository as `.github/workflows/deploy.yml`. The repository needs a `Dockerfile` at the root, or the one given by `--dockerfile <file>` (path from the repository root). On every `push` to `main` (or to the branch given by `--branch`) it pushes two tags: the one the cluster follows and one with the commit, which never moves.

If the app lives in a folder of a larger repository, add `--context <folder>`: the image is built with that folder's `Dockerfile` and only when something changes inside it. This is how this repository's example app is built ([`.github/workflows/hello-app.yml`](../.github/workflows/hello-app.yml)).

## Background processes

An app without `port` receives no traffic: it is for queues and scheduled tasks. Several apps can use the same image with a different `command`, and the deployer changes all of them when a new image arrives:

```yaml
apps:
  - name: web
    image: ghcr.io/su-usuario/tienda:produccion
    port: 80
    domain: tienda.com
    autoscale: { min: 2, max: 6 }
  - name: cola
    image: ghcr.io/su-usuario/tienda:produccion
    command: [php, artisan, "queue:work", "--timeout=420"]
    stopSeconds: 430          # finishes the job in progress before shutting down
    replicas: 2
  - name: tareas
    image: ghcr.io/su-usuario/tienda:produccion
    command: [php, artisan, "schedule:work"]
    replicas: 1
```

- **With `replicas: 1` and no `port`**, the old replica is shut down before the new one starts, so two never run at the same time. This is what a task scheduler needs; during the change there is none running.
- **With more replicas** they are changed one at a time, like the other apps.
- Each app has its own `<app>-env` secret.
- **If a process exits** (Laravel's `queue:work` does when it loses the database, and many workers do the same), Kubernetes restarts it with ever longer waits. Without a limit they reach 5 minutes; stardust caps them at **30 s** in each node's kubelet, so the worker comes back at most half a minute after the database. It needs Kubernetes 1.35 or newer (what stardust ships); with an earlier `kubernetesVersion` the 5-minute limit remains. **Tested** on December 7, 2026 on DigitalOcean (cluster `crash-do`) with an app that exits as soon as it starts: the kubelet of both nodes had `maxContainerRestartPeriod: 30s`, and the app restarted 9 times in 5 minutes, every 32 to 42 s, where with the usual waits it would be 5. Clusters that are already running get it on their next `rollout` or when the autoscaling agent applies (agent 0.1.9); that, and a real `queue:work` coming back after losing the database, are not tested.

## Token for private images

GitHub creates images as private. To read them you need a classic token with the `read:packages` permission and no other; set an expiry. In `.env`:

```bash
STARDUST_REGISTRY_USER=su-usuario
STARDUST_REGISTRY_TOKEN=
```

The token is stored in the cluster, in the `stardust-apps` namespace, and you only need to give it the first time or to change it. If the image is public, it is not needed.

## Deploy

`plan` and `apply` create or change the machines and then deploy the apps, with the first image already pushed:

```bash
bun run cli -- plan stardust.yaml
bun run cli -- apply stardust.yaml --plan-id <id> --email usted@dominio.com
```

To change only the apps, without a plan for the machines:

```bash
bun run cli -- apps stardust.yaml                                  # shows what it would do
bun run cli -- apps stardust.yaml --email usted@dominio.com --yes
```

- It checks that all the images exist before changing the apps.
- If any app has `domain` or `domains`, it installs Traefik and cert-manager. The email is optional and is sent to Let's Encrypt; pass it every time, because without it, it is removed.
- It installs the deployer and creates the apps in `stardust-apps`.
- **It deletes the apps that are no longer in the file**, also when you remove the whole `apps` section. `apps` without `--yes` names them first; `apply` does not warn.
- If `apply` changes the machines but the apps fail (for example, an image that does not exist yet), it says so and ends with an error; fix it and run `apps --yes`.
- `rollout` does not touch the apps.

Point the domain (or each one in `domains`) to the load balancer's IP.

If the network drops connections to the cluster API, `kubectl` and the OpenTofu commands that do not change machines try up to 5 times over about 40 s.

## Passwords

> **Tested on DigitalOcean on December 4, 2026:** `apply` created the cluster and deployed two apps with their encrypted file in 207 s. Changing a value with `secrets-set` modified only that line of the file, and `apps --yes` replaced the replicas of both apps with the new value in 42 s. Adding `database:` gave that app the 6 database variables, and the database was reachable from the app; the other app did not restart.

Secret variables are stored **encrypted in the repository**, next to the spec. With the repository and a password, any cluster in any cloud receives them the same way, and git keeps their history.

```yaml
apps:
  - name: web
    image: ghcr.io/su-usuario/tienda
    port: 80
    secrets: secrets/tienda.env    # from the spec's folder; several apps can share it
    database: tienda               # optional: a cluster database (MySQL or PostgreSQL)
    redis: cola                    # optional: a cluster Redis; gives REDIS_URL, REDIS_HOST, REDIS_PORT and REDIS_PASSWORD
```

| Command | What it does |
|---|---|
| `secrets-set stardust.yaml --app web NOMBRE=valor ...` | Encrypts those values in the app's file; creates it if it does not exist |
| `secrets-set stardust.yaml --app web --env-file produccion.env` | Encrypts all the variables of a `.env`, for example those from the previous platform |
| `secrets-unset stardust.yaml --app web NOMBRE ...` | Removes them |
| `secrets-list stardust.yaml --app web` | Shows the names, never the values; does not need the password |

Instead of `--app` you can give `--file <path>`. Changes reach the cluster with `apps --yes` or `apply`: they store the variables in the `<app>-env` secret and **restart the apps whose file or database changed**, replica by replica. Without `--yes`, `apps` says which names each app would receive, and warns if they cannot be read.

- **The password** goes in `STARDUST_SECRETS_PASSWORD` (16 characters or more) and is not stored anywhere: without it nothing can be recovered. Keep it in a password manager.
- **How it is encrypted:** each value separately, with AES-256-GCM, a key derived from the password (scrypt) and bound to its name: a value copied to another name is rejected. Names stay readable, so a diff says which variable changed and not its value. Changing one value does not touch the other lines.
- **With `database`**, the app receives `DATABASE_URL`, `DB_HOST`, `DB_PORT`, `DB_DATABASE`, `DB_USERNAME` and `DB_PASSWORD`, which win over those in the file. For an external database, put its credentials in the file.
- **Passing values on the command line leaves them in the terminal history**: for passwords, prefer `--env-file` with a temporary file that you then delete. Never commit the unencrypted `.env` to the repository.
- If the spec has variables with the same name in `env`, those in `env` win.
- **On a new cluster**, declare the database in the [`platform`](platform.md) section: `apply` creates it before deploying the apps. If the database is not there and does not exist, the apps' deployment stops with an alert.

### Variables in Infisical

> **Tested on DigitalOcean on December 7, 2026** with a real Laravel app (cluster `gol-inf`, nyc3), all through the MCP: the `web` app received the 156 variables of the `dev` environment of its Infisical project plus the cluster's `DATABASE_URL` (157 in `web-env`), with `DB_HOST` and `DB_HOST_WRITE` pointing to the cluster's MySQL. `app_secrets` listed the names. Laravel started and answered 500 because of the empty database, as on December 4. Not tested in the cloud: that changing a value in Infisical restarts the app (covered by a unit test), and a CI with `INFISICAL_TOKEN`.

If the app's variables already live in [Infisical](https://infisical.com), there is no need to copy them to a file: the app names the project, the environment and the folder, and `apply` (or `apps --yes`) reads them with the Infisical CLI and stores them in the `<app>-env` secret, the same as those from the file.

```yaml
apps:
  - name: web
    image: ghcr.io/su-usuario/tienda
    port: 80
    infisical: { project: dfabd144-51fb-44da-ac61-a415c293ffb8, environment: prod, path: / }   # path: / by default
    database: tienda
```

- `project` is the project id (Project Settings in Infisical); `environment`, the environment slug (`dev`, `staging`, `prod`).
- Whoever deploys needs the CLI logged in (`infisical login`) and read access to that project; in a CI, `INFISICAL_TOKEN` from a machine identity. See [tokens.md](tokens.md#credentials-in-infisical).
- If the app also has `secrets`, the file wins over Infisical; `database`, `redis` and `env` win over both.
- A value changed in Infisical reaches the cluster with the next `apps --yes` or `apply`, which restarts only the affected apps. `app_secrets` lists the names each app has in Infisical, never the values.
- **Be careful when testing with another environment's variables:** they carry its real credentials (queues, payments, databases). What the cluster does not provide, such as a `DB_HOST_WRITE`, put in `env` so that it does not point outside, and do not deploy queue processes against a real queue.

## Scale

| What | How |
|---|---|
| More or fewer replicas | `replicas`, or `autoscale` so it does it by itself |
| Bigger replicas | `cpu` and `memory` |
| More nodes when they do not fit | `autoscale` on the node group |
| Bigger nodes | The group's `size`, with `rollout` |

The first two are applied with `apps --yes` or with `apply`.

## Go back to an earlier version

Put the commit tag in `image` (`ghcr.io/su-usuario/tienda:<commit>`) and run `apps --yes`. The app stays there until you put the moving tag back. Changing the image with `kubectl` does not work: the deployer sets it back to the tag's image within a minute.

## What it creates for each app

- **Deployment:** replaces the replicas one at a time without dropping below the ones there were, and spreads them across nodes. With `port`, each one keeps serving for 10 s after it is told to shut down, and then has `stopSeconds` to finish.
- **Service**, and **Ingress** with a certificate if there is `domain` or `domains` (one rule per domain, all under the same certificate).
- **HorizontalPodAutoscaler** if there is `autoscale`.
- **PodDisruptionBudget** with 2 or more replicas, so that draining a node does not remove them all at once.

The deployer is a pod with the stardust agent image. It can only read and change the deployments in `stardust-apps`; it cannot read secrets or touch the machines.

## Logs

`app_logs` (MCP) and `stardust logs <spec> --app <name>` (CLI) read the recent logs of an app live from its pods, through the same access to the cluster as `status`. They change nothing.

```bash
stardust logs stardust.yaml --app tienda --errors --since 15m
stardust logs stardust.yaml --app tienda --previous     # before the last restart
```

What it shows:

- **Every pod of the app**, each container's last 200 lines (1000 with `since`; `lines` changes it), merged in time order (UTC) and labelled by pod.
- **Restarts:** which pods restarted, how many times, and the last exit (code, reason such as `OOMKilled`, and when). With restarts, `previous` (`--previous`) reads each container before its last restart, where the reason of a crash usually is.
- **Filters:** `since` (`15m`, `2h`), `grep` (a text, case-insensitive), and `errors`, which keeps the lines that look like errors (`ERROR`, `FATAL`, `CRITICAL`, `Exception`, `…Error`, `panic:`, `Traceback`, `level=error`, `"level":"error"`, `[error]`, `PHP Fatal error`) and the stack traces under them. `errors` is a heuristic: an app that logs its errors with none of those words needs a read without it. With `errors` or `grep`, each container is read further back (its last 20,000 lines, or the whole `since` window) and `lines` counts the lines that match: a web logs its health check every few seconds, so its last 200 lines are only a few minutes.
- **Not only apps:** `app` can also be a MySQL, PostgreSQL or Redis of the [platform](platform.md) (namespace `databases`), or `deployer`, the piece that follows the images (why a new image is not deployed).

**Secrets are hidden** before the lines leave: the values of the app's own secrets that look like secrets (names with `PASSWORD`, `SECRET`, `TOKEN`, `KEY`, `URL`…), and by their shape `password=`, `token=`, `secret=`, `…key=` in query strings, JSON, PHP arrays and env lines, `Authorization` and `Bearer`, cookies, URLs with `user:password@`, AWS keys, GitHub and Stripe tokens, JWTs and private keys. They become `…`. Filters apply after hiding, so `grep` cannot probe a hidden value. It is still a guess from the text: a secret in a shape none of these know passes. That is why, through the [gateway](remote-access.md), `app_logs` needs the `deployer` role, not `viewer`.

**The answer is capped** at about 48,000 characters: it keeps the newest lines and says how many older ones were left out.

**Limits:** only what the pods still have. Kubernetes keeps the current container's log and the one before its last restart; a pod that was deleted or replaced (a new version, a node that died), or a cluster whose API does not answer, has no logs here. Only the containers of each pod, not its init containers.

### From wherever they are: `logs`

A cluster with [telemetry](telemetry.md#logs) sends every pod's lines to its witness too, which keeps them for days. `logs` (MCP) and `stardust logs` (CLI) take the cluster **by its name** and pick where to read, with the same `app`, `since`, `lines`, `errors`, `grep` and `previous`:

```bash
stardust logs shop --app web --since 15m      # live: the pods have the whole window
stardust logs shop --app web --since 2d       # the witness: longer than 1 hour
stardust logs shop --app cache --source witness
```

| The case | Read from |
|---|---|
| The cluster answers, its pods started before the window, `since` is 1 h or less (or not given) | The pods, live (as `app_logs`) |
| `previous` | The pods, live: only they keep the container before its restart |
| `since` longer than 1 hour | The witness |
| The cluster does not answer | The witness |
| No pod of it is running (deleted, scaled to zero, crashed out) | The witness |
| A pod started within the window (a deploy, a restart, a new node): the lines of the pod before it are gone from the cluster | The witness |

One hour because a deploy replaces every pod, and Kubernetes cuts a container's log at 10 MiB: past an hour the pods rarely hold the whole window. The answer starts (witness) or ends (live) with the source it used, why, and whether the other may have more: the witness gets the lines a few seconds late, and the pods do not keep what a replaced pod said. `source: live` or `source: witness` forces one. Without telemetry in the spec it is always live, and it says that nothing keeps the lines of a deleted pod.

From the witness it builds the [LogsQL](telemetry.md#logs) query itself: the cluster, the app by its label (`app:="web"`), a database or Redis by its pods (`namespace:="databases" pod:~"^cache-[0-9]+$"`), `errors` and `grep` as regular expressions on the message, at most 1000 lines (default 200), `since` 24 h when not given. The secrets were already taken out in the cluster, before the lines left; the app's own secret values, which `app_logs` also hides by value, are not known there.

Tested on DigitalOcean on December 9, 2026 ([details](mysql.md#tested-on-digitalocean-2026-12-09)), by the cluster's name from another folder: live with a window the pods held; the witness with `since: 2h`, with a pod one minute old and a 30 minute window (it found the lines of the pod before it), and after `destroy` (by its spec file); `source: witness` on a cluster that answers. A line read on the witness a few seconds after it was written was not there yet: the witness gets them with that delay. Not tested: a cluster whose machines are off but whose folder of state is here, and the gateway's `deployer` role for `logs`.

`app_logs`, `status`, `drift` and the `telemetry_*` tools take the name too (`cluster: "shop"`, from the [inventory](inventory.md)), or `specFile` as before. In the CLI, `status`, `logs` and `drift` take a name where they took a spec file.

## Limits

- **No web panel:** logs are read with [`logs`, `app_logs` or `stardust logs`](#logs); once the pods no longer keep them, only from a witness with telemetry.
- **No disks or databases.** These are stateless apps; data goes elsewhere ([PostgreSQL](postgresql.md), [MySQL](mysql.md), [Redis](redis.md) or an external service).
- **With 1 replica**, changing its node cuts the app off; `validate` warns about it.
- **One port and one container per app.** Scheduled tasks go in a [background process](#background-processes) that launches them, not as a CronJob.
- **The apps' image is for `linux/amd64`**, which is what the generated file builds.

## Test on DigitalOcean

Cluster with 1 control plane node and 2 to 4 `medium` nodes in `nyc3`, with the `0.1.4-rc.1` agent image. Traffic from 8 to 10 HTTPS clients without pause, with reused connections.

| What | Result |
|---|---|
| `apps --yes` the first time | 39 s; Let's Encrypt certificate 66 s later, with an `sslip.io` domain |
| `git push` until the new version is served | 42 s: 21 s of GitHub Actions, 17 s until the deployer's poll and 4 s of change. 0 failures |
| HPA with CPU load | From 2 to 8 replicas in about 75 s, spread 4 and 4. 0 failures |
| `cpu` from 250m to 1500m with 8 replicas | The group grew from 2 to 4 nodes by itself. 0 failures |
| Draining a node with traffic | 147 s, replica by replica. 11 of about 82,000 requests failed, all when that node's Traefik replica shut down |
| Going back to version 1 with the commit tag | 82 s |
| Going from `autoscale` to `replicas: 3`, and removing the app | Deletes the HPA and then the app; the deployer stays |

- **The 11 failures from the drain** are reused connections that Traefik closes on shutdown just as a request arrives. The earlier Traefik test, with a new connection per request, gave 0. Browsers retry these cases; a client that reuses connections and does not retry will see them.
- **If a load blocks the app's process**, the healthcheck does not answer, the replicas stop being ready and Traefik returns 404. It happened with a load larger than what the single-threaded example app can serve.
- **The HPA measures nothing in the first seconds of new replicas**, so right after a version change it takes a bit longer to scale up.

Not tested: other providers, certificate renewal, and a private image: the one in the test was left public because the repository is.

**Public Docker Hub image (2026-12-07).** Cluster `redis2-do` (1 control plane node and 2 `web`, `small`, in `nyc3`) with the 0.1.7 agent and the `nginx` app with `image: docker.io/library/nginx:1.29` and 2 replicas. `apply` deployed it pinned to the digest Docker Hub gives for that tag, the same one obtained from outside the cluster. The deployer followed it for more than 8 minutes, together with a ghcr.io app, without a single error, also after it moved nodes twice.

### From Claude Code, with the MCP tools (2026-12-06)

Cluster `mcpapps-do` (1 control plane node and 1 `web`, `small`, in `nyc3`) with the `hello` app and its `secrets/hello.env` file, all through the MCP server as the agent uses it:

| Step | Result |
|---|---|
| `app_secrets` and `app_secrets_edit` (change `GREETING`, add `COLOR`) | The page saved both, encrypted; `app_secrets` listed them without values |
| `apps_plan` | Listed the 2 variables and gave an id |
| `apps_apply` with the spec changed after the plan | Refused: "The spec or its secrets files changed since that apps_plan" |
| `apps_apply` with a new plan | The replicas restarted and had the new values |
| `platform_plan` and `platform_apply` after adding `platform: { storage: true }` | Installed the volumes: "Volumes: ready." |
| `destroy_plan` and `destroy` | Deleted the 12 resources; no machine or disk was left |

With `STARDUST_REGISTRY_TOKEN` in the environment without `STARDUST_REGISTRY_USER`, `apply` refused before creating anything; the message now says how to fix it. The test also found that `destroy_plan` did not look for disks when the volumes were installed with `platform_apply`; it now does.

**The first `apply`, with secrets (2026-12-06).** Until that day, the MCP's `plan` only received the spec text, and the first `apply` refused to deploy an app with a secrets file because it did not know which folder to read it from. Now `plan` receives `specFile`. Tested through the MCP with the cluster `mcpsec-do` (1 control plane node and 1 `web`, `small`, in `nyc3`) and a background app with `secrets/worker.env` (2 encrypted variables) and one public variable: `plan` with `specFile` and `apply` created it in 4 min 48 s, and the three variables reached the pod with their values. `destroy_plan` and `destroy` deleted it without leaving anything in DigitalOcean.
