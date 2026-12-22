<div align="center">
<p><img src="https://raw.githubusercontent.com/erkos-hq/pluvian/main/docs/assets/pluvian-wordmark.png" alt="/pluvian — Terraform governance" width="430"></p>

**Terraform governance that reads like policy.**

[![npm](https://img.shields.io/npm/v/@erkos/pluvian?color=4DB6AC&label=npm)](https://www.npmjs.com/package/@erkos/pluvian)
[![VS Code](https://img.shields.io/badge/VS%20Code-extension-4DB6AC?logo=visualstudiocode&logoColor=white)](https://marketplace.visualstudio.com/items?itemName=erkos.pluvian-vscode)
[![Open VSX](https://img.shields.io/badge/Open%20VSX-Cursor%20%C2%B7%20Windsurf-4DB6AC)](https://open-vsx.org/extension/erkos/pluvian-vscode)
[![CI](https://github.com/erkos-hq/pluvian/actions/workflows/ci.yml/badge.svg)](https://github.com/erkos-hq/pluvian/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-gray)](LICENSE)

Same verdicts in your editor, CI, and agent's loop — one engine, three gates.

**[erkos.dev](https://erkos.dev)** · part of the `.erkos` ecosystem

</div>

_pluvian — the crocodile bird: the little bird that cleans the beast's teeth. An [erkos](https://erkos.dev) tool — we clean your AI's Terraform._

```bash
npx @erkos/pluvian@2 init
```

![pluvian flagging an EFS mount target placed in a public subnet](https://raw.githubusercontent.com/erkos-hq/pluvian/main/docs/assets/demo.gif)

_One rule, evaluated per mount target: `public_mt` violates (public subnet → Internet Gateway), `private_mt` passes. Walkthrough in [`demo/`](https://github.com/erkos-hq/pluvian/tree/main/demo)._

A zero-install governance layer that catches policy violations in Terraform HCL —
especially the kind AI code-gen tools produce when they don't know your
organization's security, tagging, and compliance requirements. Rules are written
in a readable, strongly-typed TypeScript DSL (`.pluvian/spec.ts`) designed to be
reviewed by a security architect who has never written code:

```ts
rule()
  .resource(AwsResource.SecurityGroup)
  .denyIngress(Port.SSH, Port.RDP)
  .message("SSH and RDP must not be open to the internet")
  .rationale("CIS AWS Foundations Benchmark v1.4, control 5.2");
```

Every finding is **`block`** (fails the build), **`warn`**, or **`require_approval`**
(pauses CI for sign-off). When pluvian can't statically resolve a value, it reports
**`could not evaluate`** instead of guessing — for a governance tool, a false
positive is worse than an honest gap. A rule can say that such a gap fails the build
or asks for sign-off too (`.onCouldNotEvaluate()`).

It runs wherever Terraform is written — pre-commit hook, CI pipeline, or **inside
the AI coding agent's own loop**: the agent runs `npx @erkos/pluvian@2 check`,
reads the findings, and fixes them before you ever see the PR. Catch violations at
the earliest, cheapest gate.

> **Prose as Code** · <!-- stats:start -->**144 rules** across 8 presets · **42 rule conditions** · **1,100+ resource types** recognized (3 clouds)<!-- stats:end --> · published to npm
> with [SLSA provenance](https://docs.npmjs.com/generating-provenance-statements)
> · every violation on **26 public Terraform repos** (3 clouds) classified: see
> [the measured numbers](#credibility).

---

## Why pluvian

Organizations are moving from "developers call pre-approved modules" to
"developers generate Terraform with AI (Copilot, ChatGPT, agents)." Once the
developer stops routing through the module, **the module can no longer be the
governance chokepoint** — and the model doesn't know your required tags, banned
ports, data-residency rules, or encryption baseline.

The insight that makes this governable: **AI-generated Terraform is literal and
explicit** — a `0.0.0.0/0` CIDR, a `publicly_accessible = true`, a missing
`encrypted = true` appear as literal values far more often than in hand-written,
parameterized code. So **static analysis of the HCL text** catches the large
majority of real violations — _without_ `terraform plan`, credentials, or state
access. The same directness that creates the risk is what makes it detectable.

### How it's different

|                                  | OPA / Rego              | HashiCorp Sentinel    | tfsec / Checkov               | **pluvian**                               |
| -------------------------------- | ----------------------- | --------------------- | ----------------------------- | ----------------------------------------- |
| Authoring audience               | Engineers who know Rego | Same                  | Nobody — rules hardcoded/YAML | **Security architects**, via readable DSL |
| Local pre-commit check           | High-friction           | Cloud/Enterprise only | Yes                           | **Yes, zero-install `npx`**               |
| Needs credentials / state        | Usually                 | Yes                   | No                            | **No**                                    |
| Org-customizable rules           | Yes                     | Yes                   | Limited                       | **Yes**                                   |
| Topology-aware (multi-hop) rules | —                       | —                     | No                            | **Yes — graph layer**                     |
| Vendor lock-in                   | No                      | Yes                   | No                            | **No**                                    |

> **Same layer as tfsec/Checkov** (static HCL, no creds/state) — pluvian doesn't
> claim a unique layer there. The differentiator vs them is the **readable DSL**,
> the **topology graph**, and **zero-install `npx`**. The "different layer" claim
> is vs **OPA/Sentinel**, which run at the _plan/policy_ layer and need
> credentials + state (or Terraform Cloud).

pluvian's claim isn't "better rule engine." It's **the governance layer designed
for the failure mode of AI-generated infrastructure, with authoring non-engineers
can actually review, at zero adoption friction.**

### Where pluvian fits — defense in depth

pluvian **complements, not replaces**. It occupies one layer in a stack, and the
layers cover each other's blind spots:

```text
 gitleaks /         pluvian                OPA / Sentinel           cloud config /
 secret-scan   →    (static code +    →   (plan + policy,     →   CSPM / Config
 (secrets)          config)               needs auth + state)     (running cloud)
                         ↑
                         pluvian sits here — the fail-fast code layer:
                         no credentials, no state, no terraform plan
```

- **Secrets** — gitleaks/CI secret-scanning (the plaintext key in a var).
- **Code/config (pluvian)** — the `.tf` you're about to commit. No credentials,
  no state, no `terraform plan` — runs in pre-commit, CI, or an agent loop.
- **Plan/policy** — OPA/Sentinel evaluate the resolved plan (needs auth/state;
  catches what static text can't).
- **Deploy** — the running cloud (CSPM, Config).

pluvian is the **fail-fast code layer** — the cheapest place to catch the literal
mistakes AI-generated Terraform makes by default.

---

## Who this is for

Governance tools have a quirk: the person who _uses_ the tool day-to-day
and the person who _champions_ it inside an org are rarely the same
person. pluvian is built around both.

- **The developer generating Terraform via AI** won't add a blocker for
  its own sake — but will happily let their **coding agent** run
  `npx @erkos/pluvian@2 check` in its own loop, read the findings, and
  fix them before a PR ever opens. Fewer review cycles, not "I love
  policy."
- **The security architect** authors and owns the spec. Rego locks them
  out of authoring — someone else writes the policy, they approve on
  trust. `.pluvian/spec.ts` reads like prose they can review and edit
  directly in an MR diff.
- **The platform engineer** wires it into CI and pre-commit. No servers,
  no database, no credentials — one pipeline step.

In most orgs the architect champions it, the platform team mandates it,
and the developer — often already using it via the agent loop — was
never blocked in the first place.

---

## The 30-second demo

Run it from inside any Terraform project that has a `pluvian.json` +
`.pluvian/spec.ts`. Here it runs in the
[`demo/`](https://github.com/erkos-hq/pluvian/tree/main/demo) folder of the
repository, whose one rule keeps EFS mount targets out of public subnets:

```bash
npx @erkos/pluvian@2 check
```

```
── BLOCKING ──
✗ aws_efs_mount_target.public_mt  (terraform/main.tf:56)
    EFS mount targets must not be in a public subnet
    reachable to aws_internet_gateway via: aws_efs_mount_target.public_mt (subnet_id) → aws_subnet.public ←(subnet_id) aws_route_table_association.public_rta (route_table_id) → aws_route_table.public_rt ←(route_table_id) aws_route.public_igw (gateway_id) → aws_internet_gateway.igw

✗ 1 violation(s), 1 passed, 0 could not be evaluated
```

No install step, no Gatekeeper dialog on macOS, no SmartScreen on Windows, no
cloud credentials. The `could not evaluate` count is the honest-gap signal —
values pluvian can't resolve statically (a `var`-supplied CIDR, an unresolved
`for_each`) rather than a silent pass.

---

## How it works

pluvian is a static-analysis pipeline. The parser is a pure-JS WASM dependency
(`@cdktf/hcl2json`) — **no native binary, no `terraform plan`**, which is what
keeps the local check fast and credential-free.

```text
 .tf HCL files
      │
      ▼
 hcl2json parse
      │
      ▼
 normalize    ← vars · locals · ternary · merge · modules · for_each · dynamic
      │
      ▼
 evaluate     ← 42 conditions + dependency graph
      │
      ▼
   report  ───→  terminal (ANSI)            [default]
           ───→  --format json              [CI artifact]
           ───→  --format sarif 2.1.0       [GitHub Code Scanning / GitLab]
```

Three outcomes, never collapsed: a rule **violates**, **passes**, or **could not
be evaluated**. `couldNotEvaluate` is carried inside the success track — it's not
an error and not a silent pass.

### The graph layer — topology-aware rules (differentiated)

Per-resource rules ("is this RDS encrypted?") cover most CIS controls. A class of
real controls needs **multi-hop traversal** — and no static Terraform tool does
this as authorable rules. pluvian does:

```ts
rule()
  .resource(AwsResource.EfsMountTarget)
  .denyIfReachable(AwsResource.InternetGateway)
  .message("EFS mount targets must not be in a public subnet");
```

The graph walks the reference chain bidirectionally — forward and reverse — to
decide reachability:

```text
 aws_efs_mount_target
      │  subnet_id  (forward)
      ▼
 aws_subnet
      │  who references this subnet?  (reverse hop)
      ▼
 aws_route_table_association
      │  route_table_id
      ▼
 aws_route_table
      │  gateway_id
      ▼
 aws_internet_gateway   ◀── target reached → violation
```

If that chain reaches an Internet Gateway, the mount target is in a public subnet →
**violation**, with the exact chain rendered in the finding detail. Partially-
unresolvable chains (an opaque `var`) degrade honestly to `could not evaluate`,
never a false pass. Three graph conditions ship: `denyIfReachable`,
`denyIfSharedWith` (no shared SG between a public LB and a private DB), and
`denyIfReachableAttr` (e.g. no bucket with a KMS key that turns rotation off).

---

## Coverage

- **AWS** (deep): VPC/SG/NACL, RDS/Aurora/DynamoDB/ElastiCache, S3, EBS/EFS,
  KMS/SecretsManager, EKS/ECS, ALB/NLB, Lambda, CloudTrail/Config/IAM, and more.
- **Azure** (CIS L1): NSG, Storage, SQL/PostgreSQL/MySQL, Key Vault, AKS,
  App Service, Functions, VMs (+ the graph-layer VM→NIC→public-IP rule).
- **GCP** (CIS L1): Compute Firewall, GKE, Cloud SQL, KMS, Cloud Run Functions,
  BigQuery, storage.
- **8 presets**: `coreSecurity` + `cisAws` / `cisAzure` / `cisGcp` +
  `pciDss` / `soc2` / `nist80053` / `dataProtection`. Spread what you need.
- **3 output formats**: terminal (default), `--format json`, `--format sarif`.

---

## Quick start

**1. Scaffold.** `init` writes a version-pinned `pluvian.json` + a `.pluvian/spec.ts`
and auto-detects where your Terraform lives:

```bash
npx @erkos/pluvian@2 init                       # default: [...coreSecurity]
npx @erkos/pluvian@2 init --profile enterprise  # curated bundle (startup|enterprise|regulated)
npx @erkos/pluvian@2 init --presets coreSecurity,cisAws,pciDss  # à la carte (any of 8 packs)
```

`--profile` picks a curated bundle; `--presets` adds framework packs
(`coreSecurity`, `cisAws`, `cisAzure`, `cisGcp`, `pciDss`, `soc2`, `nist80053`,
`dataProtection`). They compose: `--profile enterprise --presets pciDss` = the
enterprise bundle + PCI. (Browse/copy templates in
[`examples/`](https://github.com/erkos-hq/pluvian/tree/main/examples) too.)

> **Version pinning:** the install (`@2`) floats within major 2; `pluvian.json`
> is the **enforcement** pin — the version in it is the version that runs. If
> the engine you launched differs, it re-runs the pinned one for you
> (`npm install` of that exact version into a temporary directory, then it runs it with the same arguments — one line on stderr), so a
> platform team bumping the pin never breaks everyone's CI. Output and exit code
> are the pinned engine's. Only an exact `x.y.z` pin is ever re-run; offline,
> unknown version, or `PLUVIAN_NO_REEXEC=1` (air-gapped CI) → it refuses instead,
> printing the corrective command. A repository `.npmrc` is honoured by the
> re-run only when `npx` itself fetched the engine you launched (it already read
> that file); for a pre-installed engine the re-run ignores it and uses your user-level npm config.
> To raise the pin, run `npx @erkos/pluvian@x.y.z update` with the version that
> you want ([how](https://github.com/erkos-hq/pluvian/blob/main/docs/user/how-to/raise-the-version.md)).
> (`@latest` is never used — unbounded across majors.)

**2. Edit** `.pluvian/spec.ts` — add rules / switch presets to fit your org:

```ts
import {
  coreSecurity,
  cisAws,
  rule,
  AwsResource,
  Effect,
} from "@erkos/pluvian";

export const spec = [
  ...coreSecurity, // secure-by-default baseline
  ...cisAws, // CIS AWS Foundations additions

  rule()
    .resource(AwsResource.S3Bucket)
    .mustHaveTags("Application", "Owner") // use an OrgTag enum in real specs
    .message("Buckets must carry ownership tags"),
];
```

**3. Check.** Run the spec against your Terraform (zero install, no credentials,
no `terraform plan`):

```bash
npx @erkos/pluvian@2 check
```

**4. Wire CI.** Add `npx @erkos/pluvian@2 check` as a GitHub Actions /
GitLab CI step, or upload SARIF to code scanning with
`github/codeql-action/upload-sarif`.

**5. Squiggle while you write.** Install the **[pluvian extension for VS
Code](https://marketplace.visualstudio.com/items?itemName=erkos.pluvian-vscode)**
(`erkos.pluvian-vscode`) — the same engine, in your editor: diagnostics on
`.tf` save, could-not-evaluate gaps as hints, a `✓ n · ✗ n · ? n` status
bar, and a note if the pin in `pluvian.json` is another version. Open a pluvian
project folder (or a parent folder containing several — projects are
discovered per workspace, each checked with isolated scope, findings
aggregated in one Problems panel). Zero local Node/npm required: the
engine ships inside the extension.

---

## Credibility

- **Measured on real Terraform.** Before each release, `coreSecurity` and the
  cloud's CIS preset run on **26 public repositories** pinned to a commit
  (terraform-aws-modules, terraform-google-modules, Azure/, cloudposse/, aws-ia/;
  344 roots, 2,875 `.tf` files). On 2.10.0 they report **453 violations**, the same
  ones as on 2.5.0 to 2.9.2 but for two that are could-not-evaluate now, and every
  one was classified:
  - **256 real**;
  - **192 on resources the root never creates** (`count` or `for_each` is zero
    there, e.g. an example that turns a module off): right about the code, but
    nothing is deployed; a later version is to skip most of them;
  - **3 debatable** (2 on one bucket, reached from two roots, that an
    organization policy set in another root protects; 1 on a DynamoDB table
    encrypted with an AWS-owned key, where the rule asks for KMS);
  - **2 false positives** (variables named like a secret that hold a secret's ID).

  A further **2,364** checks could not be evaluated and are reported as such.
  This counts noise, not coverage: a violation the rules miss does not show up
  here (a prototype that evaluates `count` and `for_each` found 26 on these
  repos). The harness and the counts per repository and rule are in
  [`packages/cli/dogfood/`](https://github.com/erkos-hq/pluvian/tree/main/packages/cli/dogfood)
  (`npm run dogfood` there reruns it); the per-finding detail is about other
  people's code, so it is not published.

- **Honest degradation**: `couldNotEvaluate` for unresolvable values instead of a
  guess. The known gaps, silent passes included, are listed in the
  [`ROADMAP`](https://github.com/erkos-hq/pluvian/blob/main/docs/ROADMAP.md).
- **Defense in depth**: structural, resource-aware governance that complements
  (doesn't replace) gitleaks/secret-scanning.

---

## Documentation

The engine is documented deeply in `docs/specs/`:

- [`00-architecture-decision-record`](https://github.com/erkos-hq/pluvian/blob/main/docs/specs/00-architecture-decision-record.md) —
  why Node/TypeScript + `npx` won on adoption friction (decision locked).
- [`01-product-overview`](https://github.com/erkos-hq/pluvian/blob/main/docs/specs/01-product-overview.md) — the problem,
  "Prose as Code," positioning vs OPA/Sentinel/tfsec.
- [`02-spec-dsl`](https://github.com/erkos-hq/pluvian/blob/main/docs/specs/02-spec-dsl.md) — the `.pluvian/spec.ts` language spec.
- [`03-distribution-and-cli`](https://github.com/erkos-hq/pluvian/blob/main/docs/specs/03-distribution-and-cli.md) — `npx`
  mechanics, version pinning, the WASM-parser choice.
- [`10-graph-layer`](https://github.com/erkos-hq/pluvian/blob/main/docs/specs/10-graph-layer.md) — the dependency-graph design.
- [`ROADMAP`](https://github.com/erkos-hq/pluvian/blob/main/docs/ROADMAP.md) — what's shipped and the remaining backlog.

User docs (tutorial, how-tos, auto-generated rule catalog) live in
[`docs/user/`](https://github.com/erkos-hq/pluvian/tree/main/docs/user).

---

## Status

Working, published, provenance-attested; the VS Code extension is on the VS
Code Marketplace and Open VSX. The next engine work comes from the measured
numbers in [Credibility](#credibility): a later version is to evaluate the conditions
in `count` and `for_each`, so most findings on resources a root never
creates go away, and the violations a protective resource's zero `count`
hides show up — see
[`ROADMAP`](https://github.com/erkos-hq/pluvian/blob/main/docs/ROADMAP.md).

MIT licensed. Issues and feedback: [github.com/erkos-hq/pluvian](https://github.com/erkos-hq/pluvian).
