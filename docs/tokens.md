# Tokens and their permissions

Which credentials stardust asks for, which permissions to tick on each, and which were checked in a real test.

The exact list for **your** spec is given by `requirements` (MCP, or `bun run cli -- requirements stardust.yaml`): it only asks for what that spec creates. This page is the full reference; if it differs from `requirements`, `requirements` wins (it comes from `src/requirements.ts`) and this page is out of date. A test (`test/requirements.test.ts`) checks that every DigitalOcean, Vultr, Cloudflare and witness permission the code asks for appears here.

After you create them, `check` tests each token against its provider, read-only: whether it is valid, whether it lacks any read permission and whether it has extra permissions. With the same tokens, and without asking for any new permission, it also looks for the DigitalOcean SSH key (`ssh_key: read`, which the spec with `sshKeys` already asks for), the Talos snapshot in Hetzner and the Talos image in Google Cloud. In Google Cloud, reading images (`compute.images.get`) is not in the permission list: if the account does not have it, that lookup is skipped without failing.

## Where each token lives

| Token | Stays | What for |
|---|---|---|
| Deploy (`DIGITALOCEAN_TOKEN`, `HCLOUD_TOKEN`, `VULTR_API_KEY`, `GOOGLE_CREDENTIALS`) | Only on your machine | Create, change and delete the infrastructure (`plan`, `apply`, `destroy`, `rollout`) |
| `STARDUST_AUTOSCALER_TOKEN` | In the cluster | Lets the autoscaler create and delete machines of the groups with `autoscale` |
| `STARDUST_CSI_TOKEN` | In the cluster | Lets the cluster create, attach and delete disks (`platform.storage`) |
| `STARDUST_BACKUP_*` | In the cluster | Database backups |
| `STARDUST_REGISTRY_TOKEN` | In the cluster | Pull the apps' private images |
| `STARDUST_SECRETS_PASSWORD` | Only on your machine | Open the encrypted files (the apps' variables and saved credentials) |
| `STARDUST_CLOUDFLARE_TOKEN` | Only on your machine | The monitor in Cloudflare and the load balancer in front of a standby cluster |
| Witness token (`DIGITALOCEAN_TOKEN`, `HCLOUD_TOKEN`, `VULTR_API_KEY` or `GOOGLE_CREDENTIALS` of the witness spec) | Only on your machine | Create the witness machine, its fixed address, its firewall and, with telemetry, the metrics volume |

The cluster tokens must be **different** from the deploy one: if someone compromises the cluster they only get those, which cannot delete the account. `check` and `apply` reject a cluster token that is the same as the deploy one.

## Credentials in Infisical

stardust's tokens and passwords can live in [Infisical](https://infisical.com) (its cloud; the free plan is enough to start) instead of in `~/.stardust` or in the environment. This suits a team: each person signs in with their own account, is given access only to what they need, loses it when they leave, and Infisical records who read or changed what.

1. In Infisical, **a project only for stardust** (for example `<company>-infra`), with the exact names that `requirements` lists (`DIGITALOCEAN_TOKEN`, `STARDUST_CSI_TOKEN`, `STARDUST_BACKUP_*`, `STARDUST_REGISTRY_*`, `STARDUST_SECRETS_PASSWORD`…) in the matching environment (`prod` by default). Keep it separate from the one with the app's variables: whoever develops the app does not need the token that can delete the servers.
2. The CLI: `scoop bucket add org https://github.com/Infisical/scoop-infisical.git` and `scoop install infisical` on Windows, `brew install infisical/get-cli/infisical` on macOS. Then `infisical login`, which opens the browser; the session stays in the system keychain.
3. In the folder of your specs (or a parent one): `infisical init`, which writes `.infisical.yaml` with the project id. It holds no secrets and can go in the repository.

Before using a spec, the MCP and the CLI look for `.infisical.yaml` in the folder or its parents and take with `infisical export` everything in the project that is not already in the environment (that is why the project must hold only stardust's things). What is already in the environment wins. The Infisical environment is named by the spec, with `credentials: { infisical: staging }`: this way test and production each have their tokens in the same project, and stardust never uses those of one in the other ([environments.md](environments.md)). Without that, `STARDUST_INFISICAL_ENV` works, and if not, `prod`. If the CLI is missing, the session expired or something else is missing, stardust says so in its log and asks for it on the `credentials` page, as always.

**Browser with several accounts:** `infisical login` opens the browser's default profile. If the company account is in another profile, open `https://app.infisical.com/login?callback_port=<puerto>` in that profile (the port the CLI listens on) and accept Chrome's "access other apps and services on this device" prompt: it is the one that lets the page pass the session to the CLI. Check with `infisical login status` that the right organization was kept.

**Tested on December 7, 2026** with Infisical Cloud and DigitalOcean: the MCP started without any token in its environment, took the 9 of the linked project (`DIGITALOCEAN_TOKEN`, `STARDUST_CSI_TOKEN`, `STARDUST_BACKUP_*`, `STARDUST_REGISTRY_*`), and with them `requirements` and `check` passed, and so did `plan`, `apply` (10 min) and `destroy` of the cluster `gol-inf`. The first `infisical login` opened another Chrome profile and signed in with another account: hence the warning above.

The apps' variables can also come from Infisical: see `infisical` in [apps.md](apps.md#variables-in-infisical).

**One password for everything, only without Infisical.** `STARDUST_SECRETS_PASSWORD` encrypts the tokens in `~/.stardust` and also the apps' variable files (`secrets:`) in the repository: whoever has it to change an app variable can read the tokens if a copy of `~/.stardust` reaches them. With a team, the apps' variables go in their Infisical project (`infisical:` in the app) and the tokens in another one, only for stardust: each person gets access to the one they need and no password is shared. Decided on December 8, 2026, instead of splitting the password in two.

## DigitalOcean

All are created at <https://cloud.digitalocean.com/account/api/tokens> with **Custom Scopes**, never *Full Access*.

### `DIGITALOCEAN_TOKEN` (deploy)

| Scope | When |
|---|---|
| `droplet: create, read, update, delete` | Always |
| `firewall: create, read, update, delete` | Always |
| `tag: create, read, delete` | Always |
| `image: create, read, delete` | Without `cache` in the spec (uploads the cluster's Talos image) |
| `image: read` | With `cache` in the spec: the cache keeps the image and the cluster only reads it |
| `load_balancer: create, read, update, delete` | If the spec has a load balancer (3 control nodes, or a group behind one) |
| `ssh_key: create, read, delete` | Without `providers.digitalocean.sshKeys`: the cluster creates an SSH key of its own, which nobody uses (DigitalOcean asks for one on custom images, even though Talos has no SSH), and `destroy` deletes it |
| `ssh_key: read` | If the spec has `providers.digitalocean.sshKeys` (keys of the account) |
| `actions: read`, `regions: read`, `sizes: read`, `vpc: read` | Always |

It does not need `account: read`.

**The cluster's own SSH key, tested on December 8, 2026** with a token limited to the scopes above (without `sshKeys` in the spec, with autoscaler): `apply` created the key `stardust-sshown` and the 14 resources in 4 min 38 s, without any 403; under load, the autoscaler (agent 0.1.23, with `ssh_key: read`) created a third node in `Ready` after 84 s; `destroy` deleted the 16 resources and the key. `ssh_key: create, read, delete` is enough: `update` is not needed.

### `STARDUST_AUTOSCALER_TOKEN` (in the cluster)

The agent's OpenTofu reads all the cluster's resources, creates and deletes machines, and updates the group's load balancer and the firewall between the nodes. The latter lists the nodes by address, so each new machine changes it.

| Scope | When |
|---|---|
| `droplet: create, read, update, delete` | Always |
| `tag: create, read` | Always: a droplet with tags needs `tag: create` even if the tag already exists |
| `firewall: read, update` | Always |
| `image: read` | Always |
| `load_balancer: read, update` | If the group is behind a load balancer |
| `ssh_key: read` | Always: reads the key the droplets name, the account's or the cluster's own |
| `actions: read`, `regions: read`, `sizes: read`, `vpc: read` | Always |

It cannot create or delete firewalls, load balancers, tags or images.

### `STARDUST_CSI_TOKEN` (in the cluster)

| Scope |
|---|
| `block_storage: create, read, delete` |
| `block_storage_action: create, read` |
| `block_storage_snapshot: create, read, delete` |
| `tag: create, read` |
| `droplet: read`, `actions: read`, `account: read` |

`droplet: read` is also used by the [node watcher](volumes.md#watcher-for-powered-off-nodes) to know whether the machine of an unresponsive node is off.

It reaches the volumes of the **whole account**. To really isolate it, use a DigitalOcean team only for the cluster.

### `DIGITALOCEAN_TOKEN` of a cache

A cache spec ([cache.md](cache.md)) keeps its token apart from the clusters' (`requirements`, `credentials` and `check` accept its spec). It uploads, changes region of and deletes the account's Talos images.

| Scope | When |
|---|---|
| `image: create, read, update, delete` | Always |
| `actions: read`, `regions: read` | Always |
| `droplet: create, read, update, delete` | With `registry`: the registry machine |
| `reserved_ip: create, read, update, delete` | With `registry`: its fixed address |
| `firewall: create, read, update, delete` | With `registry` |
| `block_storage: create, read, update, delete`, `block_storage_action: create, read` | With `registry`: the images volume |
| `sizes: read`, `vpc: read` | With `registry` |

**Measured on December 8, 2026** with a token of only these permissions: it created the cache with its registry, grew its disk, added a region to the image and deleted it entirely. The deploy token with `image: read` also worked: DigitalOcean rejected its attempt to create an image (403), and with it a cluster with a load balancer that boots from the cache was deployed and destroyed. Not measured: whether any is extra (they were not removed one by one), and which permissions the panel adds on its own when these are ticked.

### What the panel does on its own

- When you tick `droplet: create`, DigitalOcean adds `vpc: read` and `snapshot: read` by itself, and ticks `droplet: read`. With `droplet: read` the token can also read `image`, `regions` and `sizes` even if they are not ticked; `check` does not count it as an extra permission.
- When you tick `update` or `create` of a resource, the panel ticks its `read` and does not let you remove it.
- Scopes cannot be edited after the token is generated: if one is missing, you have to create another token.

## Hetzner

`HCLOUD_TOKEN` and `STARDUST_AUTOSCALER_TOKEN`: **Read & Write**. Hetzner has no finer permissions: a token reaches its whole project. Create a project only for the cluster and the tokens inside it (Security → API tokens). The autoscaler's goes apart so it can be revoked without touching the deploy one. They are created at <https://console.hetzner.com/projects>.

## Vultr

An API key has the permissions of its user. Create a user for stardust with only these permissions, activate its key and, in *Access Control*, allow only your address (and the nodes' if there is autoscaling). They are created at <https://my.vultr.com/settings/#settingsapi>.

| Token | Permissions |
|---|---|
| `VULTR_API_KEY` | `instances`, `ISOs`, `firewall groups`, and `load balancers` if the spec has a load balancer |
| `STARDUST_AUTOSCALER_TOKEN` | The key of **another** user with `instances`, `ISOs: list, read`, `firewall groups: list, read, update`, and `load balancers` if the group is behind one; in *Access Control*, only the nodes' addresses. The autoscaler's OpenTofu reads the Talos ISO and the firewall, and each node it adds or removes changes the firewall rules: Vultr counts it as an `update` of the group, with no `create` or `delete` (measured 2026-12-07). |
| `STARDUST_CSI_TOKEN` (volumes) | The key of **another** user with `block storage`, `instances` and `VFS: list, read`; in *Access Control*, the nodes' addresses, which change when they are replaced |

The disk controller lists Vultr's file systems (VFS) before creating a disk, although it never creates one: without `VFS: list, read` the claims stay in `Pending` with a 403. `check` tests it.

**A limited key cannot read the account.** Vultr answers 403 to `/v2/account` with a user that only has these permissions (seen on December 7, 2026). `check` accepts the key as valid if it can read what it is meant for (`instances`, or `blocks` for the volumes key), and warns that it cannot list what else it allows.

**If your connection goes out through several addresses**, Vultr rejects the calls that arrive from one that is not in *Access Control* (`Unauthorized IP address: …`). `check` tells you which one it is; add them all.

### Let stardust create the Vultr users

Instead of creating the Vultr users, their permissions and their keys by hand, you can give stardust **one key** that creates them: `STARDUST_VULTR_SETUP_KEY`. It is the key of a service user (*Manage Organization → Users → Service User*) with a policy that allows only:

| Actions | What for |
|---|---|
| `account.user: Create, List, Read, Update, Delete` | Create the users, their keys and their *Access Control* |
| `iam.policy: Create, List, Read, Update, Delete` | Create each user's policy and assign it |

Then `vultr_setup_plan` (CLI: `vultr-setup stardust.yaml`) says what it would do, and `vultr_setup_apply` (`--yes`) does it. For each Vultr key of the spec that is not set, it creates a service user with a policy of only the permissions in the table above, translated to Vultr's IAM actions (`instances` → `compute.instance.*`, `VFS: list, read` → `storage.vfs.List` and `storage.vfs.Read`…), and its key:

| User | Key | *Access Control* |
|---|---|---|
| `stardust-<cluster>` | `VULTR_API_KEY` | The addresses in `adminCidrs`; it only adds, it does not remove those you set |
| `stardust-<cluster>-autoscaler` | `STARDUST_AUTOSCALER_TOKEN` | The control plane nodes' addresses |
| `stardust-<cluster>-disks` | `STARDUST_CSI_TOKEN` | The control plane nodes' addresses, and those in `adminCidrs`: `destroy` lists and deletes the disks from your computer |

**Only the control plane.** On Vultr, the autoscaler and the disk controller, the only parts of the cluster that call its API, run on the control plane nodes; each node's plugin only mounts the disks, without a key. This way the nodes the autoscaler adds or removes never need to be in *Access Control*. Those addresses are only known with the cluster running: if the setup key is at hand (saved with the cluster's credentials or in Infisical), `apply` allows them by itself, when the nodes register and before installing the disks, and `rollout`, which can replace a control plane node, allows the new one when it finishes. They only change *Access Control*, never create users or keys, and if they fail they warn without stopping; then `vultr_setup_plan` does it.

**Vultr limits how many users are created in a period.** If it answers `Rate limit hit`, `vultr_setup` waits 20 s and tries again, up to 5 times. On December 7, 2026, after creating about 15 users in a day, it kept rejecting for more than 15 minutes, and another test the same day, for more than 8 hours (from 01:19 to 08:42 UTC the next day), even though the account only had 3 users left: it does not limit how many users the account has, but how many are created, counting the deleted ones, in a period Vultr does not document (its documentation only talks about the general limit of 30 requests per second per address, with HTTP 429; this one answers HTTP 400). There is nothing to do but wait, or use the users of a cluster that no longer exists.

**The policy follows the spec.** If the spec later asks for something a user's policy does not allow (a load balancer added, for example), `vultr_setup_plan` says "its policy gains load balancers" and `vultr_setup_apply` adds it. It only adds: what you gave it by hand stays. `apply` never changes a policy on its own. Tested that day on a real user: the next `apply` could create its load balancer.

**A new service user allows no address.** That is why the disks one also allows `adminCidrs`: `destroy` lists and deletes the disks from your computer.

The keys are saved like Cloudflare's: encrypted, or in the linked Infisical project. A key already set whose user stardust did not create is not touched.

The setup key also needs *Access Control*: allow your computer's address in its user, all of them if your connection goes out through several.

**The witness on Vultr.** `vultr_setup` also takes a witness spec (`vultr-setup testigo.yaml`): it creates a single user, `stardust-witness-<name>`, with the witness permissions (`instances`, `reserved IPs`, `firewall groups`, and `block storage` if it keeps telemetry) and its `VULTR_API_KEY`, saved with the witness credentials. Since a new user allows no address, the witness spec needs `adminCidrs`, the addresses this computer calls Vultr from; without them, `vultr_setup` does nothing and says so. The setup key is saved with the witness's (`credentials testigo.yaml`), apart from the cluster's.

#### Tested on December 7, 2026

With the key of a service user whose policy had only those actions, and a test spec on Vultr with autoscaler and disks:

| What | Result |
|---|---|
| `vultr-setup --yes` | Created the 3 service users, their 3 policies (assigned to each) and their keys in 7.6 s. Vultr accepted policy version `2026-03-20` and returned the key when creating the user (its "Default" key): there was no need to create another. |
| *Access Control* | The deploy one was left with the 2 addresses of `adminCidrs`. The other two, with none: a new service user allows no address. |
| `check` before the nodes | The deploy key read the instances; the autoscaler's and the disks', `Unauthorized IP address`. |
| Simulated nodes (this computer's 2 addresses) | It allowed them in both users; `check` passed the 3 keys, the disks one reading disks and VFS. Repeating it: nothing to change. |
| A replaced node (1 address left) | It removed the other from both users; the deploy one kept its own. |
| A real cluster with those users (deploy and disks), as a standby with MySQL ([standby.md](standby.md#with-mysql-and-the-witnesss-alerts)) | `apply`, a disk, `failover` and `destroy` worked with the policies as they are created. It found two failures, now fixed: `apply` took the nodes as allowed without having read any, and `destroy` could not list the disks from the computer. |

The setup key only worked after allowing in its user **both** addresses this connection goes out through: with one, half the calls gave `Unauthorized IP address`. At the end the 3 users and the 3 policies were deleted.

#### On a real cluster, the same day

Cluster `vreal` in `ewr` (1 control node and a `web` group of 2 to 3 with autoscaling and disks), with only the setup key and the password: all the Vultr keys were created by `vultr-setup`.

| What | Result |
|---|---|
| `plan` and `apply` with the deploy key created by stardust | Created the 27 resources. Its policy (instances, ISOs and firewall) was enough: `compute.iso.ListPublic` and `metrics.instance.*` were not needed. |
| The new step of `apply` | Allowed the 3 node addresses in the autoscaler's and disks users, before installing the disks. |
| A 1 GiB disk with the disks key | Created, attached and written in 12 s. |
| Autoscaler growing from 2 to 3 nodes | With only `instances` it failed: its OpenTofu reads the ISO and the firewall. It was measured by adding permissions one at a time: it needs `compute.iso.List`/`Read` and `network.firewall.List`/`Read`/`Update`. The new node's rules are created with `Update` of the group: without `network.firewall.Create` or `Delete`, it grew in 2 min (from the load to the pods running) and shrank (it deleted the machine and its 3 rules). |
| `vultr-setup` after the growth | Detected the new node and allowed it in both users. |
| `destroy` | The first time it refused without deleting anything: it lists the disks with the disks key from this computer, and its user only allowed the nodes. Now the disks user also allows `adminCidrs` (the same fix arrived at the same time from another test); with that it deleted the 32 resources and the account was left without servers, ISOs, firewalls or disks. The 3 users and their policies were deleted too. |

It also found two stardust problems, now fixed: the agent image 0.1.9 rejected a Vultr spec with disks (the autoscaler did not start; now 0.1.10), and an `apply` cut off by Vultr (a size sold out for a moment) left a group with autoscaling below its minimum, without the next `plan` creating what was missing.

Then, with the disk controller on the control plane (cluster `vcp`, the same day): `apply` allowed only the control plane node's address in both users; the autoscaler, created with the permissions of `requirements`, grew to 3 nodes in 2 min 18 s without an error; and a disk for a pod pinned to the new node, whose address Vultr did not allow, was created and mounted in 17 s. Vultr again ran out of the `vc2-2c-4gb` size in `ewr` for a moment (the first `apply` created 1 of 3 servers): the next `plan` created the 2 that were missing.

#### With Infisical, a load balancer and `rollout` (cluster `vlb`, the same day)

A spec with `credentials: { infisical: staging }` in a folder linked to an empty Infisical project, and a `web` group of 2 to 3 with autoscaling behind a load balancer:

| What | Result |
|---|---|
| `vultr-setup --yes` | Saved the 3 keys in Infisical (`staging`), with no local file. `check`, `plan`, `apply`, `rollout` and `destroy` took them from there at start. |
| `check` before the `apply` | The autoscaler's key, allowed only from the control plane, came out `failed`; now it comes out `ok` saying it cannot be tested from this computer, like the disks one. |
| An `apply` cut off halfway (the session closed) | The next `plan`/`apply` finished what was missing: it allowed the control plane and installed the disks. |
| Autoscaling behind the load balancer | With `load balancers` in its policy, it created the node and added it to the load balancer without an error. |
| `rollout` of the control plane node, `small` → `medium` | Vultr resized it and the node **did not come back**: it booted from the Talos ISO, which was still attached, and Talos stopped ("Please reboot from the disk"); rebooting it did the same. Seen in the Vultr console. Fixed: `apply` and the agent detach the ISO once Talos is installed (Vultr restarts the server from the disk, about a minute) and OpenTofu ignores the change. |
| `apply` with the fix | Detached the ISO from the 2 nodes that still had it; they came back `Ready` and the `plan` did not recreate any server. |
| `rollout` `medium` → `large` with the fix | Done in 2 min 23 s: the node came back by itself from its disk, and at the end `rollout` checked *Access Control* (the address does not change: Vultr keeps it when resizing). |

| Agent 0.1.11 with a node the autoscaler created | Detached the ISO **before** Talos finished installing: Vultr restarted it and the disk was left empty ("Custom OS selected. Please mount an ISO" in the console). The node never registered, and the autoscaler did not replace it because the group was at its maximum counting it. Fixed (agent 0.1.13): the ISO is detached only when the node is `Ready`, which means Talos already runs from the disk; `apply` waits up to 5 minutes and says which ones it left, the agent waits in the background up to 15. Versions 0.1.11 and 0.1.12 have the bug. |
| `apply` with a new node, with the fix | Created `vlb-web-4`, waited for it to join, detached its ISO and it came back `Ready` from its disk. |
| Agent 0.1.13 with a node the autoscaler created | Created `vlb-web-5`, waited for it to join and detached its ISO 2 min 23 s after creating it; it came back `Ready` from its disk and the 3 load pods ran. |

Then, without a cloud: the node with the empty disk was not replaced because Cluster Autoscaler asks to delete a node that never registered by its *provider id*, and the agent only looked it up by name; now it accepts both (agent 0.1.14, covered by tests, not tested for real). And a repeated `rollout` after one that was cut off no longer waits for the restart of a machine that already had the size.

At the end: `destroy` deleted the 34 resources, the 3 users with their policies and the 3 Infisical keys were deleted, and the Vultr account was left without the test's servers, ISOs, firewalls, disks or load balancers.

## Google Cloud

Service accounts at <https://console.cloud.google.com/iam-admin/serviceaccounts>, each with a JSON key.

| Token | Roles in the project |
|---|---|
| `GOOGLE_CREDENTIALS` | `roles/compute.instanceAdmin.v1`, `roles/compute.securityAdmin` and `roles/compute.publicIpAdmin` (each node's reserved address). If the spec has a load balancer, `roles/compute.loadBalancerAdmin` instead of `publicIpAdmin`: it already includes it (that is how `gt1` was tested on 2026-12-07) |
| `STARDUST_CSI_TOKEN` | Another service account with `roles/compute.storageAdmin` (creates, grows and deletes disks) and `roles/compute.instanceAdmin.v1` (attaches them to the machines; without it, `check` says `compute.instances.attachDisk` and `detachDisk` are missing) |
| `STARDUST_AUTOSCALER_TOKEN` | Another service account with `roles/compute.instanceAdmin.v1`, `roles/compute.publicIpAdmin` (creates each node's reserved address), `roles/compute.viewer` and the custom role `projects/GOOGLE_PROJECT/roles/stardustFirewallRules` (the firewall rules and, with 3 control nodes, the API access policy list each node's address) |

**The custom role** `stardustFirewallRules` has only `compute.firewalls.update`, `compute.networks.updatePolicy` (Google requires the second one to change a rule) and `compute.securityPolicies.update` (the API access policy; all three measured on December 8, 2026). It lets the autoscaler change the addresses of the rules and of the policy, but not create or delete firewalls or policies, as `roles/compute.securityAdmin`, which it used before, did allow. It is created once per project:

```sh
gcloud iam roles create stardustFirewallRules --project PROYECTO --title "stardust firewall rules"   --permissions compute.firewalls.update,compute.networks.updatePolicy,compute.securityPolicies.update --stage GA
```

`GOOGLE_PROJECT` is the project id, not a secret. `check` tests the exact permissions with `testIamPermissions`, including the create ones.

### Let stardust prepare the Google project

Instead of the console, `gcp-setup` (`gcp_setup_plan` and `gcp_setup_apply` in the MCP) does it with the person's `gcloud` session (`gcloud auth login`); stardust asks `gcloud` for an access token and does not save it. It looks for `gcloud` in the `PATH` and in the folders where the installer leaves it, or in `STARDUST_GCLOUD`.

1. **The project:** `GOOGLE_PROJECT`, or the one you give it (`--project`), or a new one with the cluster's name and a random ending (ids are unique across all of Google). If it does not exist, it creates it.
2. **Billing:** if the project has none, it links the only billing account the person can use, or the one you give (`--billing-account`) if they have several. To link it you need the *Billing Account User* role on that account: seeing projects with billing is not enough.
3. **The APIs** of Compute Engine, Cloud Resource Manager, IAM and Cloud Storage, and the `default` network if it does not exist.
4. **The Talos image:** it downloads it from Image Factory (about 240 MB), uploads it to a temporary bucket, imports it and deletes the bucket.
5. **The custom role** `stardustFirewallRules` of the autoscaler. If it was deleted less than 7 days ago, it recovers it: Google does not let that id be used again. If it already exists and lacks a permission (a role created before December 8, 2026 does not have `compute.securityPolicies.update`), it adds it.
6. **One service account for each missing key**, with only the roles from `requirements`: `stardust-deploy` (`GOOGLE_CREDENTIALS`), `stardust-volumes` (`STARDUST_CSI_TOKEN`) and `stardust-autoscaler` (`STARDUST_AUTOSCALER_TOKEN`). If they already exist (another cluster in the same project), it uses them and makes a new key for them. It saves `GOOGLE_PROJECT` and the keys encrypted (or in Infisical), without showing them.

What is already done is not repeated: if it is cut off halfway, planning again is enough. If the organization forbids service account keys (`iam.disableServiceAccountKeyCreation`, on by default in organizations created since 2024), it says so: you have to turn it off for that project.

## AWS

IAM users at <https://console.aws.amazon.com/iam/home#/users>, each with a policy of only these actions and an access key. Never the root user's key: `check` refuses it. A ready policy is in [aws.md](aws.md#1-credentials). Written from the AWS provider and the IAM reference; **not measured in a real test yet**.

| Token | Actions (`Resource: "*"`) |
|---|---|
| `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` (deploy) | The network: `ec2:CreateVpc, ec2:DeleteVpc, ec2:ModifyVpcAttribute`, `ec2:CreateInternetGateway, ec2:DeleteInternetGateway, ec2:AttachInternetGateway, ec2:DetachInternetGateway`, `ec2:CreateSubnet, ec2:DeleteSubnet, ec2:ModifySubnetAttribute`, `ec2:CreateRouteTable, ec2:DeleteRouteTable`, `ec2:CreateRoute, ec2:DeleteRoute, ec2:ReplaceRoute`, `ec2:AssociateRouteTable, ec2:DisassociateRouteTable`. The security groups: `ec2:CreateSecurityGroup, ec2:DeleteSecurityGroup`, `ec2:AuthorizeSecurityGroupIngress, ec2:RevokeSecurityGroupIngress, ec2:ModifySecurityGroupRules, ec2:UpdateSecurityGroupRuleDescriptionsIngress`, `ec2:AuthorizeSecurityGroupEgress, ec2:RevokeSecurityGroupEgress, ec2:UpdateSecurityGroupRuleDescriptionsEgress`. The addresses and machines: `ec2:AllocateAddress, ec2:ReleaseAddress`, `ec2:AssociateAddress, ec2:DisassociateAddress`, `ec2:RunInstances, ec2:TerminateInstances, ec2:StopInstances, ec2:StartInstances, ec2:ModifyInstanceAttribute`. Reads and tags: `ec2:Describe*`, `ec2:CreateTags`, `ec2:DeleteTags` |
| The same key, with a load balancer | Also `elasticloadbalancing:CreateLoadBalancer, elasticloadbalancing:DeleteLoadBalancer, elasticloadbalancing:ModifyLoadBalancerAttributes, elasticloadbalancing:SetSecurityGroups`, `elasticloadbalancing:CreateTargetGroup, elasticloadbalancing:DeleteTargetGroup, elasticloadbalancing:ModifyTargetGroup, elasticloadbalancing:ModifyTargetGroupAttributes`, `elasticloadbalancing:CreateListener, elasticloadbalancing:DeleteListener, elasticloadbalancing:ModifyListener`, `elasticloadbalancing:RegisterTargets, elasticloadbalancing:DeregisterTargets`, `elasticloadbalancing:Describe*`, `elasticloadbalancing:AddTags`, `elasticloadbalancing:RemoveTags`, and `iam:CreateServiceLinkedRole (only for elasticloadbalancing.amazonaws.com)`: the first balancer of an account creates the role AWS uses for them |
| `STARDUST_AUTOSCALER_TOKEN` | The key of another IAM user, given as `<access key id>:<secret access key>`: `ec2:RunInstances, ec2:TerminateInstances, ec2:StopInstances, ec2:StartInstances, ec2:ModifyInstanceAttribute`, `ec2:AllocateAddress, ec2:ReleaseAddress`, `ec2:AssociateAddress, ec2:DisassociateAddress` (each node's Elastic IP), `ec2:AuthorizeSecurityGroupIngress, ec2:RevokeSecurityGroupIngress, ec2:ModifySecurityGroupRules, ec2:UpdateSecurityGroupRuleDescriptionsIngress` (the rules list each node's address), `ec2:Describe*`, `ec2:CreateTags`, `ec2:DeleteTags`, and with a load balancer `elasticloadbalancing:RegisterTargets, elasticloadbalancing:DeregisterTargets` and `elasticloadbalancing:Describe*`. It cannot create or delete the network, the security groups or the balancers |
| `STARDUST_CSI_TOKEN` (volumes) | The key of another IAM user, given as `<access key id>:<secret access key>`: `ec2:CreateVolume, ec2:DeleteVolume, ec2:AttachVolume, ec2:DetachVolume, ec2:ModifyVolume`, `ec2:CreateTags (only on volumes, when they are created)` and `ec2:Describe*`. From the driver's example policy without its snapshots. The node guard uses it too, to read whether a machine is off |

`check` asks AWS who each key is (`GetCallerIdentity`, which needs no permission) and tries `AllocateAddress`, `DescribeInstances`, for the disk key `CreateVolume` and, for the deploy key, `CreateVpc` with `DryRun`: AWS answers whether the key may make the call, without making it. An autoscaler or disk key that may create a network is a warning. AWS cannot list every action of a policy from outside it, so the rest shows up in `apply`, as `UnauthorizedOperation` with the action's name.

## Outside the providers

| Credential | Permissions |
|---|---|
| `STARDUST_BACKUP_ACCESS_KEY` + `STARDUST_BACKUP_SECRET_KEY` | Read and write **only on the bucket** of the backups (DigitalOcean Spaces, Cloudflare R2 and Amazon S3 allow limiting a key to one bucket). They also ask for `STARDUST_BACKUP_ENDPOINT`, `STARDUST_BACKUP_BUCKET`, `STARDUST_BACKUP_PASSWORD` (16 characters or more; also keep it outside the cluster) and, only for Amazon S3 outside `us-east-1`, `STARDUST_BACKUP_REGION`. |
| `STARDUST_REGISTRY_TOKEN` (+ `STARDUST_REGISTRY_USER`) | GitHub classic token with only `read:packages`. Optional if all the images are public; without apps it is not read. |
| `STARDUST_SECRETS_PASSWORD` | Not a token: the password of the encrypted files, 16 characters or more. |

## Cloudflare

`STARDUST_CLOUDFLARE_TOKEN` is created at <https://dash.cloudflare.com/profile/api-tokens>. A single token with the permissions of what the spec puts in Cloudflare; also `STARDUST_CLOUDFLARE_ACCOUNT` (the account id, not a secret).

| Permission | When |
|---|---|
| `Account: Workers Scripts: Edit`, `Account: D1: Edit`, `Account: Email Routing Addresses: Read` | `monitor: cloudflare` (see `monitor.md`); it also asks for `STARDUST_MONITOR_FROM` and `STARDUST_MONITOR_TO` |
| `Account: Load Balancing: Monitors and Pools: Edit`, `Zone: Load Balancers: Edit`, `Zone: Zone: Read` | `standby.traffic: cloudflare`. Load Balancing is a paid add-on of the zone and has to be activated first. |

### Let stardust create the Cloudflare ones

Instead of creating the Cloudflare token and the backups' R2 key by hand, you can give stardust **a single token** that creates the others: `STARDUST_CLOUDFLARE_SETUP_TOKEN`. It is created in Manage Account → Account API Tokens → Create Token → Custom, with only:

| Permission | What for |
|---|---|
| `Account: Account API Tokens: Edit` | Create the cluster's tokens |
| `Account: Workers R2 Storage: Edit` | Create the backups bucket |

Then `cloudflare_setup_plan` (CLI: `cloudflare-setup stardust.yaml`) says what it would create, and `cloudflare_setup_apply` (`--yes`) creates it. It only creates what is missing:

- `STARDUST_CLOUDFLARE_TOKEN` (token `stardust-<cluster>`), with the permissions of the table above, if the spec has `monitor: cloudflare` or `standby.traffic: cloudflare`.
- For the backups, if the spec has databases: the bucket (`STARDUST_BACKUP_BUCKET`, or `stardust-backups`) if it does not exist, and a token `stardust-<cluster>-backups` that only reads and writes in that bucket. Its id is `STARDUST_BACKUP_ACCESS_KEY` and the SHA-256 of its value, `STARDUST_BACKUP_SECRET_KEY`: that is how Cloudflare gives out R2 keys. Before finishing it checks that the key reads the bucket.
- `STARDUST_BACKUP_PASSWORD`, random, if it is not set.
- `STARDUST_CLOUDFLARE_ACCOUNT`, if the setup token only sees one account.

It saves them encrypted with the rest of the cluster's credentials or, if the spec's folder is linked to Infisical, in that project. It never deletes a token: if one with the same name already exists, it says so and creates another. If the backups go to other storage (a `STARDUST_BACKUP_ENDPOINT` that is not that account's R2), it does not create its key.

With everything created, delete the setup token or keep it for another cluster: it can create tokens with any permission of the account.

#### Tested on December 7, 2026

With a setup token that had only those two permissions, in a Cloudflare account with R2:

| What | Result |
|---|---|
| CLI, spec with `monitor: cloudflare` and PostgreSQL | Created the bucket, the monitor token and the backups token, and the password, in 9.7 s. Before finishing, the key read the bucket. |
| The monitor token | Active; it read Workers, D1 and Email Routing, and R2 answered 403: it has only what was asked. |
| The backups key | It read its bucket; another bucket of the same account answered `AccessDenied`. |
| CLI, standby spec with `traffic: cloudflare` | Created the load balancer token; it read the zones and the monitors. It was not used with a real load balancer: Load Balancing is paid and not activated. |
| MCP: `cloudflare_setup_plan` and `cloudflare_setup_apply`, with the bucket already existing | It used it as is; an invented id was rejected; `check` passed the token and the key. |
| Repeating the plan with everything created | "Nothing": it does not create another. |

What it found: `check` took an **account** token (like those this creates) as invalid, because it only verified it at `/user/tokens/verify`. Now it also tests it on the account. At the end the 5 tokens and the test bucket were deleted.

Not tested: saving in Infisical instead of the encrypted file (the tests cover it with a fake CLI), and that the key writes (`check` only reads; the permission is R2's read and write).

### Let stardust create the Spaces key

If the backups go to DigitalOcean Spaces instead of R2, stardust creates the bucket and its key with a setup **DigitalOcean token**: `STARDUST_DO_SPACES_SETUP_TOKEN`. It is created at <https://cloud.digitalocean.com/account/api/tokens> with "Custom Scopes" and only:

| Permission | What for |
|---|---|
| `spaces: read, update` | The account's Spaces service |
| `spaces_key: create, read, update, delete, create credentials` | Create the bucket's key (and the temporary one that creates the bucket), and delete the temporary one. `create credentials` is what returns the secret of a new key |

Then `spaces_setup_plan` (CLI: `spaces-setup stardust.yaml`) says what it would create, and `spaces_setup_apply` (`--yes`) creates it, only if the spec has databases and `STARDUST_BACKUP_ACCESS_KEY` is not set:

- The bucket, in the region of `STARDUST_BACKUP_ENDPOINT` if it is a Spaces one; if it is not set, in the cluster's if Spaces has it (`nyc3`, `sfo2`, `sfo3`, `ams3`, `sgp1`, `fra1`, `syd1`, `blr1`, `lon1`, `tor1`, `atl1`), and if not, in `nyc3`. If `STARDUST_BACKUP_ENDPOINT` points to other storage, it does nothing.
- Its name is `STARDUST_BACKUP_BUCKET` or, if it is not set, `<cluster>-backups-<6 random letters>`: Spaces names are shared by all accounts at once. The chosen name is saved in `.stardust/<cluster>/spaces-bucket`, so repeating the plan uses the same one. A bucket that already belongs to the account is used as is; one from another account gives an error.
- DigitalOcean's API does not create buckets, and does not let you create a key limited to a bucket that does not exist yet (it answers `invalid grant`). So it creates a **temporary key with full access**, creates the bucket with it over S3, and always deletes it, also if something fails.
- The key `stardust-<cluster>-backups`, with read and write only on that bucket. Before finishing it checks that it reads the bucket.
- `STARDUST_BACKUP_PASSWORD`, random, if it is not set.

It saves them like `cloudflare_setup`: encrypted, or in Infisical if the folder is linked. Spaces costs 5 USD a month per account (250 GiB and 1 TiB of traffic included); if the account already has buckets, it does not change. With everything created, delete the setup token: it creates keys with access to all the account's buckets.

#### Tested on December 7, 2026 (Spaces)

With a setup token with only those two permissions, in the test DigitalOcean account, which already had other buckets:

| What | Result |
|---|---|
| By hand, before writing the code | A key limited to a bucket that does not exist: `403 invalid grant`. The temporary key created the bucket over S3 (signing with `us-east-1`) and the limited one was created afterwards. New keys take about 5 s to work. |
| CLI, spec in `fra1` with PostgreSQL | Created the bucket `sptest-backups-…` in `fra1`, the key and the password in 12.8 s; it deleted the temporary one. |
| The created key | It read its bucket, wrote and deleted a file in it; the `canine` bucket of the same account answered `AccessDenied`. `check` passed it. |
| Repeating the plan | "Nothing": the key is already set. |
| MCP: `spaces_setup_plan` and `spaces_setup_apply`, spec in `nyc1` (without Spaces) | It chose `nyc3`; an invented id was rejected; with the plan's id it created everything in about 10 s. |

At the end the 2 buckets and the 2 keys were deleted; no key or bucket of the test was left in the account.

**On a real cluster, the same day.** Cluster `sppg` in `nyc3` (1 `small` control node, 2 `medium` `web` nodes, PostgreSQL `tienda` with 2 instances and 2 GiB), with the backup variables **only** from `spaces-setup` (those of the test `.env` removed):

| What | Result |
|---|---|
| `spaces-setup --yes` | Bucket `sppg-backups-…` in `nyc3`, key and password |
| `apply`, then `platform --yes` | Cluster in 8 min 25 s; PostgreSQL with its first full backup in the bucket, in 3 min 38 s |
| 2,000 rows, `postgres-backup` | Backup saved with the key limited to the bucket |
| `postgres-restore --name copia --from tienda` | 1 min 42 s; the 2,000 rows with the same checksum, and it accepts writes |
| The bucket afterwards | 20 files from the two databases, under `postgres/sppg/` |
| `destroy --delete-volumes` | 14 resources and 4 disks in 38 s; nothing was left in DigitalOcean. The bucket and its key were emptied and deleted |

So the read-and-write key of a single bucket is enough for the PostgreSQL backup plugin: it does not need to list the account's buckets. The first `apply` did not install the platform because of an error in the test's `kubectl` (a variable was missing for the program that retries), not in stardust.

Not tested: MySQL backups in a bucket created this way; saving in Infisical; and whether any of the permissions is extra (it was not measured by removing them one by one, and which scopes the panel added on its own was not noted).

## Witness

The witness has its own spec and its own token, apart from the clusters'.

| Provider | Permissions |
|---|---|
| DigitalOcean | `droplet: create, read, update, delete`, `reserved_ip: create, read, update, delete`, `firewall: create, read, update, delete`, `actions: read`, `regions: read`, `sizes: read`, `image: read`, `vpc: read`. The clusters' token does not have `reserved_ip`. With `telemetry`, also `block_storage: create, read, update, delete` and `block_storage_action: create, read`, for the metrics volume. |
| Hetzner | `Read & Write`, in a project only for the witness. Hetzner does not support telemetry on the witness (see [telemetry.md](telemetry.md)). |
| Vultr | `instances`, `reserved IPs`, `firewall groups`. With `telemetry`, also `block storage`, for the metrics volume (not yet measured in a real test). |
| Google Cloud | A service account with `roles/compute.instanceAdmin.v1` (the machine and its disks, the metrics one included), `roles/compute.networkAdmin` (the witness's own network, its subnet and its fixed address) and `roles/compute.securityAdmin` (the firewall rules, which `networkAdmin` cannot create); its JSON key goes in `GOOGLE_CREDENTIALS` and the project id in `GOOGLE_PROJECT`. Those roles reach all the networks and machines of the project: create a project only for the witness. `gcp_setup` does not take a witness spec yet, so the account is created by hand (as in [google-cloud.md](google-cloud.md), with these roles). Not yet measured in a real test. |

It also asks for `STARDUST_BACKUP_PASSWORD` (the same as the clusters': they report to the witness with it) and the alert channels: `STARDUST_SMTP_URL` (SMTP credentials that can only send from `STARDUST_MONITOR_FROM`), `STARDUST_MONITOR_FROM` and `STARDUST_MONITOR_TO`, and/or `STARDUST_NTFY_URL`.

## What was really tested

| Token | Status |
|---|---|
| DigitalOcean, deploy | **Tested** on 2026-12-06 (cluster `tokens-do`: 1 control node, `web` group of 1 to 2, `sshKeys`, volumes): `apply` and `destroy` worked with exactly the list above without `load_balancer`. With a load balancer, also on 2026-12-06 (cluster `lbtok-do`: `web` group of 1 to 2 behind a load balancer): `apply` and `destroy` worked with the full list, including `load_balancer: create, read, update, delete`. |
| DigitalOcean, autoscaler | **Tested** on 2026-12-06: with the list above without `load_balancer`, it created `tokens-do-web-2` when a pod was pending and deleted it (also in DigitalOcean) when the load was removed. The first version, without `tag: create` or `firewall: update`, could not grow: `You are missing the required permission tag:create`, and the agent's plan changed the `peers` firewall. With a load balancer (cluster `lbtok-do`), the full list with `load_balancer: read, update`: it created `lbtok-do-web-2` in 93 s and added it to the load balancer; when the load was removed it took it out of the load balancer and deleted it. |
| DigitalOcean, volumes | **Tested** (see `volumes.md`, and again on 2026-12-06): a disk was created, attached and kept data. It was not checked whether any scope is extra. |
| Witness on DigitalOcean | Created with a token that had those permissions and more; not tested with a token limited to the list. With telemetry, **tested** on 2026-12-07 with a token limited exactly to this list, `block_storage` included: it created and deleted the witness with its volume (see [telemetry.md](telemetry.md#through-the-mcp-with-a-limited-token)). |
| Witness on Vultr with telemetry | Not tested: `block storage` was added to the witness user without yet creating a witness with a volume. |
| Witness on Google Cloud | Not tested, with or without telemetry: the three roles come from Google's documentation, not from a test with an account limited to them. |
| Cloudflare, load balancer | Created by `cloudflare_setup` on 2026-12-07 and verified by reading; not used on a real load balancer. |
| Vultr, deploy | **Tested with exactly the list** on 2026-12-07, with the user that `vultr_setup` creates (without a load balancer): `apply` and `destroy`. Before, ([vultr.md](vultr.md#tested)) with the key of a user limited to instances, ISOs, firewall, disks, load balancers and reserved addresses: `apply` and `destroy` worked. It is more than the list above (the spec used neither a load balancer nor reserved addresses); it was not tested with exactly the list. That user cannot read the account, the SSH keys or the VPCs, and it did not need to. |
| Vultr, volumes | **Tested** on 2026-12-07: creating, attaching, moving, growing and deleting disks worked with another key of the same deploy user, once `VFS: list, read` was added to its policy. The same day, with the separate user that `vultr_setup` creates, limited to exactly `block storage`, `instances` and VFS: creating, attaching and deleting a disk worked. |
| Vultr, autoscaler | Created by `vultr_setup` on 2026-12-07 with only `instances`, and it read the instances; not tested on a cluster that grows. |
| Google Cloud, deploy | **Tested with exactly the list** on 2026-12-07 (cluster `gt1`, with load balancers): `apply` and `destroy`. |
| Google Cloud, volumes | **Tested** on 2026-12-07 (cluster `gt2`): with exactly those two roles, creating, attaching, moving, growing and deleting disks, and PostgreSQL on top of them. |
| Google Cloud, autoscaler | **Tested** on 2026-12-07 (cluster `gt1`): it created and deleted a node. With only `instanceAdmin.v1` and `viewer` it could not grow: it lacked `compute.addresses.create` and `compute.firewalls.update`. |
| Hetzner | Not tested with limited tokens. |
| Registry, Cloudflare monitor | Tested with tokens that had only those permissions (see `apps.md`, `monitor.md`). |
| Backups | Tested with a Cloudflare R2 key (see `postgresql.md`). The one `cloudflare_setup` creates is limited to its bucket: tested on 2026-12-07, another bucket answered `AccessDenied`. The Spaces one that `spaces_setup` creates, the same: it read and wrote in its bucket, and another answered `AccessDenied` (2026-12-07). |
