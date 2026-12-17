# 04 — Governance Model

This document covers how pluvian's rules are actually applied across an
organization's repositories and CI pipelines: repository topology,
defense-in-depth layering, exceptions, and production-approval
workflows. This is operational/process design, distinct from the DSL
itself (`02-spec-dsl.md`) and the CLI mechanics (`03-distribution-and-cli.md`).

## Monorepo vs polyrepo — recommended: monorepo

This is the single highest-leverage recommendation in this document.

### The polyrepo problem

If every service/team owns its own `pluvian.json` and its own copy of
`.pluvian/spec.ts`:

- **Version drift is inevitable.** Team A is on pluvian `1.3.0`, Team B
  never updated from `1.1.0`, Team C's repo has no pluvian at all because
  onboarding was missed. Compliance coverage is a patchwork that nobody
  can state with confidence.
- **Rule updates require N coordinated MRs.** A new mandatory rule (e.g.
  an LGPD data-residency requirement with a compliance deadline) means
  the platform team must open, track, and chase merges of one MR per
  repository. Some repos merge immediately; some take weeks; some never
  merge without escalation.
- **Audit trail is fragmented.** "Show me every governance violation
  across all services in the last 30 days" requires querying N separate
  CI systems with potentially different log-retention policies.
- **New-service onboarding is opt-in and therefore skippable.** A new
  repository must remember to add pluvian; if it doesn't, it is silently
  ungoverned.

### The monorepo solution

```
platform-monorepo/
├── .pluvian/
│   ├── pluvian.json      ← ONE version, for every service
│   └── spec.ts           ← ONE spec, for every service
└── services/
    ├── payments-api/terraform/
    ├── identity-service/terraform/
    ├── data-processor/terraform/
    └── checkout-service/terraform/
```

- **One `pluvian.json` update = every service updated simultaneously.**
  A single MR, one review, one merge. No coordination overhead, no
  stragglers.
- **New services are governed automatically.** A new
  `services/new-service/terraform/` directory is covered by the root
  spec with zero onboarding steps — governance coverage is a property of
  the directory structure, not an opt-in action.
- **Audit trail is a single Git history + single CI pipeline history.**
  One `pluvian check --format json` artifact per pipeline run, in one
  place, queryable via one API.
- **Exceptions are in one place** — there is one repository to search for
  them; see "Exception handling" below.

### Multiple Terraform roots (per-environment / per-service)

Real repos rarely have one flat Terraform directory — they have several
**root modules** (`env/{dev,stg,prd}`, or `services/*/terraform`). Each
root is a separate module with its own variables, so `pluvian.json`'s
`terraform` accepts an **array of roots**, and the engine parses each
independently with an **isolated `var`/`local` scope** (a `var.cidr` in
`dev` and a different one in `prd` never collide). One `pluvian.json` + one
`spec.ts` still governs them all; findings are reported with root-relative
paths so you can tell which environment each came from. `pluvian init`
detects this layout and writes the array. See
`/docs/specs/03-distribution-and-cli.md` for the config shape.

**Different rules per environment** without a second spec: give a root a
declared `environment` (`{ "path": "./env/prd", "environment": "production" }`),
and `.environment(Production)` rules apply to that root by *folder* — no
reliance on per-resource `environment` tags. This is how you make prod
stricter than dev from a single spec. The mapping is a **policy decision
the platform team owns**: `pluvian init` guesses it from folder names, but
it is meant to be edited — e.g. a team that wants **staging held to
production-level rules** maps both `./env/stg` and `./env/prd` to
`production`. For genuinely *independent* rulesets (not just strictness
tiers), give each root its own `pluvian.json` + `spec.ts` and run `check`
per root instead.

### If the organization is already polyrepo

pluvian still functions correctly per-repository. Document the
version-drift and coordination-overhead risks explicitly to the
platform team, but do not block pluvian adoption on a monorepo migration
— that is a separate, larger organizational decision. The
`pluvian.json`-driven version enforcement (see
`/docs/specs/03-distribution-and-cli.md`) still prevents *silent* drift
within any single repo; it just doesn't prevent drift *between* repos
without additional process (Renovate Bot / broadcast notifications —
optional, not core to pluvian).

