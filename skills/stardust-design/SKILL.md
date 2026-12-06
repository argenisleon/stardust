---
name: stardust-design
description: Design, diagram, cost, deploy and scale self-managed Kubernetes clusters (Talos Linux on plain virtual machines) on Hetzner, Vultr, DigitalOcean and Google Cloud, one cluster per provider, using the stardust MCP tools. Use when the user wants to design or change cloud infrastructure with stardust, asks for an infrastructure diagram or cost estimate of a stardust spec, or wants to scale a cluster horizontally (more nodes) or vertically (bigger nodes).
---

# Designing infrastructure with stardust

Stardust describes a whole cluster in one YAML spec. Every tool takes that spec as text; the spec file in the user's repository is the source of truth. Nothing in the cloud changes until `apply`.

Stardust uses only cloud primitives: virtual machines, firewalls, load balancers. Kubernetes itself is installed and owned by the user (Talos Linux). Never propose managed Kubernetes or managed databases.

Reply in the user's language.

## Workflow

1. **Understand the need.** Ask only what you cannot infer: what runs on the cluster, expected load, where the users are, whether downtime is acceptable (decides 1 or 3 control plane nodes), monthly budget, and the public IP that will administer the cluster (`adminCidrs`).
2. **Read the catalog.** Call `catalog` for sizes, regions and prices. Do not quote prices from memory.
3. **Write the spec** (format below). A cluster lives in one provider and one region. To be on several providers, write one spec per provider (one cluster each) and suggest spreading traffic between them with DNS.
4. **Validate.** Call `validate`. Fix every error; explain every warning to the user in plain words.
5. **Show the design.** Call `diagram` and `estimate`, and show the user the Mermaid diagram as a `mermaid` code block together with the cost table. When there is a real choice (provider, region, 1 or 3 control plane nodes), show two options side by side with their cost and say which you recommend.
6. **Save the spec** to a file in the user's repository (for example `stardust.yaml`) once they agree.
7. **Plan** (first deployment only; for a running cluster see the next section). Call `plan`. Summarize what will be created, changed, replaced and deleted. Call out anything that is replaced or deleted.
8. **Apply only on explicit approval.** `apply` creates real machines and costs money. Call it only after the user has seen that plan and said yes to it, and pass the plan id from that plan. If anything changed since, plan again.

## Scaling and other changes to a running cluster

Everything must stay online while scaling. Never use `plan` and `apply` to change a running cluster: they resize or delete all nodes of a group at once. Use the rollout tools.

1. Call `scale` with `count` (horizontal) and/or `size` (vertical). Show the diagram with the affected nodes highlighted and the cost before and after.
2. Call `rollout_plan` with the new spec. It returns the ordered steps (add nodes first, drain and resize one node at a time behind a temporary node, drain before removing) and a rollout id, or the reasons the change cannot be made online.
3. Show the steps. Call `rollout_run` with that id only after the user approves them. It takes several minutes per node.
4. Save the new spec to the user's file once the rollout completes.

When a rollout is refused, explain the reason and the way out; do not bypass it on your own:

- **A workload has a single replica:** ask the user to run it with at least 2 replicas. Set `allowDisruption` only if they accept that workload being briefly offline.
- **Single control plane node being resized:** the Kubernetes API is offline while it reboots; workloads keep running. Set `allowControlPlaneOutage` only if the user accepts that.
- **Moving the cluster to another provider or region:** create a new cluster there with its own spec, move the workloads, then remove the old cluster.
- **Changing the control plane count or the Talos or Kubernetes version:** not supported online yet; say so.
- **Resizing down on Vultr:** Vultr only resizes up. Suggest a new pool of the smaller size, moving the workloads, then removing the old pool.

Resizing down on Hetzner and DigitalOcean works only down to the size each node was created with (resizes keep the disk); pass on the warning `scale` returns. Google Cloud can resize to any size.

### Automatic node scaling

When load varies, give the pool `autoscale: { min, max }` instead of resizing it by hand: the cluster then adds nodes when pods do not fit and removes nodes that sit nearly empty. It uses only plain machines (no cloud autoscaling groups, no managed Kubernetes) and works the same on every provider.

- `max` is the spending cap; `estimate` shows the cluster cost at the minimum and at the maximum. Show both.
- `min` is at least 1. New machines take a minute or two, so for sudden peaks keep headroom in `min`.
- `scale` refuses a node count for an autoscaled pool; change `min` and `max` in the spec and roll it out. Changing `size` works as for any pool, and the rollout pauses automatic scaling while it runs.
- It keeps a token of its own in the cluster (`STARDUST_AUTOSCALER_TOKEN`, a secret in kube-system), never the deploy token; `requirements` lists its permissions and `check` tries it. It also needs the agent image to be published.
- Pair it with a `HorizontalPodAutoscaler`: that one adds pods, this one adds the nodes for them.

Scaling pods (replicas, CPU and memory requests) is done inside Kubernetes, not with stardust. Every stardust cluster ships with metrics-server, so a `HorizontalPodAutoscaler` works out of the box; suggest one when the user expects variable load. Pods only spread over nodes that exist: if the autoscaler may need more capacity than the pool has, scale the pool too.

## Spec format

```yaml
name: demo                       # lowercase, letters digits hyphens
provider: hetzner                # hetzner | vultr | digitalocean | gcp; one provider per cluster
region: nbg1
adminCidrs: ["203.0.113.7/32"]   # who may reach the Talos and Kubernetes APIs; never 0.0.0.0/0
controlPlane:
  size: small                    # small | medium | large
  count: 1                       # 1, 3 or 5; 3 or more adds an API load balancer
pools:
  - name: web
    size: small
    count: 2
    loadBalancer:                # optional public load balancer for this pool
      ports:
        - { listen: 443, target: 30443 }
    autoscale: { min: 2, max: 10 }   # optional: the cluster adds and removes nodes by load; count is then the initial size
providers:
  digitalocean:
    sshKeys: ["12345678"]        # required when any node is on DigitalOcean
  hetzner:
    imageSelector: os=talos      # label of the Talos snapshot; this is the default
```

Optional top-level fields: `talosVersion` (for example `v1.14.7`) and `kubernetesVersion`.

## Before the first apply

Call `requirements` with the spec and show the result: it lists every token and key the spec needs, the only permissions to give each, where to create it, and which are already set. Ask the user to create each token with only those permissions, never with full access: some are kept inside the cluster. Then call `credentials`: it opens a page on the user's computer where they paste the tokens, saved encrypted there. Never ask the user to paste a token in the chat. When they say they saved, call `check`: it tries each token against its provider, only reading, and says which are invalid, which lack a permission and which have more than needed. Show the user what failed and have them fix that token before `plan`.

Also tell the user what they must prepare; stardust does not do these yet:

- **Hetzner:** a Talos snapshot labelled `os=talos` must exist in the project (Hetzner cannot import an image from a URL).
- **DigitalOcean:** an SSH key in the account, listed in `providers.digitalocean.sshKeys`.
- **Google Cloud:** the Talos image uploaded once to the project (named `talos-v1-14-7` for Talos v1.14.7, or set `providers.gcp.image`). It costs several times more than the others: the machine, plus a public address and a disk billed per node. Always show `estimate` before proposing it.
- OpenTofu installed where the MCP server runs, and kubectl for rollouts.
