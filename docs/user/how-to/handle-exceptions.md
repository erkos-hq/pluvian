# How to handle exceptions (suppress findings)

> **Audience:** spec authors, security reviewers. When a rule legitimately shouldn't apply to a specific resource — suppress it **with a reason**, directly above the block, so the exception is auditable in the diff.

## The principle: auditable, never silent

pluvian never provides a backdoor flag that silently skips the engine. Suppression is a **comment directive placed directly above the Terraform block** that violates, with a reason (recommended, not required). When a reviewer reads the diff, they see _exactly_ what was suppressed and why — the suppression is code-reviewed alongside the change.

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

## Syntax

The directive is a comment (`#` or `//`) starting with `pluvian:ignore`. Put it **on its own line directly above a top-level block** (`resource`, `data`, `module`, `output`, `variable`, `provider`, `terraform` or `locals`), or at the end of the block's first line:

```hcl
resource "aws_security_group" "bastion" { # pluvian:ignore: bastion host — public SSH is intentional
```

It suppresses findings on that whole block.

| Form                                  | Scope                                                                               |
| ------------------------------------- | ----------------------------------------------------------------------------------- |
| `# pluvian:ignore`                    | Suppresses all findings on the block. Reason omitted (allowed but discouraged).     |
| `# pluvian:ignore: <reason>`          | Suppresses all findings on the block; reason recorded in the diff. **Recommended.** |
| `# pluvian:ignore <ruleId>`           | Suppresses findings from a specific rule only, on the block.                        |
| `# pluvian:ignore <ruleId>: <reason>` | Specific rule + reason. Most precise.                                               |

The `reason` is free text after the colon. Use it to record _why_ the exception exists (a ticket ref, a risk-acceptance note) — it shows up in code review.