## Three-layer defense in depth

No single enforcement point needs to be perfect, because the layers
overlap and each catches what the others might miss:

```
1. LOCAL (pre-commit hook)
   npx @erkos/pluvian@2 check
   Static HCL analysis, sub-second, no credentials needed.
   Fail-fast: developer fixes the issue before it's ever committed.
        │
        ▼
2. PIPELINE (CI gate)
   Same engine, same pluvian.json-pinned version.
   Runs again before `terraform plan`/`apply`.
   Cannot be bypassed by a developer skipping their local hook —
   this is the non-negotiable institutional gate.
        │
        ▼
3. PRODUCTION APPROVAL (CI manual job, conditional)
   Triggered only when a rule's effect is `RequireApproval`.
   Human sign-off required before `terraform apply` proceeds.
```

### Example pipeline wiring (GitLab CI)

```yaml
stages: [governance, plan, approval, apply]

pluvian-check:
  stage: governance
  script:
    - npx @erkos/pluvian@2 check --format json > pluvian-report.json
  artifacts:
    paths: [pluvian-report.json]
    expire_in: 90 days

terraform-plan:
  stage: plan
  needs: [pluvian-check]
  script:
    - terraform plan -out=tfplan

human-approval:
  stage: approval
  when: manual
  rules:
    - if: $PLUVIAN_REQUIRES_APPROVAL == "true"

terraform-apply:
  stage: apply
  needs: [human-approval]
  script:
    - terraform apply tfplan
```

`pluvian check` sets `PLUVIAN_REQUIRES_APPROVAL=true` (via a CI variable
file or dotenv artifact) when any evaluated rule has effect
`RequireApproval` and fired, or has `.onCouldNotEvaluate(Effect.RequireApproval)`
and could not be evaluated. If there is no such rule, the `human-approval`
manual job never appears and the pipeline proceeds straight through —
governance overhead is invisible when nothing requires it.

### Effect → exit-code contract (implemented in v0)

The engine distinguishes effects so CI can react correctly:

- **`block`** → exit **1**. A hard failure; the pipeline stops and
  `terraform apply` cannot proceed.
- **`require_approval`** → exit **0**, plus the approval signal. The check
  itself does *not* fail, so the pipeline proceeds *to* the manual gate
  rather than failing before it. The `--format json` output includes
  `"requiresApproval": true`, and each such violation carries its
  `approvers`.
- **`warn`** → exit **0**. Reported prominently but never fails the build.
- **could not evaluate** → exit **0**, unless the rule has
  `.onCouldNotEvaluate(Effect.Block)` (exit **1**) or
  `.onCouldNotEvaluate(Effect.RequireApproval)` (the approval signal), since 2.8.0.
  A module that pluvian cannot read never changes the exit code: many projects
  have one from the registry, so it would stop them all. It is in the report.

The engine emits `PLUVIAN_REQUIRES_APPROVAL=true|false` so a later
manual-approval job can gate on it. It's CI-agnostic: in **GitLab CI** it
writes a dotenv file (default `pluvian.env`, overridable with
`PLUVIAN_ENV_FILE`) that the job exposes via `artifacts:reports:dotenv`; on
**GitHub Actions** it also appends to `$GITHUB_ENV`. Since 2.6.1, a link
in the repository, in the place of the dotenv file, is replaced by a file
(`writeApprovalFile`, `src/cli/approval.ts`); a link to a folder on the way to it
is followed, so the path should have no folder that a merge request can change. If
the file cannot be written, the check ends with exit code 2, as a later job would
go by a wrong signal. GitLab consumer pipeline:

```yaml
# .gitlab-ci.yml (consumer pipeline governing their Terraform)
governance-check:
  stage: check
  script:
    - rm -f pluvian.env            # reports upload even on failure: never a committed copy
    - npx @erkos/pluvian@2 check   # writes pluvian.env
  artifacts:
    reports:
      dotenv: pluvian.env                       # exposes PLUVIAN_REQUIRES_APPROVAL

approval:
  stage: approve
  needs: [governance-check]
  rules:
    - if: '$PLUVIAN_REQUIRES_APPROVAL == "true"'
  when: manual                                 # blocks the pipeline for sign-off
  allow_failure: false
  script: [echo "approved"]
```

