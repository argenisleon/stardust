# What is deployed: the inventory

Each cluster keeps its state in `.stardust/<name>` of the folder it was deployed from, and a witness or a cache in `.stardust/witness-<name>` and `.stardust/cache-<name>`. With several clusters, tests and environments, that is several folders, and nothing else says where they all are, which ones still exist, or what they cost. The inventory does.

## The list

Every `apply` (also `activate`), `witness_apply` and `cache_apply` writes a line in `inventory.json` of the stardust home, where the credentials are kept (`~/.stardust`, or `$STARDUST_HOME`): the name, the kind (cluster, witness or cache), the provider and region, the spec file, the folder of its state, when it last changed, the estimate of its monthly cost and, for a cluster, the witness it sends its metrics and logs to. `destroy`, `witness_remove` and `cache_remove` take it out. It holds no secret.

A cluster is written once its machines exist, even if a step inside it fails afterwards. A spec given to `plan` as text (not as a file) leaves the spec file empty; the spec last applied, in its folder of state, is used instead.

## Clusters made before it existed

The list starts empty. `inventory` adds what it finds in the `.stardust` of the folder it runs in, and of the folders it is given (`folders` in the MCP, `stardust list <folder> ...` in the CLI):

- A cluster while its folder has `applied.yaml` (destroy deletes it). Its spec file is the one `plan` recorded, or the YAML file with its name in the folder of the spec or two levels below the given folder.
- A witness or a cache while its state on disk holds resources. Its spec is looked up the same way; without one, its provider and region are unknown.

Once added, it stays until it is destroyed or removed. A folder added by hand to the list is not needed: give the folder once.

## `inventory` and `stardust list`

```bash
stardust list                                  # what this computer deployed
stardust list ~/work/shop ~/work/tests         # first adds what was deployed from those folders
stardust list --offline                        # without asking the providers
```

For each entry, only reading:

- **Whether it answers:** a cluster's Kubernetes API (`/readyz`, 5 seconds, with the `kubeconfig` of its folder), a witness's HTTPS (`/health`). A cache is not asked.
- **Whether the provider still has it:** how many of its resources were found, or `GONE` when the provider was read and holds nothing of it (destroyed from elsewhere, or deleted in the console). `not checked` when this computer has no token of that account.
- **What it costs a month:** a cluster from the spec last applied (so a rollout counts), a witness and a cache from their spec. And a total.

Then **what is left over**: everything the providers hold that stardust made and that no entry owns, grouped by cluster, witness or cache, with what each costs. That is the case of a test destroyed half way, or of a folder of state that was deleted. For each it says what to do: if its folder of state is on this computer, `inventory` with that folder adds it and `destroy_plan` (or `witness_remove_plan`, `cache_remove_plan`) with its spec deletes it; otherwise, where to delete it in the provider's console. **It never deletes anything.**

It takes a few seconds to a minute. The agent calls it when the user asks what they have running or what it costs, and before ending a test, to check nothing is left billing.

## How left-over resources are found

