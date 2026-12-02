---
name: stardust-design
description: Design, diagram, cost, deploy and scale self-managed Kubernetes clusters (Talos Linux on plain virtual machines) across Hetzner, Vultr and DigitalOcean using the stardust MCP tools. Use when the user wants to design or change cloud infrastructure with stardust, asks for an infrastructure diagram or cost estimate of a stardust spec, or wants to scale a cluster horizontally (more nodes) or vertically (bigger nodes).
---

# Designing infrastructure with stardust

Stardust describes a whole cluster in one YAML spec. Every tool takes that spec as text; the spec file in the user's repository is the source of truth. Nothing in the cloud changes until `apply`.

Stardust uses only cloud primitives: virtual machines, firewalls, load balancers. Kubernetes itself is installed and owned by the user (Talos Linux). Never propose managed Kubernetes or managed databases.

Reply in the user's language.

## Workflow

1. **Understand the need.** Ask only what you cannot infer: what runs on the cluster, expected load, where the users are, whether downtime is acceptable (decides 1 or 3 control plane nodes), monthly budget, and the public IP that will administer the cluster (`adminCidrs`).
2. **Read the catalog.** Call `catalog` for sizes, regions and prices. Do not quote prices from memory.
3. **Write the spec** (format below). Prefer one provider unless the user has a reason for several: nodes in different providers are joined over a WireGuard mesh, which adds latency and has not been tested on real clouds yet.
4. **Validate.** Call `validate`. Fix every error; explain every warning to the user in plain words.
5. **Show the design.** Call `diagram` and `estimate`, and show the user the Mermaid diagram as a `mermaid` code block together with the cost table. When there is a real choice (provider, region, 1 or 3 control plane nodes), show two options side by side with their cost and say which you recommend.
6. **Save the spec** to a file in the user's repository (for example `stardust.yaml`) once they agree.
7. **Plan.** Call `plan`. Summarize what will be created, changed, replaced and deleted. Call out anything that is replaced or deleted.
8. **Apply only on explicit approval.** `apply` creates real machines and costs money. Call it only after the user has seen that plan and said yes to it, and pass the plan id from that plan. If anything changed since, plan again.

## Scaling

Scaling is a change to the spec, then plan and apply as above.

- **Horizontal** (more or fewer nodes): `scale` with `count`.
- **Vertical** (bigger or smaller nodes): `scale` with `size`.

`scale` returns the new spec, the cost before and after, warnings, and a diagram with the affected nodes highlighted. Show the diagram and the cost difference, and relay every warning before planning. In particular:

- Scaling in deletes machines: the nodes must be drained first.
- Resizing reboots every node of the group at once; rolling resize is not automated yet. For a pool that must stay up, add a new pool at the new size, move the workloads, then remove the old pool.
- Change the control plane count one step at a time (1 → 3 → 5).

Scaling pods (replicas, CPU and memory requests) is done inside Kubernetes, not with stardust.

## Spec format

```yaml
name: demo                       # lowercase, letters digits hyphens
adminCidrs: ["203.0.113.7/32"]   # who may reach the Talos and Kubernetes APIs; never 0.0.0.0/0
controlPlane:
  provider: hetzner              # hetzner | vultr | digitalocean
  region: nbg1
  size: small                    # small | medium | large
  count: 1                       # 1, 3 or 5; 3 or more adds an API load balancer
pools:
  - name: web
    provider: hetzner
    region: nbg1
    size: small
    count: 2
    loadBalancer:                # optional public load balancer for this pool
      ports:
        - { listen: 443, target: 30443 }
providers:
  digitalocean:
    sshKeys: ["12345678"]        # required when any node is on DigitalOcean
  hetzner:
    imageSelector: os=talos      # label of the Talos snapshot; this is the default
```

Optional top-level fields: `talosVersion` (for example `v1.14.7`) and `kubernetesVersion`.

## Before the first apply

Tell the user what they must prepare; stardust does not do these yet:

- Provider tokens in the environment of the MCP server: `HCLOUD_TOKEN`, `VULTR_API_KEY`, `DIGITALOCEAN_TOKEN`.
- **Hetzner:** a Talos snapshot labelled `os=talos` must exist in the project (Hetzner cannot import an image from a URL).
- **DigitalOcean:** an SSH key in the account, listed in `providers.digitalocean.sshKeys`.
- OpenTofu installed where the MCP server runs.
