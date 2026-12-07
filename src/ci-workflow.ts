import path from "node:path";
import type { Spec } from "./spec.js";

/** Where the workflow takes stardust from, and the versions of the tools it installs. */
const STARDUST_REPO = "https://github.com/argenisleon/stardust";
const TOFU_VERSION = "1.13.11";

export interface DeployWorkflowOptions {
  /** The spec, from the root of its repository: infra/stardust.yaml. */
  specPath: string;
  /** Commit of stardust the workflow runs, so a change in stardust never reaches a cluster unreviewed. */
  stardustRef: string;
  /** The branch whose pushes are planned for applying. */
  branch?: string;
  /** A GitHub environment whose required reviewers approve each apply, where the plan of GitHub allows it. */
  environment?: string;
  /** The Infisical environment of the credentials, when the spec does not name it. */
  infisicalEnvironment?: string;
}

const indent = (text: string, n: number) => text.split("\n").map((l) => (l ? " ".repeat(n) + l : l)).join("\n");

function setupSteps(file: string): string {
  return `- uses: oven-sh/setup-bun@v2
- uses: opentofu/setup-opentofu@v1
  with:
    tofu_version: ${TOFU_VERSION}
    tofu_wrapper: false
- uses: azure/setup-kubectl@v4
- name: Install stardust and the Infisical CLI
  run: |
    git clone --quiet ${STARDUST_REPO} "$RUNNER_TEMP/stardust"
    git -C "$RUNNER_TEMP/stardust" checkout --quiet "$STARDUST_REF"
    (cd "$RUNNER_TEMP/stardust" && bun install --frozen-lockfile --production)
    printf '#!/bin/sh\\nexec bun --no-env-file "%s/src/cli.ts" "$@"\\n' "$RUNNER_TEMP/stardust" | sudo tee /usr/local/bin/stardust >/dev/null
    sudo chmod +x /usr/local/bin/stardust
    npm install --global --silent @infisical/cli
- name: Sign in to Infisical
  env:
    CLIENT_ID: \${{ secrets.INFISICAL_CLIENT_ID }}
    CLIENT_SECRET: \${{ secrets.INFISICAL_CLIENT_SECRET }}
  run: |
    token=$(infisical login --method=universal-auth --client-id="$CLIENT_ID" --client-secret="$CLIENT_SECRET" --plain --silent)
    echo "::add-mask::$token"
    echo "INFISICAL_TOKEN=$token" >> "$GITHUB_ENV"
- name: Open the cluster to this runner
  run: stardust ci-door ${file} --ip "$(curl -fsS https://api.ipify.org)"`;
}

const closeStep = (file: string) => `- name: Close the cluster to this runner
  if: always()
  # Nothing was opened when the run stopped before stardust was installed.
  run: if command -v stardust >/dev/null; then stardust ci-door ${file} --close; fi`;