With every provider token this computer has: those in the environment, and those of each encrypted credentials file of the stardust home (opened with `STARDUST_SECRETS_PASSWORD`; without it only the environment's are used, and it says so), whether or not their cluster is still in the list. Each token is used once, and a resource seen through two tokens of one account counts once. Only `GET` requests.

| Provider | What is read | How it is known to be stardust's |
|---|---|---|
| DigitalOcean | Droplets, load balancers, volumes, custom images | The tag `stardust-<cluster>` of the nodes; `stardust-<cluster>-volumes` of the disks; the names `stardust-witness-<name>`, `stardust-telemetry-<name>`, `stardust-cache-<name>`, `<cluster>-talos-<version>` and `stardust-talos-<version>`; a load balancer by its droplets, or named `<cluster>-api` |
| Vultr | Instances, load balancers, block storage | The tag `stardust-<cluster>`; the labels `stardust-witness-<name>` and `stardust-<cluster>-pvc-<id>`; a load balancer by its instances, or labelled `<cluster>-api` |
| Hetzner | Servers, load balancers | The labels `stardust-cluster` and `stardust-witness` |
| Google Cloud | Instances, disks (with the key and project of `GOOGLE_CREDENTIALS` and `GOOGLE_PROJECT`) | The labels `stardust-cluster`, `stardust-witness` and `stardust-volumes` |
| AWS | Instances, Elastic IPs, load balancers and disks, in each region of the catalog (with the key of `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`) | The tags `stardust-cluster` and `stardust-volumes` |

It needs no new permission: each kind is read with the permissions the tokens already have to create it (`droplet:read`, `load_balancer:read`, `block_storage:read`, `image:read` on DigitalOcean). A token that may not read one kind (a witness's DigitalOcean token cannot list load balancers) is a note, unless another token of the same provider read it.

What it does not see: reserved addresses not assigned to a machine (they carry no tag), snapshots, the Spaces or R2 bucket of the backups ([`backups_remove_plan`](digitalocean.md) says what is in it), DNS records, Google's forwarding rules, and resources in an account whose token is not on this computer. Prices are list prices: DigitalOcean's droplets as its API gives them, the rest from the catalog.

## By name

The read tools take a cluster by its name instead of the path of its spec, from the list: `status`, `logs`, `app_logs`, `drift` and `database_backups` (`cluster: "shop"`), and `telemetry_query`, `telemetry_logs` and `telemetry_open` (`witness: "vigia"`, or `cluster: "shop"` for the witness that cluster sends its telemetry to). The folder of its state is the one in the list, so they work from any folder. `specFile` keeps working.

- An unknown name lists the ones this computer knows, and says that `inventory` with a folder adds one deployed before the list existed.
- Two clusters with the same name, deployed from different folders (a test and production of the same name), are ambiguous: it lists both, and `specFile` picks one.
- In the CLI, `stardust status shop`, `stardust logs shop --app web` and `stardust drift shop`.
- Through the [gateway](remote-access.md) a name is refused: there the specs are paths of the repository, and the gateway's own list would skip the roles. `inventory` is not offered through it either: it reads every token of its owner's computer.

## Tested

On December 9, 2026, read-only, from this computer:

| What | Result |
|---|---|
| `stardust list <goliiive folder>`, with the list empty | It found `goliiive-prueba` (DigitalOcean `nyc1`) in the folder, with its spec; its API answered, the provider had 6 of its resources, about 132.10 USD a month |
| Accounts | The DigitalOcean token of the environment and of 7 credentials files (5 different tokens) and 3 Google Cloud keys of project `stardust-pruebas`; nothing left over in any of them. 4.6 s in all |
| `stardust status goliiive-prueba` and `stardust logs goliiive-prueba --app cache`, from another folder | The status and the Redis lines, through the folder of state of the list; the answer says it read live and that no witness keeps that cluster's logs |
| An unknown name | It listed `goliiive-prueba` with its region and spec |

With a test cluster (`tel-do`, DigitalOcean `nyc3`) and its witness (`vigia`, `tor1`), on the same day:

| What | Result |
|---|---|
| `apply` and the witness's apply | Both in the list with their spec, state folder and cost (48.20 and 13.00 USD a month); `list` saw them answer, with 5 and 2 resources in DigitalOcean, total 193.30 USD a month, in 5 s |
| Their two lines taken out of the list by hand, machines running | `list` showed both as left over: the 2 droplets, the custom image and the 2 disks of `tel-do` (48.21 USD) and the droplet and volume of `vigia` (13.00 USD), with what to do |
| `list ~/stardust-tools/inv-test` | Added both again from their folder of state, nothing left over |
| `destroy` and the witness's removal | Each took its line out; `list` found nothing left over, and the DigitalOcean API had no reserved address left |
| Through the MCP: `inventory`, `status` and `logs` with `cluster: "goliiive-prueba"`, `drift` with an unknown name | The same answers as the CLI; the unknown name listed the known one |

Not tested: left-over resources on Vultr, Hetzner, Google Cloud and AWS (AWS only with unit tests) (Google Cloud was read, with nothing of stardust in it), a load balancer left without its droplets, two clusters with the same name, and the refusal of a name through a real gateway (automated tests only).
