# Google Cloud

stardust uses Google Cloud as flat machines: Compute Engine instances, firewall rules, IP addresses and a load balancer. It does not use GKE or managed instance groups.

> **Tested for real on 2026-12-07** (see [Tested](#tested)): deploy with 3 control plane nodes behind the load balancer, a group load balancer, autoscaling up and down, apps with HTTPS, resizing with `rollout`, volumes, PostgreSQL and `destroy` with disks.

## How it differs from Hetzner, Vultr and DigitalOcean

- **Private network.** On Google the public IP is not on the machine but translated by the cloud. So the nodes talk to each other over Google's private network, without WireGuard, and the public IP is left for managing the cluster.
- **Reserved IPs.** Each node has a reserved address, so it does not change when a resize powers the machine off and on.
- **Load balancer on port 443.** The Google load balancer that works with Talos (TCP proxy) does not accept port 6443, so the Kubernetes API of a cluster with 3 control plane nodes is published on 443.
- **API access.** With 3 control plane nodes, a Cloud Armor policy in front of the load balancer only lets `adminCidrs` and the nodes reach the API. It costs 5 USD per month plus 1 USD per rule (one for every 10 addresses, plus the one that rejects the rest); `cost` and `plan` include it. Google also charges 0.75 USD per million requests, which is not included. The autoscaler adds and removes each node's address from the policy. [Tested](#api-access-only-from-admincidrs-and-the-nodes).
- **Cost.** Besides the machine, the public IP and the disk are charged separately, per node. `cost` includes them.

| Size | Type | Approx. USD/month (us-central1) |
|---|---|---|
| `small` (2 vCPU / 4 GB) | `e2-custom-2-4096` | 42.40 |
| `medium` (4 vCPU / 8 GB) | `e2-custom-4-8192` | 84.80 |
| `large` (8 vCPU / 16 GB) | `e2-custom-8-16384` | 169.60 |

Per node, add about 3.65 USD for the public IP and 5 USD for the disk (50 GB). Each load balancer costs about 18 USD. In `southamerica-east1` (São Paulo) machines cost about 59% more.

## 1. Credentials

**The easy way:** `stardust gcp-setup cluster.yaml` (or `gcp_setup_plan` and `gcp_setup_apply` from the agent) does this step and the next one with your `gcloud` session: it creates the project if it is missing, links billing, enables the APIs, uploads the image and creates the service accounts with their keys ([tokens.md](tokens.md#let-stardust-prepare-the-google-project)). By hand:

Create a service account with the roles in [`tokens.md`](tokens.md#google-cloud) in the project (or *Compute Admin*, which is broader, for a test) and download its key as JSON. With autoscaling, another service account for the autoscaler. The project needs billing enabled and the Compute Engine and Cloud Resource Manager APIs (`gcloud services enable compute.googleapis.com cloudresourcemanager.googleapis.com`); `check` uses the second one to check permissions.

```bash
export GOOGLE_PROJECT=my-project
export GOOGLE_CREDENTIALS="$(cat key.json)"
```

If you use node autoscaling, stardust saves these two variables in the cluster (a secret in `kube-system`) so the agent can create machines.

## 2. Upload the Talos image (only once)

There is no public Talos image on Google Cloud, and Google only imports images from its own storage. You have to upload it once; the bucket can be deleted when done.

```bash
curl -LO https://factory.talos.dev/image/376567988ad370138ad8b2698212367b8edcb69b5fd68c80be1f2ec7d603b4ba/v1.14.7/gcp-amd64.raw.tar.gz

gcloud storage buckets create gs://$GOOGLE_PROJECT-talos --location=us-central1
gcloud storage cp gcp-amd64.raw.tar.gz gs://$GOOGLE_PROJECT-talos/

gcloud compute images create talos-v1-14-7 \
  --source-uri=gs://$GOOGLE_PROJECT-talos/gcp-amd64.raw.tar.gz \
  --guest-os-features=VIRTIO_SCSI_MULTIQUEUE

gcloud storage rm -r gs://$GOOGLE_PROJECT-talos      # not needed any more
```

stardust looks for the image `talos-<version with dashes>` (for example `talos-v1-14-7`). To use another name, set it in the spec:

```yaml
providers:
  gcp:
    image: my-talos-image
    zone: us-central1-b      # default: the first zone of the region: <region>-a, or -b in us-east1 and europe-west1
```

## 3. Deploy

```bash
cp examples/gcp-ha.yaml stardust.yaml      # put your IP in adminCidrs
bun run cli -- validate stardust.yaml
bun run cli -- cost     stardust.yaml
bun run cli -- plan     stardust.yaml
bun run cli -- apply    stardust.yaml --plan-id <planId>
```

The rest (checking, scaling with `rollout`, deleting with `destroy`) is the same as in [the Hetzner guide](first-deployment.md), from step 5.

## Tested

**2026-12-07**, new project `stardust-pruebas`, us-central1, spec like `examples/gcp-ha.yaml` (3 `small` control nodes, `web` group from 2 to 4 with a load balancer on 443), with the two service accounts limited to the roles from `requirements`:

- **Preparation:** uploading the Talos image (237 MB) and importing it took about 3 minutes. `check` accepted both accounts.
- **`apply`:** 35 resources in 5 min 32 s; the 5 nodes were `Ready` at the end. The API answered `/readyz` through the load balancer on 443, with all pods running.
- **Install disk:** `/dev/sda`, as assumed. The project's `default` network worked as is.
- **Group load balancer:** an app on NodePort 30443 answered on the load balancer's IP, port 443, on the second attempt (about 15 s); the 2 nodes `HEALTHY`.
- **Autoscaling up:** with a pending pod, the autoscaler asked for a third node. **It failed twice for permissions** its account did not have: creating the node's reserved address (`compute.addresses.create`) and updating the firewall rules, which list each node's IP (`compute.firewalls.update`). `check` did not see it because it treated those resources as read-only for the autoscaler. Fixed in `requirements` and `check` (`roles/compute.publicIpAdmin` and `roles/compute.securityAdmin`). With them, `gt1-web-3` was `Ready` after 2 min and the pending pod started.
- **Autoscaling down:** with no load, the autoscaler removed `gt1-web-3` after 10 minutes; the machine, its address and its Kubernetes node were deleted about 8 minutes later. The first attempt failed because Google waits 300 s (the backend's `connectionDraining`) before taking the machine out of the group and OpenTofu gave up after 6 minutes; the next attempt finished (fixed later: see below). The load balancer kept answering during the whole process.
- **`destroy`:** 35 of 35 resources in 2 min 43 s; no machine, address, disk, firewall or load balancer piece was left. The project's Talos image remains (a few cents a month), for the next test.

What it found, besides the permissions:

- If the autoscaler cannot create a node, Cluster Autoscaler undoes the increase after 15 minutes and tries again after 5. In the meantime it logged `Nodegroup is nil for node "stardust://..."`: the agent did not recognize by its provider id a node that did not exist yet. It prevented nothing; fixed in agent 0.1.16.
- The agent reaches the Talos API of the new nodes: the autoscaler worked unchanged.

### Apps, resizing, volumes and PostgreSQL

**2026-12-07**, cluster `gt2` in us-central1: 1 control node and 2 `small` `web` nodes behind a load balancer on ports 80 and 443.

- **`apply`:** 28 resources in 3 min 52 s.
- **App with HTTPS:** `apps` installed the ingress controller, cert-manager and the `hello` app (3 replicas) in 53 s. After 2 min 12 s it answered at `https://hello.<ip>.sslip.io` with a Let's Encrypt certificate, and `http` redirected to `https`.
- **Resizing with `rollout`** (`web` from `small` to `medium`, one node at a time, with a temporary node) while 10 clients requested the app without a pause: **29 of 317,768 requests failed** (connections cut when draining each node and waits of more than 10 s when resizing one). It took 21 min 25 s. The machines ended up as `e2-custom-4-8192`.
  - The first attempt **did not start**: `rollout` refused because the apps deployer has a single replica. Fixed: it is part of stardust and a pause in it only delays the next version.
  - The second **failed when taking the first node out of the load balancer**: Google waits 300 s per port before releasing a machine (here 2 ports) and OpenTofu gives up after 6 minutes. Fixed: the load balancer waits 30 s (`connection_draining_timeout_sec`), the same as `rollout` already waits afterwards; the agent uses it since version 0.1.16. With that, each exit from the load balancer took less than a minute.
- **Volumes** (`platform`, with its own service account): Google's disk driver (`pd.csi.storage.gke.io` v1.29.1) started on Talos unchanged. A new disk was ready in 17 s; it moved to another node with its data in 55 s; it was grown from 10 to 12 GiB while mounted (the file system grew in 66 s).
- **PostgreSQL** (`blog`, 2 instances of 10 GiB and backups on Cloudflare R2): `platform` took 4 min 9 s, with the first full backup. With 500 rows, when the primary pod was deleted the replica accepted writes after 10 s, and the old primary came back as a replica on its disk with the 501 rows. `postgres-backups` listed the backup.
- **`destroy`:** without `--delete-volumes` it refused and listed the 3 disks (32 GiB, about 3.20 USD per month); with it, it deleted 28 resources and the 3 disks in 2 min 55 s. Nothing was left.

The full standby, with `failover` and a witness's DNS, was tested on December 8 ([standby.md](standby.md#on-google-cloud-with-a-witnesss-dns)). Not tested on Google: other regions (except us-east1) and prices outside the United States.

### Autoscaler with agent 0.1.16

**2026-12-07**, cluster `gt3` in us-central1: 1 control node and a `web` group of 1 to 2 nodes behind a load balancer, with the service accounts from `requirements`, and 10 clients requesting an app without a pause.

- **Up:** with a pending pod, the agent asked for a node at 02:08:31 and `gt3-web-2` was `Ready` and in the load balancer after 95 s, on the first attempt. Cluster Autoscaler no longer logged `Nodegroup is nil`.
- **Down:** with no load, the autoscaler decided to remove it after 10 minutes; it left the load balancer after 2 min 17 s and the machine and its Kubernetes node were deleted after 3 min 21 s, on the first attempt (before, 8 minutes and a failure).
- **Requests:** 0 failures out of 134,997 while the group grew and shrank.
- A newly created load balancer took about 6 minutes to start answering: Google propagates it slowly. It is not a stardust failure, but a new app may not answer in those minutes.
- `destroy`: 20 resources in 2 min 2 s; nothing was left.

### Restoring databases, MySQL, Redis and the watcher for powered-off nodes

**2026-12-07**, cluster `gt4` in us-central1 (1 control node and 2 `small` `web`) with PostgreSQL, MySQL and Redis on the platform, backups on Cloudflare R2 and agent 0.1.17.

- **`apply` with the platform:** cluster, disks and the three databases in 7 min 26 s.
- **PostgreSQL:** 300 rows; `postgres-backup` in 32 s and `postgres-restore` into another database (`blog2`) in 2 min 13 s, with the same checksum.
- **MySQL:** 250 rows; `mysql-backup` in 22 s and `mysql-restore` into `tienda2` in 38 s, with the same checksum.
- **Redis** (Valkey): a key saved on its disk.
- **Powering off a node** (`gcloud compute instances stop` on the one that had MySQL and Redis): Google powers off in an orderly way, so Talos drained the node and the disks were released by themselves. MySQL and Redis came back on the other node after 1 min 40 s, with their data.
- **The watcher for powered-off nodes** asked Google with the disks key: Google reported the machine as `TERMINATED` and the watcher marked the node 49 s after it stopped responding. When it was powered on, the node came back in 28 s and the watcher removed the mark. Here it was not needed, because the disks had already been released; it is useful when a machine goes down without an orderly shutdown, something Google does not let you cause.
- **`destroy --delete-volumes`:** 16 resources and 6 disks in 2 min 20 s; nothing was left.

### A node that goes down without draining, and a replica between clusters

**2026-12-07**, with agent 0.1.17 and then 0.1.18.

**Going down without draining** (cluster `gt5`: 1 control node, 2 `web`, MySQL with 200 rows). `talosctl shutdown --force` powers off without draining the node; even so, Talos stops the pods before powering off.

- **Without the watcher, the first time, MySQL did not come back in 30 minutes.** Google's disk driver was running on the down node. Kubernetes never recreates the pod of a StatefulSet whose node does not respond, so nobody was left to move disks: MySQL's disk stayed attached to the powered-off machine. After 6 minutes Kubernetes stopped waiting, but without a driver it could not be attached on the other node.
- **When the watcher was turned on** it marked the node in 2 s (the machine was already `TERMINATED`). The driver was recreated on another node and MySQL came back with its 200 rows after 56 s.
- **Fixed:** on Google the disk driver now runs on the control plane, which is not powered off by the autoscaler. With that, another identical fall of the MySQL node: it came back on the other node in **34 s**, with its 200 rows. The watcher was not needed: with the driver alive, the disk was released while Talos was shutting down.
- What could not be caused on Google is a power cut: neither `stop` nor `shutdown --force` leaves the disks unreleased if the driver is still alive. For that case the watcher remains, tested by marking and unmarking.

**PostgreSQL replica between clusters** (`gt6` in us-central1, `gt7` in us-east1, backups on Cloudflare R2):

- `gt7` in **us-east1, which has no zone `a`**: stardust used `<region>-a` by default and could not have deployed there or in europe-west1. Fixed: the first zone the region does have (`-b` in those two); the agent uses it since version 0.1.18. With that, `gt7` deployed in 2 min 41 s.
- `postgres` on `gt7` in 65 s and `postgres-replica` from `gt6`'s backups in 2 min 6 s. With 400 rows on `gt6`, 100 more reached `gt7` after 34 s.
- After destroying `gt6` and its disks (1 min 39 s), `postgres-promote` on `gt7` took 66 s; the database had the 500 rows and accepted writes.
- `destroy` of both, with their disks: nothing was left.

### Autoscaler with a custom role instead of `securityAdmin`

**2026-12-08**, with agent 0.1.18. Before, the autoscaler had `roles/compute.securityAdmin` only to change the addresses in the firewall rules, but that role also lets it create and delete any firewall in the project.

- **Measured with a test rule** and the autoscaler's key: with a custom role that only had `compute.firewalls.update`, Google refused to change the rule: it also asks for `compute.networks.updatePolicy` on the network. With both, it changed it, and refused to create another rule and to delete that one (403 on `compute.firewalls.create` and `compute.firewalls.delete`). Google took about 2 minutes to apply each role change.
- **Real autoscaling** (`gt3`: 1 control node, `web` pool of 1 to 2 behind a load balancer), with the custom role (`stardustFirewallRules`) instead of `securityAdmin`: with 3 pods that did not fit, `gt3-web-2` was `Ready` after **87 s**, on the first attempt, and the rules ended up with its address. With no load, it was removed after 13 min 14 s (10 of them, Cluster Autoscaler's wait): the machine, its address and its Kubernetes node were deleted and the rules went back to 2 addresses. No 403 in the autoscaler's log.
- `check` no longer asks the autoscaler to create or delete firewalls, only to update them.
- `destroy` deleted the 20 resources; nothing was left.

### `gcp_setup`: preparing the project with no manual steps

**2026-12-08**, through the MCP as an agent would do it, with the person's `gcloud` session.

- **New project:** the plan for a project that did not exist (`gsb-c6848c`) stopped at billing: the test `gcloud` account cannot use any billing account (it does not have *Billing Account User*, although it sees `stardust-pruebas` with billing). The message explains it and says what to do. Creating the project and linking billing remains untested (see `TODO.md`).
- **`stardust-pruebas` with what was done by hand deleted** (the 3 service accounts, the custom role and the Talos image), for the cluster `gsb` with volumes and autoscaling. The plan said: recover the role (deleted minutes ago; Google does not allow creating another with the same id for 7 days), create the 3 accounts with their roles and keys, and upload the image. `gcp_setup_apply` did it in **4 min 19 s**, on the first attempt; almost all of it was the image. No temporary bucket was left.
- `check` accepted the 3 new keys, with all permissions, and a second plan said there was nothing left to do.
- `gcloud` was not on the `PATH`: stardust found it in the installer's folder.
- On the first attempt, Google answered 429 to the billing accounts list: the `gcloud` session shares a quota with all `gcloud` users. It is now retried.
- With the accounts already created, `gcp-setup` from the CLI for the principal `gsa` only made a new key for each. Once it failed with `ECONNRESET` while reading billing, before creating anything; reads are now retried.
- The keys were used in the full standby on Google ([standby.md](standby.md#on-google-cloud-with-a-witnesss-dns)), with no permission failures.

### Deploy without a load balancer, with `publicIpAdmin` instead of `loadBalancerAdmin`

**2026-12-08.** The deploy account asked for `roles/compute.loadBalancerAdmin` even if the cluster had no load balancer, only because of each node's reserved address. Now it asks for `roles/compute.publicIpAdmin`, and `loadBalancerAdmin` only with a load balancer.

- `loadBalancerAdmin` was removed from `stardust-deploy`. `gcp_setup` for the cluster `gnl` (1 control node and 1 `web`, without a load balancer) said that only `publicIpAdmin` was missing, gave it and made a new key.
- `check` failed right after with "Google does not accept this key": a new key takes a few seconds to be valid. Fixed: `gcp_setup` waits until Google accepts each key.
- `apply`: 13 resources in 1 min 55 s, without any permission errors; the 2 nodes `Ready` 1 minute later. `destroy`: 13 resources in 56 s. Nothing was left.

### Deploy without waiting for the API load balancer

**2026-12-08.** A cluster with 3 control nodes (`gha`: 3 control and 2 `web`, with an API load balancer and a group one) took **5 min 49 s** in `apply`. Measured with a watcher that noted each milestone:

| Milestone | Seconds from the start |
|---|---|
| OpenTofu finishes | 219 |
| The API answers directly on a control node | 221 |
| The 5 nodes `Ready` | 330 |
| The API answers through Google's global load balancer | 346 |

The nodes do not need the load balancer (they talk over the private network), but `apply` used the load balancer's address and waited 2 minutes for it. Now, while it does not answer, `apply` talks to a control node directly (on port 6443, open to `adminCidrs`; the API certificate names its address) and leaves a mark. When done, if the load balancer already answers, it puts it back in the kubeconfig; if not, it says so, and the next `plan` or `apply` puts it back.

- With the change, the same `apply`: **3 min 22 s**, finishing as soon as OpenTofu finishes. It warned that the kubeconfig pointed to a node; a later `plan`, with the load balancer already answering, put it back and removed the mark.
- The first attempt lost 80 s: each load balancer test went through `kubectl`'s retries. Now it is a single attempt.
- `destroy` worked with the kubeconfig pointing to the node. Nothing was left.
- In a cluster with a platform or apps, what is inside takes longer than the load balancer's wait, so when it finishes it already answers.

### API access only from `adminCidrs` and the nodes

**2026-12-08**, with agent 0.1.24, in the project `stardust-pruebas` (cluster `gha`: 3 control nodes and a `web` group of 2 to 3 with autoscaling, two load balancers).

- **Deploy:** `apply` created the 36 resources, with the policy `gha-api` attached to the API load balancer, in 4 min 38 s. The policy ended up with one rule that allows the 7 addresses (the 2 in `adminCidrs` and the 5 of the nodes) and another that rejects the rest.
- **From an `adminCidrs` address:** the API answered through the load balancer (HTTP 401 without credentials) about 2 minutes after `apply` finished, which is how long Google's load balancer takes to start answering.
- **From outside:** from 5 places (Brazil, Indonesia, Russia and two in the United States, with check-host.net) the connection was cut without a response.
- **From the nodes:** a pod reached the API through the load balancer (HTTP 401): the nodes go out with their public address, which is the one the policy lists.
- **Autoscaling:** with a pod that did not fit, `gha-web-3` was `Ready` in about 100 s and the policy went to 8 addresses. When the load was removed, it deleted a node (`gha-web-1`) after 13 min 20 s and the policy went back to 7 addresses; the API kept answering and the autoscaler's log had no rejection.
- **Permissions, measured with `check`:** the deploy account needs only the roles it already had (`securityAdmin` and `loadBalancerAdmin` cover creating, changing, deleting and attaching the policy). The autoscaler needs only `compute.securityPolicies.update` in its custom role; it does not need to attach the policy to the load balancer.
- **`gcp_setup` in a project that already had the role:** it added the missing permission. With a `gcloud` account that does not own the project, Google answered 403 and changed nothing.

Not tested: more than 10 addresses (two allow rules), changing `adminCidrs` with the cluster running, and a cluster created with an agent older than 0.1.24 (its autoscaler does not know the policy: you have to update it with `rollout` before it scales).

## The most uncertain

- **Default network.** The project's `default` network is used. If your organization removed it, the deploy fails.
- **Load balancer ports.** Those of a group load balancer must be among the ones Google's TCP proxy accepts (80 and 443 work; 443 tested).
- **Prices of custom types outside the United States.** The regional surcharge was taken from the predefined types.