A `<ruleId>` is the id the spec gives the rule with `.id('…')`, or `rule-<N>` (the rule's place in the spec) for a rule without one; `--format json` shows each finding's `ruleId`. A place changes when rules are added, removed or reordered, so give a rule of your own an `.id()` before you waive it (see [add a custom rule](./add-a-custom-rule.md)). A module pluvian did not read is reported under `pluvian.module-following`, which works here too (after 2.5.0).

**Not inside the block.** An own-line directive applies to the next top-level block below it. Written inside a block — above a nested block such as `ingress`, or above an attribute — it does not cover that block: it waives the _next_ block in the file and leaves the intended one flagged. So does one left behind above a block you deleted or commented out: remove it with the block. (Of such comments further away, only the first reaches the next block.)

**When a comment has no effect.** Check that it is directly above the real block, not above a commented-out copy. Check that it is a comment: the same text in a string or a heredoc is part of the value (up to 2.5.0 it counted). And if the file has a heredoc, check its marker (`EOT`): when it is not plain ASCII, or an invisible character such as a no-break space stands next to it on a line of its own, pluvian cannot tell for certain where blocks start and honors no ignore comment in that file (after 2.5.0). Use an ASCII marker and retype that line.

## Examples

**Suppress all findings on a block, with a reason** — the common case:

```hcl
# pluvian:ignore: public CDN bucket — public access is the product, not a misconfig
resource "aws_s3_bucket" "public_cdn" {
  bucket = "my-public-cdn"
  acl    = "public-read"
}
```

**Suppress one specific rule only** — let other rules still fire:

```hcl
# pluvian:ignore require-storage-encryption: legacy DB — encryption migration tracked in INFRA-482
resource "aws_db_instance" "legacy" {
  storage_encrypted = false
}
```

Other rules on `aws_db_instance.legacy` (e.g. tag rules, public-access rules) still evaluate normally.

**Suppress several specific rules** — one directive per rule, each with its own reason:

```hcl
# pluvian:ignore require-storage-encryption: legacy DB — encryption migration tracked in INFRA-482
# pluvian:ignore required-tags: tags come from the CMDB until the migration
resource "aws_db_instance" "stacked" {
  storage_encrypted = false
}
```

Put them directly above the block, with no blank line. Other `#` or `//` comments may stand between them, but not commented-out code (any comment with a `{` or `}`, unless it is an ignore comment itself). One more at the end of the block's first line counts too. Up to 2.5.0, only the first one counted.

**No narrower scope than a block.** A directive covers a whole top-level block: it cannot single out one `ingress` block or one attribute. To keep the rest of a block checked, name the rule (`# pluvian:ignore <ruleId>: <reason>`), so every other rule still runs on it.

**In a `.tf.json` file.** JSON has no comments, but Terraform skips a property named `"//"`. Put the directive there, in the block it is for, without a `#`:

```json
{
  "resource": {
    "aws_security_group": {
      "bastion": {
        "//": "pluvian:ignore no-public-ssh: bastion host, key-only and logged",
        "ingress": { "from_port": 22, "to_port": 22, "cidr_blocks": ["0.0.0.0/0"] }
      }
    }
  }
}
```

It must stand directly in the top-level block, not in a nested one such as `ingress`, and not outside the block. For several rules, give an array of texts. An object works too: pluvian reads the texts in it, so with CDKTF you can write `group.addOverride('//.ignore', 'pluvian:ignore no-public-ssh: bastion host')`. Each block has to start on a line of its own: where two start on one line, as in a file without line breaks, a directive in either has no effect, because it would silence both.

## When to suppress vs. fix vs. narrow scope

- **Fix the Terraform** when the finding is real and the resource should comply. Suppression is not a substitute for correctness.
- **[Narrow the rule's scope](./scope-to-environment.md)** when a rule legitimately applies _only in some contexts_ (e.g. prod-only). Don't pepper ignore directives; fix the rule's filter (`.environment()`, `.region()`, `.providerAlias()` or `.unlessTrue()`).
- **Suppress** when the violation is a genuine, documented exception (bastion host, public CDN, a legacy resource with an open migration ticket). The directive + reason is the audit trail.

## Reviewing suppressions

**In the report.** Each suppressed finding is listed under `WAIVED`, with what it is, where it is and the reason in the comment. The line with the verdict counts them (up to 2.5.9, they were in no report):

```
── WAIVED ──
○ aws_security_group.bastion  (terraform/main.tf:2): SSH must not be open to the internet (no-public-ssh, blocking)
    port 22 open to 0.0.0.0/0
    ↳ bastion host, key-only and logged

✓ passed (12 checks), 1 waived
```

- The words after the rule's id say what the finding would be without the comment: `blocking`, `approval required`, `warning` or `could not evaluate`. If the rule has [`.onCouldNotEvaluate()`](./understand-could-not-evaluate.md#make-a-gap-stop-the-check), the last one has its effect too: `could not evaluate, blocking`.
- A comment in the file of a module is listed once for each call of the module, as the findings would be.
- If several comments cover one finding, you see one that has a reason, and one that names the rule before one for all rules.
- A comment that suppresses nothing is not listed. If it starts to suppress something later, that finding is.

With `--format json` they are under `waived`, so a CI job can count them or ask for a ticket in each reason ([the format](./read-the-output.md#json)). In the VS Code extension they are in the `pluvian` output channel.

**In the code.** Because every suppression lives in the Terraform file itself, you can also search for them, from the top of the repository:

```bash
git grep -i "pluvian:ignore"
```

It needs the `-i`, as pluvian accepts `pluvian:ignore` in any letter case. It searches the files that Git tracks, hidden folders included, so it does not see a file that is not committed. Add `--recurse-submodules` if you keep modules in a submodule. In a `.tf.json` file, it does not find a comment that has a letter written as a JSON escape; the report lists what such a comment suppresses.

Some teams add a CI check that lists all suppressions, or require a ticket reference in the reason (`# pluvian:ignore: INFRA-482 …`). pluvian itself doesn't enforce a reason format — your team's review process does.

## What you cannot do

- **Suppress globally** (no `.pluvianignore` file, no `--no-check` flag). A governance tool with a silent bypass defeats its own purpose. Every suppression is local, on a block, in the diff.
- **Set an end date.** pluvian reads no date in the reason, so a directive does not end by itself. Put a ticket in the reason, and go through the directives from time to time.
- **Keep the approval.** A suppressed finding from a `RequireApproval` rule does not ask for approval. It is in the report, as `approval required`.
- **Suppress could-not-evaluate to hide a gap.** You _can_ attach the directive, but the honest path for a genuine could-not-evaluate is usually to [understand it](./understand-could-not-evaluate.md) or supply the missing value — suppression takes the gap out of the count, and it is then in the report as waived. If the rule has `.onCouldNotEvaluate()`, so that the gap stops the check, the directive is the way to let one resource through: say in the reason how you know that it is all right.

## See also

- [Understand could-not-evaluate](./understand-could-not-evaluate.md) — when a gap is honest, not an exception.
- [Scope to environment / region](./scope-to-environment.md) — fix the rule's applicability instead of suppressing per-resource.
