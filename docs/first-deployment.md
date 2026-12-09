# First deployment on Hetzner

This guide brings up the cluster in [`examples/hetzner-small.yaml`](../examples/hetzner-small.yaml) (1 control plane and 2 nodes, about 25 EUR a month, which Hetzner bills by the hour), scales it without downtime and deletes it. You do it from your computer: stardust needs to reach the nodes on ports 50000 (Talos) and 6443 (Kubernetes).

This is the first real test of stardust. If something fails, save the full output of the command.

## 1. Prepare

Install:

- Bun 1.4.6 canary or later (`bun upgrade --canary`)
- [OpenTofu](https://opentofu.org/docs/intro/install/) 1.8 or later
- [kubectl](https://kubernetes.io/docs/tasks/tools/)
- [hcloud-upload-image](https://github.com/apricote/hcloud-upload-image) (v1.5.0 or later)

In Hetzner Cloud, create an **empty project just for tests** and, inside it, an API token with read and write permission (Security → API tokens).

```bash
git clone https://github.com/argenisleon/stardust && cd stardust
bun install
export HCLOUD_TOKEN=...   # the token of the test project
```

## 2. Upload the Talos image

Hetzner does not import images from a URL, so the Talos image is uploaded once as a snapshot with the label `os=talos`. The tool creates a temporary server, writes the image and deletes it (it takes a few minutes):

```bash
hcloud-upload-image upload \
  --image-url "https://factory.talos.dev/image/376567988ad370138ad8b2698212367b8edcb69b5fd68c80be1f2ec7d603b4ba/v1.14.7/hcloud-amd64.raw.xz" \
  --architecture x86 \
  --compression xz \
  --labels os=talos
```

The version in the URL (`v1.14.7`) must match the one in stardust (`CATALOG.talosVersion` in `src/catalog.ts`, or `talosVersion` in the spec).

## 3. Write the spec

```bash
cp examples/hetzner-small.yaml stardust.yaml
curl -s https://ifconfig.me    # your public IP
```

In `stardust.yaml`, put that IP in `adminCidrs` (for example `["198.51.100.23/32"]`). Only that IP will be able to manage the cluster.

```bash
bun run cli -- validate stardust.yaml
bun run cli -- diagram  stardust.yaml
bun run cli -- cost     stardust.yaml
```

## 4. Deploy

```bash
bun run cli -- plan stardust.yaml
```

Review the list of resources and copy the `planId`. Then:

```bash
bun run cli -- apply stardust.yaml --plan-id <planId>
```

It takes between 5 and 10 minutes: it creates the servers, applies the Talos configuration, starts the cluster and installs metrics-server.

## 5. Check

```bash
cd .stardust/demo
tofu output -raw kubeconfig > kubeconfig && chmod 600 kubeconfig
export KUBECONFIG=$PWD/kubeconfig
kubectl get nodes -o wide      # 3 nodes in Ready
kubectl top nodes              # metrics-server answers (it can take 1–2 minutes)
cd ../..
```

## 6. Scale without downtime

Deploy a test application with 2 replicas and leave it answering:

```bash
kubectl create deployment hello --image=nginx --replicas=2
kubectl expose deployment hello --port=80 --type=NodePort
kubectl get pods -o wide
```

Scale the `web` pool from `small` to `medium`:

```bash
bun run cli -- scale   stardust.yaml --pool web --size medium --write
bun run cli -- rollout stardust.yaml                                   # review the steps and copy the id
bun run cli -- rollout stardust.yaml --run --rollout-id <id>
```

In another terminal, while it runs:

```bash
kubectl get nodes -w
```

When it finishes, the two `web` nodes must be `cx33`, and `hello` must never have been without at least one ready pod.

## 7. Delete everything

```bash
bun run cli -- destroy stardust.yaml --yes
```

Also delete the Talos snapshot in the Hetzner console if you will not reuse it (it costs cents a month) and check that the project is empty.

## What to report

- Whether each step worked and how long it took.
- The full output of any error.
- In step 6: whether any `hello` pod was left out, and whether Hetzner resized the servers or recreated them (stardust stops if it would recreate them).