/** The GitHub Actions workflow that plans each change of the spec and applies the reviewed plans. */
export function deployWorkflow(spec: Spec, o: DeployWorkflowOptions): string {
  const branch = o.branch ?? "main";
  const dir = path.posix.dirname(o.specPath);
  const file = path.posix.basename(o.specPath);
  const workflowFile = `stardust-${spec.name}.yml`;
  // The workflow itself too: a change in it (another commit of stardust) changes what is deployed.
  const paths = [o.specPath, dir === "." ? "secrets/**" : `${dir}/secrets/**`, `.github/workflows/${workflowFile}`].map((p) => JSON.stringify(p)).join(", ");
  const plan = `${setupSteps(file)}
- name: Plan
  run: |
    stardust plan ${file} --save-review reviewed.json > plan.json 2> plan.log || { cat plan.log; exit 1; }
    stardust cost ${file} > cost.md
    # What changes in the apps (a new image tag is one line here): a cluster not created yet has none to compare.
    stardust apps ${file} > apps.txt 2> /dev/null || true
    {
      echo "### stardust plan of ${spec.name}"
      echo '\`\`\`json'; cat plan.json; echo '\`\`\`'
      grep -v -e '^warning' -e '^Infisical (' -e '^Took the access' plan.log || true
      if [ -s apps.txt ] && ! grep -q 'nothing to do' apps.txt; then echo; echo '\`\`\`'; grep -v -e '^warning' -e '^Run it again' apps.txt; echo '\`\`\`'; fi
      echo; cat cost.md
    } > comment.md
    cat comment.md >> "$GITHUB_STEP_SUMMARY"
- name: Comment on the pull request
  if: github.event_name == 'pull_request'
  env:
    GH_TOKEN: \${{ github.token }}
  run: gh pr comment \${{ github.event.pull_request.number }} --body-file comment.md --edit-last || gh pr comment \${{ github.event.pull_request.number }} --body-file comment.md
- name: Keep the plan that was reviewed
  if: github.event_name == 'push'
  uses: actions/upload-artifact@v4
  with:
    name: reviewed
    path: ${dir === "." ? "" : `${dir}/`}reviewed.json
    retention-days: 7
- name: Say how to apply it
  if: github.event_name == 'push'
  run: echo "To apply this plan, run the workflow '${workflowFile}' (Actions, Run workflow) with reviewed_run \${{ github.run_id }}." >> "$GITHUB_STEP_SUMMARY"
${closeStep(file)}`;
  const apply = `- name: Find the commit that was reviewed
  id: reviewed
  working-directory: \${{ github.workspace }}
  env:
    GH_TOKEN: \${{ github.token }}
  run: |
    run=$(gh api "repos/\${{ github.repository }}/actions/runs/\${{ inputs.reviewed_run }}")
    test "$(echo "$run" | jq -r .event)" = push || { echo "Run \${{ inputs.reviewed_run }} did not plan a push."; exit 1; }
    test "$(echo "$run" | jq -r .head_branch)" = ${JSON.stringify(branch)} || { echo "Run \${{ inputs.reviewed_run }} is not of ${branch}."; exit 1; }
    test "$(echo "$run" | jq -r .conclusion)" = success || { echo "Run \${{ inputs.reviewed_run }} did not plan successfully."; exit 1; }
    case "$(echo "$run" | jq -r .path)" in *${workflowFile}) ;; *) echo "Run \${{ inputs.reviewed_run }} is not of this workflow."; exit 1;; esac
    echo "sha=$(echo "$run" | jq -r .head_sha)" >> "$GITHUB_OUTPUT"
- uses: actions/checkout@v4
  with:
    ref: \${{ steps.reviewed.outputs.sha }}
- uses: actions/download-artifact@v4
  with:
    name: reviewed
    path: ${dir}
    run-id: \${{ inputs.reviewed_run }}
    github-token: \${{ github.token }}
${setupSteps(file)}
- name: Plan again and apply it if it is the one reviewed
  run: |
    stardust plan ${file} > /dev/null
    stardust apply ${file} --reviewed reviewed.json
${closeStep(file)}`;
  return `# Generated by stardust (deploy-workflow) for cluster '${spec.name}'. Save it as .github/workflows/${workflowFile}.
# Each pull request that changes the spec gets its plan and cost as a comment. Each push to ${branch} is planned;
# someone with write access applies that plan with "Run workflow" and its run id, and it is applied only if the
# cluster has not changed since. Needs the secrets INFISICAL_CLIENT_ID and INFISICAL_CLIENT_SECRET (a machine
# identity of the Infisical project the spec's folder is linked to). See docs/ci.md of stardust.
name: stardust ${spec.name}
on:
  pull_request:
    paths: [${paths}]
  push:
    branches: [${JSON.stringify(branch)}]
    paths: [${paths}]
  workflow_dispatch:
    inputs:
      reviewed_run:
        description: Id of the run of a push to ${branch} whose plan to apply
        required: true
permissions:
  contents: read
  pull-requests: write
  actions: read
# One run at a time per cluster, and none cancelled half way.
concurrency:
  group: stardust-${spec.name}
  cancel-in-progress: false
env:
  STARDUST_REF: ${o.stardustRef}${o.infisicalEnvironment ? `\n  STARDUST_INFISICAL_ENV: ${o.infisicalEnvironment}` : ""}
jobs:
  plan:
    if: github.event_name != 'workflow_dispatch'
    runs-on: ubuntu-latest
    defaults:
      run:
        working-directory: ${dir}
    steps:
      - uses: actions/checkout@v4
${indent(plan, 6)}
  apply:
    if: github.event_name == 'workflow_dispatch'
    runs-on: ubuntu-latest${o.environment ? `\n    environment: ${o.environment}` : ""}
    defaults:
      run:
        working-directory: ${dir}
    steps:
${indent(apply, 6)}
`;
}
