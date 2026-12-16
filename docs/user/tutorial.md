# Tutorial — pluvian in 5 minutes

> **Goal:** go from zero to a custom rule catching a real violation, then green, then wired to CI. Copy-paste each block. ~5 minutes, no cloud credentials, no Terraform install required.

You'll build a tiny Terraform project, scaffold pluvian, add **one custom tag rule**, watch it flag a missing tag, fix the `.tf`, re-run green, and ship it to CI.

## 0. Prerequisites

- **Node.js ≥ 18** (to run pluvian via `npx`).
- **Terraform `.tf` files** — you don't need `terraform` installed; pluvian reads HCL directly (no `plan`).
- **No pluvian install** — `npx` pulls a pinned version per run.

## 1. Make a tiny Terraform project

```bash
mkdir pluvian-demo && cd pluvian-demo
mkdir terraform
cat > terraform/main.tf <<'EOF'
resource "aws_s3_bucket" "data" {
  bucket = "my-data-bucket"

  tags = {
    Name = "data"
  }
}
EOF
```

That bucket is missing any org-level governance tags — exactly the kind of thing AI code-gen omits. pluvian will catch it.

## 2. Scaffold pluvian

```bash
npx @erkos/pluvian@2 init
```

This creates two files:

- **`.pluvian/spec.ts`** — your rule spec (TypeScript). The scaffold ships a sensible starter.
- **`pluvian.json`** — points pluvian at the spec and the terraform dir, and pins the version (so CI never silently drifts).

> The version in `pluvian.json` is the one that checks your project, whichever one `npx` starts. Never use `@latest` (a governance tool that floats its own version defeats its own purpose). When you want a newer one, see [raise the version](./how-to/raise-the-version.md).

## 3. Run the starter spec

```bash
npx @erkos/pluvian@2 check
```

You'll see output from the bundled `coreSecurity` rules, and the bucket already fails one of them: `coreSecurity` requires `team`, `cost_center` and `environment` tags. Your org has tags of its own too — time to add a rule for those.

## 4. Add a custom rule (the bit that matters)

Open `.pluvian/spec.ts` and add this rule to the `spec` array, after `...coreSecurity` — require the tags your org mandates. The whole file:

```ts
import { coreSecurity, rule, AwsResource } from "@erkos/pluvian";

// Your org's tag taxonomy — a TypeScript enum gives you autocomplete +
// typo-proofing in your editor (run `npm i -D @erkos/pluvian` for the types).
enum OrgTag {
  Owner = "owner",
  CostCenter = "cost_center",
  DataClassification = "data_classification",
}

export const spec = [
  ...coreSecurity,
  rule()
    .resource(AwsResource.S3Bucket)
    .mustHaveTags(OrgTag.Owner, OrgTag.CostCenter, OrgTag.DataClassification)
    .message(
      "S3 buckets must carry owner, cost_center, and data_classification tags",
    )
    .rationale(
      "Org policy FIN-117 — cost allocation + data-handling audit trail",
    ),
];
```

> **Tip — editor autocomplete:** `npm i -D @erkos/pluvian` installs the types locally so your editor lights up `AwsResource.`, `Tag.`, and every rule condition with autocomplete + red squiggles on typos. CI stays zero-install via `npx`.

## 5. Re-run — see the violation

```bash
npx @erkos/pluvian@2 check
```

Output:

```
── BLOCKING ──
✗ aws_s3_bucket.data  (terraform/main.tf:1)
    Required tags: team, cost_center, environment
    missing tags: team, cost_center, environment
    ↳ Common control: ownership + cost allocation — SOC CC5.2, NIST AC-2
✗ aws_s3_bucket.data  (terraform/main.tf:1)
    S3 buckets must carry owner, cost_center, and data_classification tags
    missing tags: owner, cost_center, data_classification
    ↳ Org policy FIN-117 — cost allocation + data-handling audit trail

✗ 2 violation(s), 4 passed, 0 could not be evaluated
```

Your rule fires next to `coreSecurity`'s. The exit code is **1** (blocking violation) — CI would fail here. That's the whole point.

## 6. Fix the Terraform

Edit `terraform/main.tf` to add the tags both rules require:

```hcl
resource "aws_s3_bucket" "data" {
  bucket = "my-data-bucket"

  tags = {
    Name                = "data"
    team                = "data-platform"
    cost_center         = "1234"
    environment         = "prod"
    owner               = "team-data"
    data_classification = "internal"
  }
}
```

## 7. Re-run — green

```bash
npx @erkos/pluvian@2 check
```

```
✓ passed (6 checks)
```

Exit code **0**. CI passes.

## 8. Handle an honest exception (optional)

Some resources legitimately violate a rule — a bastion host needs public SSH, a public CDN bucket shouldn't block all public access. Suppress the finding **with a reason**, in a comment on its own line directly above the block, so it's auditable:

```hcl
# pluvian:ignore: bastion host — public SSH is intentional (key-only, session-logged)
resource "aws_security_group" "bastion" {
  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}
```

Without the directive, `coreSecurity` flags this group twice (SSH open to the internet, missing tags); with it, the check passes, and the report lists both under `WAIVED` with your reason. The directive suppresses findings on the block below it; the reason is right there in the diff for review. Keep it above the block (or at the end of the block's first line): written inside the block, it does not cover that block and waives the next one in the file instead. See [handle exceptions](./how-to/handle-exceptions.md) for the full syntax (suppress one rule by its id, what a directive covers).

## 9. Wire it to CI

That's the whole CI integration — pin the version, run `check`:

**GitHub Actions** (`.github/workflows/pluvian.yml`):

```yaml
name: pluvian check
on: [pull_request, push]
permissions:
  contents: read # a read-only token: check out and run the check
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      # each action pinned to a commit SHA, its version in the comment
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false # later steps do not get the token
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with: { node-version: "26" }
      - run: npx @erkos/pluvian@2 check
```

**GitLab CI** (`.gitlab-ci.yml`):

```yaml
pluvian:check:
  stage: test
  image: node:26
  script: [npx @erkos/pluvian@2 check]
```

Want findings in the GitHub **Security tab** with file:line PR annotations? Emit SARIF and upload it — see [read the output](./how-to/read-the-output.md#sarif--github-security-tab).

The check goes by the files of the branch, so have changes to `pluvian.json`, `.pluvian/` and the CI file reviewed: see [protect the rules](./how-to/protect-the-rules.md).

Want them **in your editor, while the Terraform is being written**? Install the [VS Code extension](https://marketplace.visualstudio.com/items?itemName=erkos.pluvian-vscode) — the same engine, as squiggles on save. See [use the extension](./how-to/use-the-extension.md).

## You're done

You now have:

- A version-pinned, zero-install governance check.
- A custom rule expressing **your org's policy**, in reviewable TypeScript.
- A CI gate that fails on violations, with an auditable exception path.
- (Optional) in-editor diagnostics from the same engine as the CLI and CI.

## Where next

- **[What pluvian does / doesn't](./what-it-does.md)** — the honest boundaries (could-not-evaluate, ungoverned, static-only).
- **[Rule reference](./reference/rules/all-rules.md)** — every shipped rule, what it checks, its rationale, framework mapping.
- **[DSL reference](./reference/dsl.md)** — every rule condition, scoping knob, and effect.
- **[How-tos](./how-to/)** — common tasks (require org tags, scope to prod, read could-not-evaluate, …).
