# Deploy from GitHub Actions

> **Tested on DigitalOcean on December 7, 2026**; see "Tested" at the end.

For a team: nobody needs the deploy token on their computer. Every change to the spec is proposed with a pull request, GitHub shows in it what would change and how much it would cost, and someone with write permission on the repository applies the reviewed plan.

```mermaid
flowchart LR
  A[PR that changes the spec] --> B[plan in GitHub Actions]
  B --> C[Comment with the plan and the cost]
  C --> D[Merge]
  D --> E[plan of the branch, saved]
  E --> F[Run workflow with the id of that run]
  F --> G[plan again: if it is the same, apply]
```

## What you need

1. **A cluster created from a computer**, with the spec folder linked to an Infisical project (`infisical init`) that keeps the stardust credentials ([tokens.md](tokens.md)). The first deploy is never done from GitHub: if it were cut off, the state would be left on a machine that disappears, with servers still billing.
2. **`deploy-workflow`** (or the agent's `deploy_workflow` tool) from that folder. It does two things:
   - saves the access to the cluster in Infisical, as `STARDUST_ACCESS_<NOMBRE>`: its `kubeconfig` and where its state lives. **This is administrator access**: that Infisical project must be given only to whoever deploys.
   - prints the workflow, which goes in `.github/workflows/stardust-<nombre>.yml` of the spec repository, together with `.infisical.json`.

   With several environments ([environments.md](environments.md)) there is one workflow per spec, and each one reads from Infisical the environment that its spec names in `credentials.infisical`. A single machine identity serves all of them; so that the test one cannot read what is in production, create two identities with access to one environment each and give each workflow its own secrets.
3. **An Infisical machine identity** with access to that project (role *Member*: every `apply` updates the access), with *Universal Auth*. Its *Client ID* and *Client Secret* go in as repository secrets: `INFISICAL_CLIENT_ID` and `INFISICAL_CLIENT_SECRET`.

## How it works

- **On every pull request** that changes the spec, its secrets or the workflow itself, GitHub runs `plan` and leaves a comment with the resources that would be created, changed or deleted, and the monthly cost. Every push to the PR updates the same comment.
- **Every `plan` first tests the credentials** that the GitHub machine received from Infisical, and fails if any is missing or does not work ([why](user-flow.md#what-plan-does-on-its-own)). Not tested yet in a real workflow.
- **On every push to the branch** (`main` by default), it runs `plan` and saves what was reviewed.
- **To apply**, someone with write permission launches the workflow (*Actions → Run workflow*) with the id of that run. The workflow checks that it is a successful run of a push to the branch, takes its commit, plans again and applies **only if** the changes and the spec are the reviewed ones. If the cluster changed in the meantime, it refuses and asks you to review the new plan. It also refuses a plan that changes machines that are already running all at once, or that deletes the databases of a cluster that lost a failover ([why](user-flow.md#what-apply-refuses-to-do)): the workflow does not pass `--allow-offline` or `--replace-databases`, so those changes are made from a computer (`rollout`, or `apply` with the option).
- **If the GitHub plan allows it** (public repositories, or Team plans and above on private ones), `--environment <nombre>` makes every `apply` also wait for the approval of the reviewers of that *environment*. On private repositories of free accounts GitHub does not allow it.
- **The firewall:** the cluster API only accepts the IPs in `adminCidrs`, and the GitHub machine changes IP on every run. Every run creates its own firewall (`<nombre>-ci-<id>`) that opens ports 6443 and 50000 only to its IP, and deletes it when it ends, also if something failed. OpenTofu does not see it. The deploy token can already create and delete firewalls.
- **stardust version:** the workflow pins the stardust commit it was generated with, so that a change in stardust never reaches a cluster without being reviewed. To update it, generate it again or change `STARDUST_REF` in a PR.
- Only DigitalOcean for now (the firewall opening).

## Tested

On DigitalOcean (nyc3), on December 7, 2026, with the private repository `stardust-deploy-test` and the cluster `ci-do` (1 control node and 1 `web`, `small`). The deploy token was only in Infisical, in a test project.

| Step | Result |
|---|---|
| `apply` from the computer, without the token in the environment | It took it from Infisical; cluster created in 3 min 54 s |
| `deploy-workflow` | Saved `STARDUST_ACCESS_CI_DO` in Infisical and printed the workflow |
| First `plan` in GitHub | **Failed**: the Infisical CLI requires `--projectId` with a machine identity. Fixed: stardust always passes it |
| `plan` of the push to `main` | Took the access from Infisical, opened and closed its firewall; no changes |
| PR that raises `web` from 1 to 2 | Comment with the plan (create `web_2`, change `peers`) and the cost, 72 USD a month |
| *Run workflow* with the id of the PR run | Refused: "did not plan a push" |
| *Run workflow* with the id of the `main` plan | "2 added, 1 changed"; `ci-do-web-2` in `Ready`; no firewall left open at the end |
| The same id again, already applied | Refused: "the resources to create are not the ones reviewed (the cluster changed since)" |

It also found that a workflow that only changed the stardust version did not plan again (now the workflow watches itself), and that the step that closes the firewall failed when the run was stopped before installing stardust (now it does nothing in that case).

The same day, with two environments in the same repository and a spec with an app and its secret variables ([environments.md](environments.md#a-real-second-environment)): two workflows, one per folder, and an app version promoted with a pull request. Since then the pull request comment also says what changes in the apps: each app with its image and, if another one runs, `image changes: it runs …`. A workflow generated before does not do this: regenerate it with `deploy_workflow`.

Not tested: `--environment` with reviewers (the account plan does not allow it on private repositories) and other providers.
