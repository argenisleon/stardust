# IaC engines for Stardust (multicloud IaC driven by an MCP server) — state as of December 2026

Research date: 2026-12-02. Version numbers come from release pages / release trackers fetched on that date. Release pages show day and month only; the year (2026) is inferred from context where noted. Claims that I could not tie to a fetched source are placed under "Inferences" or "Gaps", not under "Cited Findings".

## 1. Current status, license and latest version of Terraform, OpenTofu, Pulumi, Crossplane v2, CDKTF and newer entrants

### Takeaway
The four credible engines are Terraform 1.16.x (BUSL 1.1, not open source), OpenTofu 1.13.x (MPL-2.0, Linux Foundation), Pulumi 3.27x (Apache 2.0 CLI/SDKs) and Crossplane 2.5 (CNCF graduated since Nov 2025). CDKTF is dead upstream (archived 10 Dec 2025; community fork "CDK Terrain" exists), Winglang's company shut down in April 2025, System Initiative was replaced by "Swamp" in 2026, and formae (FSL license, 0.88) and Alchemy (v2 beta) are the live newcomers.

### Cited Findings

**Terraform (HashiCorp / IBM)**
- A release tracker mirroring HashiCorp's GitHub lists latest version v1.16.5 dated 2 Oct 2026; 1.16.0 was released 26 Aug 2026 (added provider private-data preservation across plan and apply); 1.15.0 was released 1 May 2026 — [releases.sh](https://releases.sh/hashicorp/terraform-releases.md), [newreleases.io v1.16.0](https://newreleases.io/project/github/hashicorp/terraform/release/v1.16.0). Chocolatey lists 1.15.9 on 20 Aug 2026 and 1.14.9 on 21 Apr 2026 — [Chocolatey](https://community.chocolatey.org/packages/terraform/1.16.0). A university wiki page claiming 1.15.8 is latest is outdated (written before Aug 2026) — [uni-luebeck wiki](https://www.its.uni-luebeck.de/en/coding-agent-help-wiki/latest-stable-version-of-hashicorp-terraform-2026).
- License: "The Terraform CLI is distributed under the Business Source License 1.1"; "Terraform is no longer open source: since version 1.6" (competitor-authored page, but the fact is well established) — [Pulumi vs Terraform](https://www.pulumi.com/docs/iac/comparisons/terraform/).
- Terraform has built-in `terraform test` with `.tftest.hcl` files and mock providers — [Pulumi vs Terraform](https://www.pulumi.com/docs/iac/comparisons/terraform/).

**OpenTofu**
- Latest is v1.13.11 (30 Nov, marked Latest); v1.12.13 released the same day as a maintained older line. Recent releases are security/bug-fix only — [opentofu/opentofu releases](https://github.com/opentofu/opentofu/releases).
- OpenTofu 1.12.0 was released 14 May 2026: dynamic `prevent_destroy` (bindable to a variable; requested for Terraform since 2016 and never shipped there), `destroy = false` meta-argument (remove from state without destroying), registry returns both `zh:` and `h1:` checksums, and `-json-into=FILENAME` (machine-readable JSON written to a file/pipe/fd while normal terminal output continues) — [InfoQ, May 2026](https://www.infoq.com/news/2026/05/opentofu-release-terraform).
- OpenTofu 1.13 (around 30 Sep 2026) is a lighter release: Windows ARM64 builds, experimental built-in linting and "Symbol Libraries" for sharing values, functions and type aliases — [AlternativeTo](https://alternativeto.net/news/2026/10/opentofu-1-13-adds-windows-arm64-and-planning-functions/), [LinuxToday](https://www.linuxtoday.com/blog/opentofu-1-13-iac-tool-brings-windows-arm64-support-smarter-planning/).
- License/governance: "the MPL-2.0 open source fork maintained by the Linux Foundation" — [Pulumi vs Terraform](https://www.pulumi.com/docs/iac/comparisons/terraform/).
- OpenTofu 1.10 (mid-2025) added OCI registry support and simpler S3 state locking — [InfoQ 1.10](https://www.infoq.com/news/2025/07/opentofu-1-10), [OpenTofu blog](https://opentofu.org/blog/opentofu-1-10-0/).

**Pulumi**
- Latest release v3.278.0 (25 Nov); roughly weekly cadence (v3.270 on 16 Oct to v3.278 on 25 Nov). Still major version 3 — [pulumi/pulumi releases](https://github.com/pulumi/pulumi/releases).
- "The Pulumi CLI and SDKs are open source under the Apache 2.0 license." — [Pulumi vs Terraform](https://www.pulumi.com/docs/iac/comparisons/terraform/).
- Languages: Python, TypeScript, JavaScript, Go, .NET, Java, plus YAML and HCL — [Pulumi vs Terraform](https://www.pulumi.com/docs/iac/comparisons/terraform/).
- Pulumi "can adapt any existing Terraform provider into a Pulumi provider" and "can use existing Terraform modules directly" — [Pulumi vs Terraform](https://www.pulumi.com/docs/iac/comparisons/terraform/).
- v3.273.0 (28 Oct) removed the deprecated `pulumi watch` and bare `pulumi logs` — [pulumi/pulumi releases](https://github.com/pulumi/pulumi/releases).

**Crossplane (v2)**
- Latest is v2.5.0 (24 Nov, quarterly minor): alpha function-controlled deletion, alpha OCI-digest function references, alpha GC of unused CompositionRevisions, lower memory use. Maintained lines: v2.4.4, v2.3.8. v1.20.15 (24 Nov) is the final v1.20 release; v1.20 is now end-of-life — [crossplane/crossplane releases](https://github.com/crossplane/crossplane/releases).
- CNCF announced Crossplane's graduation on 6 Nov 2025 — [CNCF](https://www.cncf.io/announcements/2025/11/06/cloud-native-computing-foundation-announces-graduation-of-crossplane/). Sandbox 2020, Incubating 2021 — [Crossplane blog](https://blog.crossplane.io/crossplane-cncf-graduation/).
- Crossplane 2.0 was announced 12 Aug 2025 — [InfoQ](https://www.infoq.com/news/2025/11/crossplane-grad).
- v2 changes: composite resources (XRs) are namespaced by default; claims are not supported on v2 XRs; all managed resources are namespaced (cluster-scoped MRs are legacy and will eventually be removed); compositions can create any Kubernetes resource including third-party CRDs (RBAC must be granted explicitly); Operations (alpha: Operation, CronOperation, WatchOperation) run function pipelines to completion like a Job; Managed Resource Definitions allow activating only the provider resources needed — [Crossplane docs, What's new](https://docs.crossplane.io/latest/whats-new/).
- v2 breaking removals: native patch-and-transform composition (functions are now the only way), `ControllerConfig`, external secret stores, XR connection details, the default package registry — [Crossplane docs, What's new](https://docs.crossplane.io/latest/whats-new/).
- v2.3.0 (21 May 2026) moved the CLI to its own repo `crossplane/crossplane-cli` with independent release cadence (third-party blog) — [DEV Community](https://dev.to/x4nent/crossplane-v23-deep-dive-high-fidelity-render-engine-provider-deletion-protection-1j4j).

**CDKTF — DEPRECATED**
- HashiCorp deprecated and archived CDKTF effective 10 Dec 2025; the repo is read-only with no further fixes or compatibility updates. Stated reason: no product-market fit at scale — [hashicorp/terraform-cdk](https://github.com/hashicorp/terraform-cdk), [The New Stack](https://thenewstack.io/ibm-hashicorp-sunsets-terraforms-external-language-support/).
- Migration path suggested: `cdktf synth --hcl` to plain HCL — [Pulumi blog](https://www.pulumi.com/blog/cdktf-is-deprecated-whats-next-for-your-team/).
- Community fork CDK Terrain (CDKTN), hosted under the open-constructs GitHub org, supports TypeScript/Python/Go and targets both Terraform and OpenTofu, releases monthly. Thoughtworks Radar put it in "Assess" (Apr 2026) and warns of long-term support risk for a fork of a tool that never had broad adoption — [Thoughtworks Radar](https://www.thoughtworks.com/en-in/radar/tools/cdk-terrain).

**Newer entrants**
- formae (Platform Engineering Labs): launched Oct 2025; 0.80.0 (late Jan 2026) added a Plugin SDK and beta support for GCP, Azure, OCI and OVHcloud; license is the Functional Source License (source-available, not OSI open source, despite "open source" marketing) — [InfoQ Feb 2026](https://www.infoq.com/news/2026/02/formae-multi-cloud), [heise](https://heise.de/-11159348). A 2026 update added Kubernetes support and a public hub — [VMblog](https://vmblog.com/news/platform-engineering-labs-introduces-kubernetes-support-and-public-hub-for-formae/). Release 0.88 (3 Aug 2026): redesigned interactive CLI, typed authoring model, docs restructured for AI assistants/agents, auto-cleanup of discovered unmanaged inventory; ~2.5M artifact downloads claimed — [PRWeb](https://www.prweb.com/releases/platform-engineering-labs-advances-human-ai-infrastructure-engineering-with-the-new-formae-release-302840059.html).
- Alchemy (alchemy.run): "embeddable, pure ESM-native TypeScript library", no DSL; resources are async functions. v1 line at 0.93.x; v2 is in beta (2.0.0-beta.x) and rebuilt on Effect ("Infrastructure-as-Effects") with plan/deploy/destroy — [alchemy.run docs](https://alchemy.run/docs/what-is-alchemy), [v2 site](https://v2.alchemy.run/). Its resources are AI-generated: "fleets of AI agents write the resources and their live tests" against a real Cloudflare account — [Alchemy blog, Jul 2026](https://alchemy.run/blog/2026-07-02-cloudflare-resource-factory/). Coverage is Cloudflare-centric in the material found — [noqta tutorial](https://noqta.tn/en/tutorials/alchemy-typescript-infrastructure-as-code-cloudflare-2026).
- Winglang: Wing Cloud (raised ~$20M) announced its shutdown in April 2025 — [Wing blog](https://docsite-omega.vercel.app/blog/2025/04/09/shutdown), [Calcalist](https://www.calcalistech.com/ctechnews/article/bj90wnmrjl).
- SST: v3 uses Pulumi under the hood; a competitor (Encore) says SST is in maintenance mode and that SST v4 moved to the Pulumi AWS v7 provider in Feb 2026 — [Encore, SST alternatives](https://encore.dev/articles/sst-alternatives). Treat framing with caution (competitor source).
- System Initiative: code Apache 2.0 since Aug 2023 — [systeminit/si](https://github.com/systeminit/si), [The New Stack](https://thenewstack.io/system-initiative-code-now-open-source/). In 2026 it was replaced by Swamp: the company went from a visual SaaS with 17 employees to a five-person team shipping an open-source CLI for AI agents — [DevSecOps Talks podcast](https://podbay.fm/p/the-devsecops-talks-podcast/e/1771621577). Swamp source is AGPLv3, but the official distribution uses a commercial license requiring a subscription for work use; Thoughtworks "Assess", Nov 2026 — [Thoughtworks Radar](https://www.thoughtworks.com/es-cl/radar/tools/swamp).
- Nitric: Apache-2.0, provider-agnostic framework deploying to AWS/GCP/Azure, uses Pulumi as its deployment engine — [nitrictech/nitric](https://github.com/nitrictech/nitric), [The New Stack](https://thenewstack.io/nitric-a-cloud-portability-framework-for-code/).
- Encore: one review lists MPL-2.0; a Nitric-authored comparison says Encore deploys to AWS or GCP only — [dev.co](https://dev.co/devops/open-source/encore), [Nitric comparison](https://nitric-docs-23fzb5waz-nitrictech.vercel.app/docs/misc/comparison/encore). Both secondary and possibly dated.

### Inferences
- For an open source project that must itself be freely redistributable and embeddable, Terraform (BUSL) and formae (FSL) carry license friction; OpenTofu (MPL-2.0), Pulumi (Apache 2.0) and Crossplane are the clean options. BUSL's restriction targets competing hosted offerings, which an "IaC-as-a-service via MCP" project could plausibly be read as.
- Several 2022-2024 "infrastructure from code" bets (Winglang, System Initiative's visual product, CDKTF) did not survive 2025-2026; the pattern favours building on one of the four established engines rather than on a newcomer.
- SST, Nitric and (partly) Alchemy-era tooling validate "Pulumi as an embedded engine under a higher-level framework" as a proven architecture.

### Gaps
- Crossplane's license was not shown on the fetched pages (it is commonly known to be Apache 2.0, but I did not fetch the LICENSE file).
- No authoritative Terraform release page was fetched; 1.16.5 (Oct 2026) may have later patches.
- OpenTofu 1.11 feature set was not retrieved. I did not verify whether OpenTofu is formally a CNCF project versus a Linux Foundation project; the fetched source says Linux Foundation.
- Nitric and Encore 2026 activity/health not confirmed; Encore's license needs checking against its LICENSE file. Alchemy's license and its AWS/GCP/Azure coverage were not confirmed.
- formae's architecture details (authoring language, agent/server model, state handling) were not in the fetched press release; check docs.formae.io.

## 2. Embeddable programmatic APIs suitable for a Python or TypeScript MCP server, and trade-offs

### Takeaway
Pulumi Automation API is the only first-class, in-language (TypeScript and Python both stable) embedding API, but it still shells out to the Pulumi CLI. Terraform/OpenTofu are driven as subprocesses with JSON output (the official wrapper, terraform-exec, is Go-only and pre-1.0); Crossplane is driven by writing Kubernetes objects, which requires a running control-plane cluster.

### Cited Findings

**Pulumi Automation API**
- "The Pulumi Automation API is a programmatic interface for running Pulumi programs without the Pulumi CLI" (i.e. without invoking it by hand); it is part of the open source offering — [Pulumi docs](https://www.pulumi.com/docs/iac/automation-api/).
- Stable in TypeScript/JavaScript, Python, Go, .NET and Java; driver and managed program may be in different languages — [Pulumi docs](https://www.pulumi.com/docs/iac/automation-api/).
- "Automation API drives the Pulumi CLI under the hood, so the CLI must be available to your program at runtime" (pre-installed on PATH or installed from the program) — [Pulumi docs](https://www.pulumi.com/docs/iac/automation-api/).
- Exposes the full lifecycle `up`, `preview`, `refresh`, `destroy`, plus import (with code generation), stack rename, state export/import, and ESC environment management — [Pulumi docs](https://www.pulumi.com/docs/iac/automation-api/).
- Inline programs: a function in the driver process, no `Pulumi.yaml` needed; "The program's lifecycle must be fully contained within the function, callback, or closure passed as the inline program" — [Pulumi docs](https://www.pulumi.com/docs/iac/automation-api/).
- `LocalWorkspace` (on-disk project files, CLI-equivalent) versus `RemoteWorkspace` (runs via Pulumi Deployments from a Git repo, i.e. Pulumi Cloud) — [Pulumi docs](https://www.pulumi.com/docs/iac/automation-api/).
- Missing provider plugins are downloaded automatically before an operation — [Pulumi docs](https://www.pulumi.com/docs/iac/automation-api/).
- State: Pulumi Cloud by default; "DIY backends include S3, Azure Blob Storage, Google Cloud Storage, local files, and others", with state locking on all DIY backends — [Pulumi vs Terraform](https://www.pulumi.com/docs/iac/comparisons/terraform/).
- Oct-Nov 2026 release notes repeatedly say "Automation APIs gain ..." commands (`state`, `env`, `up`, `logs`, `org member`, `login`, `do`, `template`, `project`, `deployment`, `destroy`, `insights`, `preview`), indicating active expansion of the Automation API surface toward CLI parity — [pulumi/pulumi releases](https://github.com/pulumi/pulumi/releases).
- `pulumi do` (May 2026) gives direct create/read/update/delete/list operations on resources from the CLI; `npx pulumi` gives one-command execution — [Pulumi release notes, May 2026](https://www.pulumi.com/releases/agentic-infrastructure-era.md).

**Terraform / OpenTofu**
- terraform-exec is a Go module "for constructing and running Terraform CLI commands" with structured return types from terraform-json; MPL-2.0; "not yet at v1.0.0" so breaking changes may occur in minor releases; compatibility does not imply coverage of all CLI commands — [hashicorp/terraform-exec](https://github.com/hashicorp/terraform-exec).
- OpenTofu 1.12 added `-json-into=FILENAME`, letting a wrapper capture machine-readable JSON on a file/pipe/fd while human output continues on the terminal — [InfoQ](https://www.infoq.com/news/2026/05/opentofu-release-terraform).
- OpenTofu 1.12 `destroy = false` and dynamic `prevent_destroy` give a programmatic driver safer guardrails against destructive plans — [InfoQ](https://www.infoq.com/news/2026/05/opentofu-release-terraform).
- State: local files by default; remote backends include S3, Azure Blob Storage, GCS, Consul — [Pulumi vs Terraform](https://www.pulumi.com/docs/iac/comparisons/terraform/). OpenTofu 1.10 simplified S3 state locking — [OpenTofu blog](https://opentofu.org/blog/opentofu-1-10-0/). OpenTofu supports state encryption configuration (referenced in 1.12/1.13 fix notes) — [opentofu releases](https://github.com/opentofu/opentofu/releases).
- CDKTF (programmatic TS/Python synthesis to Terraform) is archived; CDK Terrain fork continues it for Terraform and OpenTofu — [Thoughtworks Radar](https://www.thoughtworks.com/en-in/radar/tools/cdk-terrain).

**Crossplane**
- The API is the Kubernetes API: compositions are function pipelines (patch-and-transform removed in v2) and v2 compositions can emit any Kubernetes resource — [Crossplane docs](https://docs.crossplane.io/latest/whats-new/).
- Operations (alpha) provide run-once, cron and watch-triggered function pipelines for day-2 tasks — [Crossplane docs](https://docs.crossplane.io/latest/whats-new/).
- v2.3 is described as shipping a "high-fidelity render engine" (local rendering of compositions) and provider deletion protection (third-party blog) — [DEV Community](https://dev.to/x4nent/crossplane-v23-deep-dive-high-fidelity-render-engine-provider-deletion-protection-1j4j).

**Others**
- Alchemy describes itself as an embeddable TypeScript library (no CLI/DSL required) — [alchemy.run](https://alchemy.run/docs/what-is-alchemy).
- formae 0.80 ships a Plugin SDK — [InfoQ](https://www.infoq.com/news/2026/02/formae-multi-cloud).

### Inferences
- Practical ranking for a Python/TypeScript MCP server:
  1. Pulumi Automation API — native SDK in both languages, inline programs let the MCP server build the resource graph from an LLM-produced spec in-process, structured preview/up results, self-hostable state (S3/GCS/Azure Blob/local). Costs: Pulumi CLI binary plus language runtime and provider plugins must ship in the server image; operations are long-running subprocesses, so MCP tools need async/job semantics; the default backend nudges toward Pulumi Cloud (must explicitly log in to a DIY backend).
  2. OpenTofu via subprocess — no SDK in Python/TS, so the server must generate HCL or `.tf.json`, run `tofu init/plan/apply`, and parse JSON plan output. Simple, fully open, biggest provider ecosystem; costs are text/templating generation, working-directory management per stack, and no in-process object model. terraform-exec helps only if a Go sidecar is acceptable.
  3. Crossplane — the MCP server only needs a Kubernetes client (excellent Python/TS support) and gets continuous reconciliation and drift correction for free; costs are a mandatory always-on management cluster, no true "plan" step (see Q on previews below), and eventual-consistency status reporting instead of a synchronous apply result.
- "Plan/preview" comparison: Terraform/OpenTofu have the strongest saved-plan-then-apply contract (a plan artifact that is applied exactly); Pulumi has `preview` (and Automation API returns it programmatically) but historically no equally strict saved-plan guarantee; Crossplane has only render/dry-run style previews of what a composition would emit, not a diff against cloud reality. For an LLM-driven system, a reviewable plan artifact is the natural human-approval gate.
- State handling comparison: Terraform/OpenTofu and Pulumi both keep an explicit state file in a pluggable backend (must be locked and protected; contains secrets). Crossplane has no state file: desired state lives in etcd and actual state is observed continuously, which removes state-locking problems but makes the cluster itself the critical dependency.

### Gaps
- I did not fetch documentation for Terraform/OpenTofu JSON plan format (`show -json`, `plan -json`) — these are long-standing features but are uncited here.
- No source confirms that terraform-exec works with the `tofu` binary; the repo page does not mention OpenTofu. An OpenTofu-specific Go/Python/TS wrapper was not identified.
- Automation API event-stream details and whether Pulumi offers a strict saved-plan apply in 2026 were not verified.
- The repeated "Automation APIs gain X" entries in Oct-Nov 2026 release notes suggest a regenerated/expanded Automation API; I did not find the announcement explaining it or whether it changes the documented TypeScript/Python interfaces.
- Pulumi Kubernetes Operator and the Crossplane Terraform/OpenTofu provider (ways to combine engines) were not researched.

## 3. Real cloud-agnostic abstraction (one spec -> multiple clouds) versus merely multiple providers

### Takeaway
None of the core engines gives a cloud-agnostic resource model out of the box: Terraform, OpenTofu and Pulumi expose per-cloud resources, and the abstraction must be built as modules/components. Crossplane is the only engine whose central design (XRD + Composition) is "one custom API -> per-cloud implementations", and application frameworks such as Nitric provide a fixed portable abstraction for a narrow set of app resources.

### Cited Findings
- Crossplane v2 composite resources are user-defined APIs (XRDs) implemented by compositions, which in v2 may compose any Kubernetes resource and namespaced managed resources from providers; AWS namespaced-MR support is complete and other providers are being updated — [Crossplane docs](https://docs.crossplane.io/latest/whats-new/).
- Crossplane 2.0 "extends beyond infrastructure to support applications as first-class citizens" — [InfoQ](https://www.infoq.com/news/2025/11/crossplane-grad).
- Pulumi uses general-purpose languages, so abstractions are ordinary code (classes/functions) and can be unit-tested with mocks without cloud credentials — [Pulumi vs Terraform](https://www.pulumi.com/docs/iac/comparisons/terraform/).
- Nitric is described as a provider-agnostic framework that deploys the same application code to AWS, Google Cloud and Azure, with Pulumi doing the deployment — [The New Stack](https://thenewstack.io/nitric-a-cloud-portability-framework-for-code/), [nitrictech/nitric](https://github.com/nitrictech/nitric).
- Encore is reported to deploy to AWS or GCP only (competitor-authored) — [Nitric comparison](https://nitric-docs-23fzb5waz-nitrictech.vercel.app/docs/misc/comparison/encore).
- formae added beta GCP, Azure, OCI and OVHcloud support in 0.80 alongside AWS, plus Kubernetes later in 2026 — this is multi-provider coverage, and the sources do not describe a cross-cloud abstraction layer — [InfoQ](https://www.infoq.com/news/2026/02/formae-multi-cloud), [VMblog](https://vmblog.com/news/platform-engineering-labs-introduces-kubernetes-support-and-public-hub-for-formae/).
- Wing (which compiled one program to multiple clouds) is defunct — [Wing blog](https://docsite-omega.vercel.app/blog/2025/04/09/shutdown).

### Inferences
- "Multicloud" in Terraform/OpenTofu/Pulumi means one tool and workflow across many providers, not one resource definition. A Stardust spec such as `{kind: Service, replicas, size: M, cloud: aws|gcp|azure|k8s}` has to be mapped by Stardust itself to per-cloud resources, implemented as (a) Pulumi component resources in TS/Python, (b) OpenTofu modules with a common variable interface, or (c) Crossplane XRDs with one Composition per cloud.
- The most portable substrate is Kubernetes itself: if Stardust provisions managed clusters (EKS/GKE/AKS) with thin per-cloud code and deploys workloads as Kubernetes objects, most of the "one spec" problem collapses to cluster and node-pool provisioning plus a handful of managed services (DB, object storage, queues).
- Stardust's value-add is therefore the abstraction layer and the size/shape mapping tables (for example a T-shirt size to instance-type map per cloud), which no engine supplies; this is the piece an LLM-facing MCP schema should expose.

### Gaps
- Did not find a maintained, community-standard library of cloud-agnostic Crossplane XRDs/compositions or cross-cloud Terraform modules in 2026 (Upbound configurations/reference platforms were not researched).
- Radius (CNCF sandbox), kro, Score and OAM/KubeVela — relevant app-level abstraction projects — returned no results in my search; their 2026 status is unverified.

## 4. Horizontal and vertical scaling across clouds and unifying abstractions

### Takeaway
Scaling is unified only at the Kubernetes layer: HPA/KEDA for replicas, VPA plus in-place pod resize (GA in Kubernetes 1.35, Dec 2025) for pod sizing, and Karpenter/Cluster Autoscaler for nodes — with Karpenter mature on AWS and Azure but not officially on GCP. For raw VMs, each cloud's group primitive must be driven through its own provider resources; no engine abstracts them.

### Cited Findings
- In-place Pod Resize is stable (GA) in Kubernetes 1.35 (blog dated 19 Dec 2025); alpha in v1.27, beta in v1.33 — [kubernetes.io](https://kubernetes.io/blog/2025/12/19/kubernetes-v1-35-in-place-pod-resize-ga).
- VPA's `InPlaceOrRecreate` update mode graduated to beta alongside 1.35; VPA controllers are still installed separately — [The New Stack](https://thenewstack.io/kubernetes-vpa-inplace-resize/).
- Pod-level (as opposed to container-level) in-place vertical scaling graduated to beta in Kubernetes v1.36 (Apr 2026) — [kubernetes.io](https://kubernetes.io/blog/2026/04/30/kubernetes-v1-36-inplace-pod-level-resources-beta/).
- Kubernetes 1.37 is reported to add alpha scheduler preemption for in-place resize (KEP-5836) (vendor blog) — [ScaleOps](https://scaleops.com/blog/kubernetes-1-37/).
- Karpenter: core logic is shared but "you must use a provider-specific implementation for your cloud environment"; docs list Azure, GCP, Cluster API and other providers — [Karpenter docs mirror](https://docsearch.algolia.com/mcp/docs/repo/kubernetes-sigs/karpenter).
- Azure: AKS Node Auto Provisioning wraps Karpenter as its engine and is reported GA in early 2026 — [DEV Community, Karpenter on AKS 2026](https://dev.to/sathpal_singh/karpenter-on-aks-in-2026-what-actually-works-1meh).
- GCP: only a community provider from CloudPilot AI, in preview — [cloudpilot-ai/karpenter-provider-gcp](https://github.com/cloudpilot-ai/karpenter-provider-gcp); other 2026 sources say there is no official GCP provider and GKE Standard users still rely on Cluster Autoscaler — [ScaleOps](https://scaleops.com/blog/karpenter-works-in-aws-what-about-the-rest-of-your-clusters/).
- Crossplane XRDs can expose the Kubernetes scale subresource (per version, with `specReplicasPath`), enabling `kubectl scale`, HPA and KEDA to drive a composite resource without knowing its schema; "The composition author must implement the scaling logic" (e.g. patch replicas into a composed Deployment) — [Crossplane docs, scalable composition](https://docs.crossplane.io/v2.4/guides/scalable-composition/).
- KEDA can scale any custom resource provided it defines a `/scale` subresource — [KEDA docs](https://keda.sh/docs/2.14/concepts/scaling-deployments/).
- Cluster Autoscaler works across the three big clouds' managed Kubernetes services — [TrueFoundry](https://www.truefoundry.com/blog/cluster-autoscaling-for-big-3-clouds).

### Inferences
- Mapping for a Stardust "scale" tool:
  - Horizontal, workload: `replicas` on Deployment/StatefulSet, or HPA/KEDA min/max — identical on EKS, GKE, AKS and any Kubernetes.
  - Horizontal, nodes: node-pool min/max/desired via per-cloud resources (EKS managed node groups, GKE node pools, AKS agent pools) or delegate to Karpenter (AWS, Azure NAP) / Cluster Autoscaler (GKE, everywhere).
  - Horizontal, VMs: AWS Auto Scaling Groups, GCP Managed Instance Groups, Azure VM Scale Sets — each exposes min/max/desired capacity but through different provider resources; Stardust must wrap them.
  - Vertical, workload: pod requests/limits; since Kubernetes 1.35 this can be applied in place without restart, which makes LLM-driven vertical scaling far less disruptive than before.
  - Vertical, nodes/VMs: change instance type/machine type/VM size — typically a rolling replacement of the node pool or instance template, requiring a per-cloud size catalogue.
- An MCP-driven design should separate two paths: (a) declarative changes through the IaC engine (replica bounds, node-pool sizes, instance types — plan, approve, apply), and (b) runtime autoscalers that act between applies. The IaC engine must then ignore autoscaler-managed fields (e.g. desired capacity) to avoid fighting them.
- A Crossplane XR with a scale subresource is the closest existing thing to a cloud-agnostic "scalable infrastructure object" that standard autoscalers can target.

### Gaps
- No source found describing a ready-made abstraction that unifies ASG/MIG/VMSS; uncited background knowledge only.
- Maturity of the Karpenter Cluster API provider in 2026 is unverified.
- KEDA's current version and CNCF status were not checked (cited doc page is v2.14, an older version).
- EKS/GKE/AKS minimum versions that actually ship Kubernetes 1.35+ with in-place resize enabled were not checked.

## 5. Existing "AI-native" IaC products and what they do

### Takeaway
Every major vendor now ships an MCP server and/or an agent: Pulumi Neo (GA, Claude-powered, also reachable via Pulumi's hosted MCP server), HashiCorp's Terraform MCP server (GA mid-2026) plus HCP Terraform "powered by Infragraph" (public preview May 2026), Upbound's AI-native Crossplane positioning, and Swamp (ex-System Initiative). All the agentic control planes are vendor SaaS; the open-source pieces are the MCP servers and CLIs, leaving room for a self-hostable, engine-neutral MCP layer.

### Cited Findings

**Pulumi**
- Neo is Pulumi's infrastructure agent, "powered by Anthropic's Claude family of models accessed via Amazon Bedrock", generally available to all Pulumi users; writes Pulumi programs in TypeScript, Python, Go, etc. from a prompt — [Pulumi Neo](https://www.pulumi.com/product/neo/), [Pulumi Neo docs](https://www.pulumi.com/docs/ai/neo/index.md). Launched in 2025 — [Techzine](https://www.techzine.eu/news/infrastructure/134669/pulumi-launches-neo-ai-agent-for-infrastructure-management).
- Hosted remote MCP server at `https://mcp.ai.pulumi.com/mcp` (nothing to install); other agents (Claude Code, Codex, Cursor) can delegate multi-step work — code changes, testing, pull requests — to Neo through it — [Pulumi MCP server docs](https://www.pulumi.com/docs/ai/mcp-server/index.md), [Pulumi blog: Remote MCP Server](https://pulumi.com/blog/remote-mcp-server).
- May 2026 "agentic infrastructure era" release: `pulumi neo` CLI command; Neo GitHub and Slack apps; integration catalogue (Atlassian, Datadog, Honeycomb, Linear, PagerDuty, Supabase); scheduled tasks and read-only sessions; refreshed agent skills; agent accounts (ephemeral Pulumi Cloud accounts for agents such as Claude Code and Codex); agent-friendly Markdown docs; InfraBench, a benchmark for agent performance on infrastructure tasks — [Pulumi release notes](https://www.pulumi.com/releases/agentic-infrastructure-era.md).
- Pulumi workshop "Extending Pulumi Neo: MCP Servers and Cloud CLIs" (8 Sep 2026) indicates Neo itself consumes third-party MCP servers — [Pulumi events](https://www.pulumi.com/events/extending-pulumi-neo-mcp-cloud-cli/).

**HashiCorp / IBM**
- Terraform MCP server is GA for HCP Terraform and Terraform Enterprise; works with Claude Code, GitHub Copilot, IBM Bob and others — [HashiCorp blog](https://hashicorp.com/de/blog/terraform-mcp-server-is-now-generally-available).
- It is open source on GitHub; capabilities reported: registry/doc search, interpreting plan files and explaining changes, auditing configurations, finding approved private-registry modules, workspace queries; enforces existing Terraform authN/authZ so agents do not handle credentials; supports CORS, rate limiting, OpenTelemetry; `stdio` and StreamableHTTP transports; HashiCorp advises against use with untrusted MCP clients or LLMs because it can expose Terraform data — [InfoQ, Jun 2026](https://www.infoq.com/news/2026/06/terraform-mcp-server-ga/).
- A remote Terraform MCP server is in public preview — [HashiCorp blog](https://hashicorp.com/blog/terraform-advances-infrastructure-lifecycle-management-for-the-agentic-era).
- Project Infragraph (announced HashiConf 2025): a real-time graph connecting infrastructure, applications, services, ownership and policy; "HCP Terraform powered by Infragraph" entered public preview for HCP Terraform customers on 8 May 2026 (announced at IBM Think 2026) — [HashiCorp blog](https://www.hashicorp.com/blog/introducing-hcp-terraform-powered-by-infragraph-in-public-preview); Futurum's analysis still calls it private beta (older) — [Futurum](https://futurumgroup.com/insights/ibm-hashicorp-stakes-its-claim-to-agentic-infrastructure/).

**Crossplane / Upbound**
- At graduation (Nov 2025) Upbound positioned Crossplane for "AI-native infrastructure" and submitted a project called Modelplane — [Upbound newsroom](https://www.upbound.io/newsroom/crossplane-graduates-from-cncf-as-upbound-redefines-the-future-of-ai-native-infrastructure).

**System Initiative -> Swamp**
- System Initiative's 2025 "AI Native Infrastructure Automation" platform paired digital twins of live infrastructure with AI agents and change sets — [InfoQ, Sep 2025](https://www.infoq.com/news/2025/09/system-initiative-ai-platform).
- Swamp (2026) replaces it: agents write TypeScript models of external systems and YAML workflows; definitions live in Git; each run's output is stored as versioned data the agent can query (local `.swamp/` directory); credentials are injected from a vault at runtime and kept out of prompts; AGPLv3 source with a commercially licensed official distribution — [Thoughtworks Radar, Nov 2026](https://www.thoughtworks.com/es-cl/radar/tools/swamp), [DevSecOps Talks](https://podbay.fm/p/the-devsecops-talks-podcast/e/1771621577).

**Others**
- formae 0.88 targets "collaboration between engineers and AI agents" with agent-consumable docs — [PRWeb](https://www.prweb.com/releases/platform-engineering-labs-advances-human-ai-infrastructure-engineering-with-the-new-formae-release-302840059.html).
- Alchemy ships editor rules for AI tools and generates its own providers with agent fleets — [alchemy.run](https://alchemy.run/docs/what-is-alchemy), [Alchemy blog](https://alchemy.run/blog/2026-07-02-cloudflare-resource-factory/).

### Inferences
- The common safety pattern across these products is worth copying: the agent never holds cloud credentials (Terraform MCP server, Swamp vault injection), mutations go through a reviewable artifact (plan, change set, pull request), and read-only modes exist (Neo read-only sessions).
- Vendor MCP servers are oriented toward their own SaaS (HCP Terraform workspaces, Pulumi Cloud/Neo). The reported Terraform MCP capabilities are read/analysis-heavy; I found no source stating it runs plan/apply locally. An open, self-hostable MCP server that directly drives an engine (OpenTofu subprocess or Pulumi Automation API) with a cloud-agnostic scaling schema is not occupied by the products found.
- Pulumi's `pulumi do` direct CRUD and InfraBench show the vendors optimising CLIs for agents; Stardust could reuse InfraBench-style evaluation for its own MCP tools.

### Gaps
- Exact GA date and license of the Terraform MCP server were not confirmed (InfoQ article dated 13 Jun 2026; license not named).
- Whether the Terraform MCP server can trigger runs/applies (versus read-only analysis) was not confirmed.
- No official OpenTofu MCP server or OpenTofu AI feature was found in this research (not searched specifically).
- Pulumi Copilot's relationship to Neo (whether Copilot was folded into Neo) was not verified; Neo pricing not retrieved.
- Details of Upbound's AI features / Modelplane and any Crossplane MCP server were not researched.
- Other AI-IaC startups (e.g. Spacelift/env0/Firefly AI features, StackGen, Massdriver) were out of budget and not covered.
