# First deployment on DigitalOcean

This guide brings up the cluster in [`examples/digitalocean-small.yaml`](../examples/digitalocean-small.yaml): 1 control plane node and 2 worker nodes, without a load balancer. It costs about 72 USD per month, which DigitalOcean bills by the hour (about 0.10 USD per hour), so an afternoon test costs cents if you delete it when done.

You do it from your computer: stardust needs to reach the nodes on ports 50000 (Talos) and 6443 (Kubernetes).

> **Tested in full on a real account on December 2, 2026.** The results and what is left to test are at the end. If something fails, save the full output of the command.

## 1. Prepare

Install:

- Bun 1.4.6 canary or later (`bun upgrade --canary`)
- [OpenTofu](https://opentofu.org/docs/intro/install/) 1.8 or later
- [kubectl](https://kubernetes.io/docs/tasks/tools/)

On DigitalOcean:

1. Create a **project or team just for tests**, so it is easy to see and delete what stardust creates.
2. Create an API token (API → Tokens → Generate New Token) with *Custom Scopes* and the permissions in [`tokens.md`](tokens.md#digitalocean); `bun run cli -- requirements` gives the exact list for your spec. With fewer permissions, `apply` fails with a 403 error.
3. You do not need to upload an SSH key: DigitalOcean asks for one to create machines from a custom image, even though Talos does not use SSH, and without `providers.digitalocean.sshKeys` the cluster creates one of its own that nobody uses (the token then needs `ssh_key: create, read, delete`). If you prefer to use one from your account, put its fingerprint in `sshKeys`.

```bash
git clone https://github.com/argenisleon/stardust && cd stardust
git checkout master
bun install
export DIGITALOCEAN_TOKEN=...   # the test token
```

## 2. Write the spec

```bash
cp examples/digitalocean-small.yaml stardust.yaml
curl -s https://ifconfig.me    # your public IP
```

In `stardust.yaml`:

- In `adminCidrs`, put your public IP, for example `["198.51.100.23/32"]`. Only that IP will be able to manage the cluster.
  Check first that your IP does not change: run the `curl` above several times. If your network goes out through several IPs, some connections will be rejected. Avoid `0.0.0.0/0`: the Talos API asks for no authentication until each node receives its configuration.
- `providers.digitalocean.sshKeys` is optional: remove it so the cluster creates its own key, or put the fingerprint of one from your account.

```bash
bun run cli -- validate stardust.yaml
bun run cli -- diagram  stardust.yaml
bun run cli -- cost     stardust.yaml
```

## 3. Deploy

```bash
bun run cli -- plan stardust.yaml
```

Review the list of resources and copy the `planId`. Then:

```bash
bun run cli -- apply stardust.yaml --plan-id <planId>
```

You do not have to upload the Talos image by hand: stardust registers it in your account from the Talos image factory. That step took between 1 and 2.5 minutes in the tests; the full deploy, about 3.

## 4. Check

```bash
export KUBECONFIG=$PWD/.stardust/demo-do/kubeconfig
kubectl get nodes -o wide      # 3 nodes Ready
kubectl top nodes              # metrics-server answers (may take 1–2 minutes)
```

## 5. Scale without downtime

Deploy a test application with 2 replicas:

```bash
kubectl create deployment hello --image=nginx --replicas=2
kubectl get pods -o wide
```

**Horizontal** (from 2 to 3 nodes):

```bash
bun run cli -- scale   stardust.yaml --pool web --count 3 --write
bun run cli -- rollout stardust.yaml                                   # review the steps and copy the id
bun run cli -- rollout stardust.yaml --run --rollout-id <id>
```

**Vertical** (from `small` to `medium`):

```bash
bun run cli -- scale   stardust.yaml --pool web --size medium --write
bun run cli -- rollout stardust.yaml
bun run cli -- rollout stardust.yaml --run --rollout-id <id>
```

In another terminal, while it runs, `kubectl get nodes -w` shows the nodes coming in and out. When it finishes, `hello` must not have gone without at least one ready pod.

## 6. Delete everything

```bash
bun run cli -- destroy stardust.yaml --yes
```

Then check in the DigitalOcean dashboard that no machines (*droplets*), custom images (Images → Custom Images), firewalls or `stardust-demo-do` tags are left.

From Claude Code, the `stardust-deploy` skill does it with the MCP tools `destroy_plan` (shows what is deleted, disks included, and gives an identifier) and `destroy` (deletes only with that identifier and with your answer about the disks). Tested on 2026-12-06 with a cluster with a load balancer: `destroy_plan` listed what was going to be deleted and `destroy` deleted the 13 resources leaving nothing in the account.

## If something fails halfway

Machines already created keep being billed. `destroy` deletes what the state knows about; delete whatever is left in the dashboard.

If the machines disappear outside stardust (deleted in the dashboard, a lost region), the state the cluster kept can no longer be read: `plan`, `apply` and `destroy` fail. `restore-state` (or, from Claude Code, `restore_state_plan` and `restore_state`) recovers it from the copy on disk that each `apply` and `rollout` leaves, and then `destroy` deletes what was left. Tested on 2026-12-06 through the MCP: with the two machines of `mcpstate-do` deleted from the DigitalOcean API, `restore_state_plan` said the age of the copy and that the cluster did not respond; after `restore_state`, `destroy` with `volumes: keep` deleted the firewalls, the image and the tag that were left. The test found that `destroy` hung looking for the volumes driver in a cluster that no longer exists (`kubectl get csidriver` queries the API first with no time limit); it now uses a direct request with a limit.

With a group with `autoscale`, the cluster's autoscaler writes the state every time it adds or removes a node, and OpenTofu rejects a plan made earlier ("Saved plan is stale"). `apply` then pauses the autoscaler and plans again: if the same changes come out that were reviewed, it applies them; if not, it asks for a new plan. Tested on 2026-12-06: a plan with no changes made before the autoscaler added `web-2` was applied with "planned again with the same changes", and `web-2` stayed in the cluster.

## What is already tested on a real account

With Talos 1.14.7, Kubernetes 1.37.0 and the `nyc3` region:

| Step | Result | Time |
|---|---|---|
| Talos image | DigitalOcean imports it from the image factory | 1–2.5 min |
| Deploy | 14 resources, 3 nodes `Ready` | 1 min 50 s, plus boot |
| Network | `kubectl top nodes`, traffic between pods on different nodes, service and DNS | – |
| Horizontal (2 → 3) | `hello` always with 2 ready pods | 1 min 5 s |
| Vertical (`small` → `medium`) | DigitalOcean resizes without recreating; `hello` never went below 1 ready pod. Done before stardust kept the disk (`resize_disk = false`): the disk grew and those nodes could no longer go back to `small` | 5 min 37 s |
| `destroy` | 16 of 16 resources | 28 s |

The test was done with `adminCidrs: ["0.0.0.0/0"]` because the outgoing network alternated between two IPs.

### Resizing up and back

On December 4, 2026, with [`examples/digitalocean-small.yaml`](../examples/digitalocean-small.yaml) (1 control node and 2 worker nodes, `nyc3`):

| Step | Result | Time |
|---|---|---|
| Add `resize_disk = false` to a cluster created without it | Only in-place changes; no node is recreated or restarted (same `bootID`) | < 1 min |
| `rollout` of the `web` group, `small` → `medium` | `s-4vcpu-8gb`, Kubernetes sees 4 CPU and 8 GB; the disk stays at 80 GB | 4 min 14 s |
| `rollout` of the `web` group, `medium` → `small` | DigitalOcean accepts it; `s-2vcpu-4gb`, 2 CPU and 4 GB | 4 min 14 s |
| `destroy` | 14 of 14 resources | 28 s |

`plan` warns that it resizes machines even if the only change is `resize_disk`; you can ignore it in that case.

### High availability

With [`examples/digitalocean-ha.yaml`](../examples/digitalocean-ha.yaml) (3 control nodes, 2 worker nodes and 2 load balancers), an nginx app with 3 replicas behind the load balancer and 20 clients at once, each request on a new connection:

| Step | Requests to the app | API checks | Time |
|---|---|---|---|
| Deploy | – | – | 4 min 58 s |
| Horizontal (2 → 3) | 13,545, no failures | 128, no failures | 1 min 4 s |
| Vertical (`small` → `medium`) | 81,065, no failures | 770, no failures | 12 min 43 s |
| Control plane (`small` → `medium`) | 67,337, no failures | 638, no failures | 10 min 21 s |
| `destroy` | – | – | 28 s (22 of 22) |

- `rollout` takes each node out of the load balancer before restarting or deleting it. An earlier test without that step, with requests one at a time, lost 16 of 929 in the vertical one and 19 of 362 API checks in the control plane.
- The load balancer's waits make the vertical one take more than double what it takes without them (5 min 22 s).
- After each control node restart, etcd took between 12 and 22 s longer than `Ready` to respond. `rollout` waits for etcd before touching the next one.
- The API load balancer only admits `adminCidrs` and the nodes: from another IP it did not respond.
- The state moved to the cluster when `apply` finished.

During a control plane `rollout`, your computer must reach port 6443 of each control node, not just the load balancer. If your network goes out through several IPs, run stardust from a machine with its own IP.

**A network with two exits to the internet** (two providers, or a router that splits between them) changes its public IP from one connection to the next. With only one of them in `adminCidrs`, some connections to the API time out (`dial tcp …:6443: … did not properly respond`), and OpenTofu may fail halfway through an `apply` when reading the state. Put all of them in `adminCidrs`; check which they are by requesting `curl https://api.ipify.org` several times. Found on 2026-12-06: the network went out through two IPs, and with both in the list 8 of 8 connections answered.

If a `rollout` is cut off, a node may be left drained and outside the load balancer; check the nodes with `kubectl get nodes` before repeating it.

### Autoscaling

With [`examples/digitalocean-autoscale.yaml`](../examples/digitalocean-autoscale.yaml) (1 control node and a group of 2 to 4 nodes behind a load balancer), the image `stardust-agent:0.1.0` and 20 clients at once:

| Step | Result | Time |
|---|---|---|
| Deploy | 15 resources | 4 min 8 s |
| Up (2 → 4) | When creating pods that did not fit | 62 s until the 4 nodes `Ready` |
| Down (4 → 2) | When removing those pods | 12 min 26 s, about 10 of Cluster Autoscaler's wait |
| Requests to the app | 93,533 in about 16 min, no failures | – |
| `destroy` | 15 of 15 | 29 s |

- The first attempt did not start: the agent's probe called the pod's IP and the agent only listens on `127.0.0.1`. It was fixed and reinstalled on the same cluster.
- The two removed nodes had no app pods, although the load balancer sent them traffic.
- In this test the agent was stopped by hand before `destroy`. Now `destroy` stops it by itself and waits for it to finish; that has not been tested for real yet.

## What is left to test

- **Autoscaling:** shrinking nodes that run app pods, and an agent `apply` that fails halfway.
- **Long connections.** Those that last more than 30 s might be cut when taking a node out of the load balancer.

## What to report

- Whether each step worked and how long it took.
- The full output of any error.
- In step 5: whether any `hello` pod was left out of service.