Note this is the *consumer's* pipeline governing their Terraform — not
pluvian's own CI (`/docs/specs/07-development-workflow.md`).

## Exception handling

When a rule genuinely should not apply to a specific resource (e.g. a
legacy system migration temporarily needs SSH access), leave the rule as
it is and put an ignore comment directly above the resource in the
Terraform file:

```hcl
# pluvian:ignore no-public-ssh: INFRA-482 — SSH until the legacy migration ends
resource "aws_security_group" "legacy_migration" {
  # ...
}
```

Such an exception is:

- **Explicit** — it stands next to the code it is for. Give the reason
  after the colon: pluvian does not require one.
- **Scoped** — to one block and, if the comment names a rule, to that rule.
  It covers everything the rule checks there, also what is added to the block
  later and what could not be evaluated. In the file of a local module, it
  holds for every call of the module.
- **Reviewed** — it goes through the MR review of the Terraform code.
- **Auditable** — the report lists each waived finding, with its place and
  the reason in the comment, and counts them beside the verdict
  (`✓ passed (12 checks), 2 waived`). Up to 2.5.9 no report had them. The code
  can also be searched for the comments (`git grep -i "pluvian:ignore"`, from
  the top of the repository), and Git history keeps the ones that were removed.
  The search does not find a comment in a `.tf.json` file that has a letter
  written as a JSON escape; the report lists what it waives.

Two things are left to the team's process, as the engine does not do them:

- **An end date.** pluvian reads no date in the reason, so the exception does
  not end by itself. Put a ticket in the reason, and go through the comments
  from time to time.
- **An approver.** Whoever can change the Terraform code can add one,
  without a change to the spec. That goes for a `RequireApproval` rule too: a
  waived finding does not ask for approval. If the security architect has to
  agree, have the MR ask for their review when a diff adds or changes an
  ignore comment, or changes or removes a block that has one.

The syntax, with several rules on one block and `.tf.json` files, is in
[handle exceptions](../user/how-to/handle-exceptions.md).

> **Not built.** Earlier versions of this document had a list of exceptions
> in `spec.ts`, each with an approver and an expiry date. The engine never had
> it. There is no `exception()`, so a spec that calls it does not load, and the
> engine does not read an `exceptions` list.

## Rule severity guidance

| Effect | When to use | CI behavior |
|---|---|---|
| `Block` | Violates a hard security/compliance requirement with no legitimate exception path (open SSH to the internet, unencrypted PII storage) | Pipeline fails, `terraform apply` cannot proceed |
| `Warn` | Best-practice deviation that may have legitimate exceptions not yet formalized | Pipeline continues, output flagged prominently |
| `RequireApproval` | Legitimate but higher-risk action that should have human sign-off (large production DB instance, cross-region data transfer) | Pipeline pauses at a manual CI job until approved |

For a rule where not knowing is as bad as a violation, add
`.onCouldNotEvaluate()`. Without it, a value that pluvian cannot resolve takes the
rule off that resource, and only the report says so.

Default new rules to `Block` unless there's a specific reason to soften
— a governance tool whose default is `Warn` trains developers to ignore
its output.

## Compliance mapping

Where a rule exists specifically to satisfy an external requirement
(LGPD, SOC2, PCI-DSS, CIS Benchmark), the `.rationale()` should cite the
specific clause or control. This turns the spec file itself into
partial compliance documentation, reviewable by an auditor without a
separate compliance-mapping spreadsheet:

```typescript
rule()
  .resource(AwsResource.SecurityGroup)
  .denyIngress(Port.SSH)
  .message('SSH must not be open to the internet')
  .rationale('CIS AWS Foundations Benchmark v1.4, control 5.2'),
```

## What this document does not cover

Central spec registries, cross-organization compliance dashboards, and
violation-trend analytics are explicitly deferred — see
`/docs/specs/05-future-cloud-layer.md`. This document covers what is
achievable with Git, CI, and a monorepo alone, which is sufficient for
v1.
