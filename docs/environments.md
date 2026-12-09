# Environments: test and production

> **Tested on December 7, 2026** on DigitalOcean: production created from test with the agent, both deployed, and a version promoted with a pull request; see "Tested" at the end.

An environment is a cluster of its own, with its spec. Test and production are two specs with different names, each in its own folder of the same deployment repository:

```
.infisical.json            # a single link: the Infisical project with the stardust tokens
test/
  stardust.yaml            # name: shop-test   credentials: { infisical: staging }
  secrets/web.env          # secret variables of the test apps, encrypted
prod/
  stardust.yaml            # name: shop-prod   credentials: { infisical: prod }
  secrets/web.env          # the production ones
.github/workflows/
  stardust-shop-test.yml   # one deploy workflow per environment
  stardust-shop-prod.yml
```

Everything about a cluster hangs from its name, so two environments do not collide: its state (`.stardust/<name>`), its saved credentials (`~/.stardust/credentials/<name>.enc`), its access for GitHub (`STARDUST_ACCESS_<NAME>`), its workflow and the folder of its database backups in the bucket (`postgres/<name>`, `mysql/<name>`).

## Create an environment from another

With the agent, the `environment_new` tool; by hand:

```bash
stardust env-new test/stardust.yaml --name shop-prod --folder prod \
  --infisical-env prod --domain web=shop.example.com
```

It writes `prod/stardust.yaml` as a copy of the test one, with its comments, and changes only what cannot be the same:

| What | How it ends up |
|---|---|
| `name` | The new one |
| `credentials.infisical` | The Infisical environment of its tokens, with `--infisical-env` |
| `domain` or `domains` of each app | The ones given with `--domain <app>=<domain>`: one ends up as `domain`; several (`--domain web=tienda.com,www.tienda.com`, or `--domain` repeated for the same app) end up as `domains`. There do not have to be as many as in the original: a test can have one where production has eleven, but none can be from the original |
| `infisical.environment` of each app | The same as `--infisical-env`, in the app's project |
| `standby` | Removed: the new environment is not the copy of another cluster |
| `pair` | Removed: the new environment has its own databases, with no partner |
| Paths to a witness (`monitor`, `telemetry`) | Rewritten to reach the same file from the new folder |

It creates nothing at any provider and costs no money. **It refuses** if the two environments would share something: the name, the folder, a domain or the Infisical environment of the tokens.

When it finishes, it says what is left to decide:

1. **Sizes.** It copies the test ones (nodes, replicas, disks). Change in the file what production needs and look at the cost with `cost`.
2. **Secret variables.** The `secrets` files are not copied: production has its own keys. With the agent, `app_secrets_edit` with `like` (the test spec) opens the page with a field for each variable that test has and production does not; you only have to write the values.
3. **Images.** See "Promote a version".
4. **Databases.** They start empty. To bring data, restore a backup from another cluster (`database_restore_plan` with `fromCluster`; see [postgresql.md](postgresql.md) and [mysql.md](mysql.md)).
5. **Credentials.** `requirements`, `credentials` and `check` with the new spec. **Use tokens made for that environment.**
6. `plan` and `apply`, like any new cluster, and `deploy_workflow` if the team deploys from GitHub ([ci.md](ci.md)).

## Compare two environments

```bash
stardust env-diff test/stardust.yaml prod/stardust.yaml
```

With the agent, `environment_diff`. It only reads. It says:

- **Each spec value that is not the same**: sizes, number of nodes, images, domains, `env` variables.
- **Which secret variables one has and the other lacks**, per app. Only names, never values; it reads the encrypted files without their password, and the Infisical ones if there is a session.
- **What they share and each should have of its own**: a domain, the Infisical environment of the tokens, the same variables of an app, or an image tag that moves.

Use it after creating an environment, before promoting a version and when something works in test and not in production.

## Tokens: each environment has its own

`credentials.infisical` says in which environment of the linked Infisical project the tokens of that cluster are ([tokens.md](tokens.md)). stardust reads that one and no other; if it then works with another spec, it first removes what it took from the previous one. The same with the credentials saved on the computer: those of one cluster are never used in another that did not save its own, which asks for them.

Without `credentials.infisical`, `STARDUST_INFISICAL_ENV` applies and, if it is not set, `prod`, as before.

**A limit that does not depend on stardust:** a DigitalOcean token is valid for the whole account (or team), not for a cluster. With the test token you can delete the production servers if they are in the same account. To really isolate them, production goes in another DigitalOcean team (or another Hetzner project, which does limit by project).

## Promote a version

The cluster deploys each new version that reaches the tag the app names. The app's workflow (`apps_workflow`) pushes two tags on each push: the branch one, which moves (`:main`), and the commit one, which never moves.

- **Test** names the branch tag: each push is deployed on its own.
- **Production** names the tag of the commit that was already tested: `image: ghcr.io/acme/web:<commit>`.

Promoting is changing that tag in `prod/stardust.yaml`. With the deploy workflow it is a pull request: GitHub comments the plan, and someone with permission applies it. Going back is putting the previous tag.

### One branch per environment

If you prefer that each branch of the app's repository reaches its environment on its own (`develop` to test, `main` to production), each spec names a different tag and each branch has its workflow:

| Environment | In its spec | The app's workflow |
|---|---|---|
| Test | `image: ghcr.io/acme/web:develop` | `apps-workflow test/stardust.yaml --name web --branch develop` |
| Production | `image: ghcr.io/acme/web:main` | `apps-workflow prod/stardust.yaml --name web --branch main` |

With the agent, `apps_workflow` once per environment, with its spec and its branch. Two files come out, `build-web-develop.yml` and `build-web.yml`, which live together in the app's repository. GitHub runs each workflow from the branch that receives the push, so each file must be in the branch it builds; the simplest is to have both in both.

This way, promoting is merging `develop` into `main`: production deploys on its own what reaches `main`. It is more convenient and has less control: there is no plan to review, and the production image is built again instead of being the same one that was tested. To require review, protect the `main` branch on GitHub (required pull request and reviewers).

The branch of the **deployment repository** (the one with the specs) is another thing: `deploy_workflow` also has `branch`, the branch whose spec changes are planned and applied. With one folder per environment, a single branch, `main`, is enough.

If both environments name the same moving tag, each push reaches both at the same time; `env-new` and `env-diff` warn about it.

## Always from the same folder

stardust saves each cluster's local state in `.stardust/<name>` of the folder **it runs from**, not the spec's. Always run it from the root of the repository (`stardust plan prod/stardust.yaml`), which is also where the agent runs. On a computer that does not have that folder, the access to the cluster is taken from Infisical if it was saved with `deploy_workflow`.

## Tested

On December 7, 2026, without creating servers:

| Step | Result |
|---|---|
| `env-new` of an example spec, and `validate` of the result | Valid spec, with the new name and everything else the same |
| `env-diff` after changing the number of nodes | One line, with the value of each environment |
| `requirements` of two specs with different `credentials.infisical` (`staging` and `prod`), against Infisical Cloud | Each took only what is in its environment |
| One same process, like the MCP server, alternating between the two specs | At each switch it had the token of its environment; what was only in `prod` did not remain for `staging` |

### A real second environment

The same day, on DigitalOcean (`nyc3`), with the private repository `stardust-deploy-test`, all through the MCP tools: `shop-test` and `shop-prod` (1 control node, 1 `web` with a load balancer), the `hello` app on one domain per environment, and the tokens of each in its Infisical environment (`staging` and `prod`).

| Step | Result |
|---|---|
| `environment_new` from `test/stardust.yaml` | It wrote `prod/stardust.yaml` with its name, its domain and `credentials.infisical: prod`, and said what was missing: variables, image and credentials |
| `app_secrets_edit` with `like`, in a browser | The page showed a field for each variable that test has and production does not (`API_KEY`, `GREETING`). **Saving failed**: see below. Fixed, it saved `prod/secrets/hello.env` |
| `environment_diff` | The 3 differences in the spec (domain, image, Infisical environment), "the same 2 names" of variables and nothing shared |
| `plan` and `apply` of both, at the same time | 13 resources each; test in 4 min 11 s and production in 5 min 42 s. Each took the tokens from its Infisical environment |
| The two apps over HTTPS | 200 with a valid certificate on each domain; test on version 2 (`:latest`) and production on version 1 (a commit's tag) |
| `deploy_workflow` of each | Two files, `stardust-shop-test.yml` and `stardust-shop-prod.yml`; each access saved in its Infisical environment |
| Push both workflows to `main` | Both ran, each from its folder and with its Infisical environment, with the `.infisical.json` link at the root; no changes |
| Pull request that changes the `hello` tag in `prod/stardust.yaml` | Only the production workflow ran; it commented the plan (no machine changes) and the cost |
| Merge and *Run workflow* with the id of the `main` run | 136 s; production went from version 1 to 2. Test was not touched (the same pod) |
| Second pull request, with the regenerated workflow | The comment says what changes in the app: the new tag and `image changes: it runs …` with the one that runs |
| `destroy` of both | 13 resources each; afterwards the test DNS records and the tokens of the Infisical test project were deleted |

What it found, now fixed:

- **The local pages did not save from Chromium** (the `credentials` one and the `app_secrets_edit` one): on pressing *Save* the browser's error page came up and nothing was saved. The page asked not to send the *referrer*, and with that the browser sends `Origin: null` with the form, which the page rejects for coming from another site. Now it sends its own origin.
- **The pull request comment did not say what changed in the apps**: when promoting a version it only read "apply then deploys the apps". Now the workflow adds what `apps` would do, and that view names the image that runs when the spec names another one. The workflows already generated must be regenerated with `deploy_workflow`.

Both environments used the same DigitalOcean token, saved twice: there was no other. The separation tested is that of where stardust reads each token, not that of permissions.

### One branch per environment, tested

The same day, with the private repository `stardust-branches-test` (the example app, branches `develop` and `main`) and two clusters on DigitalOcean (`nyc3`): `br-test` with `image: …:develop` and `br-prod` with `image: …:main`.

| Step | Result |
|---|---|
| `apps-workflow` of each spec, with `--branch develop` and `--branch main` | Two files, `build-web-develop.yml` and `build-web.yml`, both in both branches |
| First push of each branch | Each branch ran only its workflow and pushed its tag (`:develop`, `:main`) and the commit's |
| `apply` of both clusters | Both on version 1, each from its tag |
| Push of version 2 to `develop` | Test went to version 2 after 79 s; production stayed on 1 |
| Pull request from `develop` to `main`, and merge | Production went to version 2 87 s after the merge |

The apps had no domain; the version was read from the pod's log.

**Not tested yet:** the page with `like` used by a person (the agent filled it in a browser, with test values); `--environment` with reviewers; the `main` branch protected with required reviewers.
