# How to understand "could not evaluate"

> **Audience:** security reviewers triaging findings; spec authors. This is pluvian's most-misunderstood output — read this once and the tool makes sense.

## The principle: a false positive is worse than an honest gap

When pluvian cannot _statically_ prove a rule passes or fails, it reports **could-not-evaluate** — not a guess. A tool that silently passes a check it can't actually run is worse than no tool: it gives false confidence. pluvian refuses to guess.

```
✗ 1 violation(s), 3 passed, 2 could not be evaluated
```

The `could not be evaluated` count is **informational, not a failure** — the exit code is driven by violations only (`block` → exit 1), unless a rule [says otherwise](#make-a-gap-stop-the-check). But it's surfaced prominently so gaps are visible, never silent.

## Why it fires

pluvian reads HCL statically — no `terraform plan`, no cloud, no state. A rule becomes could-not-evaluate when the value it needs can't be resolved from HCL alone:

- **A `var` with no value in the project**: no default, no `.tfvars` file that Terraform loads by itself ([which ones](#where-the-value-of-a-variable-comes-from)), and no module-caller input.
  ```hcl
  cidr_blocks = var.allowed_cidrs   # nothing sets var.allowed_cidrs → unknown
  ```
- **A compound expression pluvian doesn't model.** pluvian evaluates common Terraform built-ins (`toset`, `concat`, `flatten`, `merge`, conservative ternaries, single-interpolation string concat) — but not everything. `length(var.x)`, a function call pluvian doesn't recognize, or arithmetic stays unresolved.
- **Tags that the call of a module gives as an expression.** With `tags = merge(local.common, { team = "a" })` in the `module` block and `tags = var.tags` in the module, pluvian knows `team` and not what `local.common` has. A missing tag is could-not-evaluate since 2.13.0. Before, pluvian looked for a `local.common` in the module. pluvian knows all the tags where the call passes a map, or the name of a variable or a local that is one. It does not where that local is a `merge` itself, or where the call passes `null`: Terraform can take a default of the variable then.
- **Default tags that are not known.** The `default_tags` of the provider block can have the tag that a resource leaves out. Where pluvian does not know them all, as in `tags = var.default_tags` where nothing sets the variable, a missing tag is could-not-evaluate since 2.13.0. Before, it was a violation. The same goes for the `default_labels` of a Google provider.
- **A resource-attribute reference.** `member = google_service_account.x.email` — pluvian can't see the apply-time email address.
- **A block that may not be there.** With `for_each = var.x ? [1] : []`, and nothing that says what `var.x` is, pluvian judges the resource with the `dynamic` block and without it. If the two differ, the finding says `… block is a dynamic block with an unresolvable for_each — presence unknown`. A rule that follows references says it in the line below: `whether aws_ecs_service.a has this network_configuration block is not known` ([details](../reference/dsl.md#blocks-that-are-there-more-than-once)).
- **A registry/remote module.** A `module {}` whose source pluvian can't read locally (`terraform-aws-modules/...`) surfaces its internals as could-not-evaluate under the stable rule id `pluvian.module-following` — never a silent `0 checks`.
- **A rule for one environment or for some regions, on a resource whose environment or region is not known.** Since 2.9.0 the finding says `environment is not known` or `region is not known`, and the line below it says what the rule would report if it applies ([details](./scope-to-environment.md#when-the-environment-is-not-known)). The same goes for a rule with `.unlessTrue()` (since 2.12.0), where its attribute is not known: `enable_autopilot is not known` ([details](./scope-to-environment.md#leave-out-resources-where-an-attribute-is-true)).
- **A local module whose `source` does not say which folder is used.** The same rule id reports a path with a variable in it (`source = "./${var.name}"`) and a path into a `.terraform` folder, where `terraform init` writes. Write the path of a folder of your project instead.
- **A module call that an override file changes.** Terraform merges the `module` block of an `override.tf` or `*_override.tf` file into the call. pluvian does not, so the same rule id reports it. Write the argument in the call itself.

## Where the value of a variable comes from

pluvian takes the value that a plain `terraform plan` in that folder would take. For each path under `"terraform"` in `pluvian.json`, it looks in these places. If two of them set the same variable, the later one in this list wins:

1. the `default` of the variable. An override file (`override.tf`, `*_override.tf`) can replace it;
2. `terraform.tfvars`;
3. `terraform.tfvars.json`;
4. every `*.auto.tfvars` and `*.auto.tfvars.json`, in alphabetical order, capital letters first.

The variables of a module get their values from the call, or from their defaults. A `.tfvars` file in the module's folder is ignored, as in Terraform.

Five things to know:

- **A key that the type does not name is not there.** With `type = object({ team = string })`, Terraform drops an `owner` that the value has. Since 2.13.0 pluvian does so too for a value that it knows, so a rule that asks for the tag `owner` reports it as missing.
- **Other files are not read.** `prod.tfvars` only counts for Terraform when a command names it (`-var-file=prod.tfvars`), and pluvian cannot see that command. The same goes for `-var` and `TF_VAR_…`. If one of these sets a variable to something else, pluvian judges the value it knows.
- **A file that is not committed is not there in CI.** Many projects keep `terraform.tfvars` out of Git. Then a check on your machine uses its values and CI does not, so the two can differ. If a rule depends on a variable, give that variable a default, or commit its value in a file without secrets.
- **Write `terraform.tfvars` in small letters.** macOS and Windows usually find `Terraform.tfvars` by that name too. Terraform uses it there, and so does pluvian. Linux does not, and CI often runs on Linux.
- **Rules on hardcoded secrets go by the `.tf` files.** A password in a `.tfvars` file is never a violation: pluvian cannot tell whether that file is committed. A secret scanner such as gitleaks can. The password can still be could-not-evaluate: this happens when only the `.tfvars` file has that element of a `for_each`. And a resource that such a file turns off (`count` is 0) is not checked, also not for a password in its `.tf` file.

If pluvian cannot read one of these files, the check stops with an error. This happens when the file has a typing mistake, or when git-crypt has locked it.

## How to read a could-not-evaluate finding

Each entry names the rule, the resource, and the _reason_. Since 2.8.0, a line below it says which value is missing:

```
── COULD NOT EVALUATE ──
? aws_s3_bucket.data  (terraform/main.tf:2): tags are an unresolved reference (require-org-tags)
    var.common_tags has no value in the project
```

That tells you: _the `require-org-tags` rule couldn't decide on `aws_s3_bucket.data`, because its tags come from `var.common_tags`, and nothing in the project sets that variable._

| The line says                                                      | What it means                                                                                                                                                                                                    |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `var.x has no value in the project`                                | The variable is there, without a default, and [no file that pluvian reads](#where-the-value-of-a-variable-comes-from) sets it.                                                                                   |
| `var.x is null in the project`                                     | Its value is `null`.                                                                                                                                                                                             |
| `var.x is not declared in this folder`                             | No file in the folder has anything of that name. **This is most often a typing mistake**, and Terraform would stop at it. It is none if a tool such as Terragrunt writes the missing file before Terraform runs. |
| `the call of this module gives var.x no value that pluvian knows`  | The resource is in a module. Look at the `module` block that calls it: what it passes as `x` is not known.                                                                                                       |
| `the call of this module gives a value that pluvian does not know` | The same, for one value in a list or map that the `module` block passes.                                                                                                                                         |
| `pluvian does not know the value of aws_vpc.main.cidr_block`       | pluvian cannot work out this value: one that Terraform only knows after the apply, an element of a `for_each` that is not known, or a name in the files of a module.                                             |
| `pluvian knows no value for it in the for_each`                    | An element of a `dynamic` block leaves the attribute out, or has `null`. Or the `for_each` goes over an object that leaves out an `optional(…)` attribute: Terraform makes a block for that one too. The type of the variable can have a default for it (`optional(bool, true)`), which pluvian does not read. Write the value in the element, or in the object. |
| `the blocks of the resource have more in them than pluvian reads`  | The `dynamic` blocks of the resource, or the lists in its blocks, make more than 50,000 blocks, arguments and list items. pluvian stops there, and does not read each element of the rest. |
| `an expression that pluvian does not work out, with var.x`         | The value is a function, a condition or a text with more than one part. The names are references in it, three at most.                                                                                           |
| `two blocks of this provider configuration write default tags`     | Two `provider` blocks with the same name and alias have `default_tags` (or `default_labels`: then the line says `labels`). Terraform refuses that, unless one of them is in an override file. Write them in one block. |
| `a dynamic block makes the default tags of this provider configuration` | pluvian does not read a `dynamic "default_tags"` block. Write `default_tags` itself. |
| ``two `tag` blocks write the tag`` | Two `tag` blocks of an Auto Scaling group have the key `environment`. Blocks have no order, so pluvian does not choose one. Write one of them. |
| `a key that pluvian does not work out`                             | A map of tags, a `merge` of them or a `tag` block has a key that is an expression, such as `"${var.x}" = "y"`. So pluvian does not know which tags there are.                                                                                    |

If it ends with `(through local.y)`, the resource names `local.y`, and the rest is about what that local stands for.

More than one can be missing. Then the line has all of them up to five, with a `;` between them. If the first line does not say which attribute it is about, its name comes first: `storage_encrypted: var.a has no value in the project; deletion_protection: var.b is null in the project`.

The line never shows the expression itself, only names: those that your files declare, `each.key`, `each.value`, `count.index`, and a reference that is the whole value. An expression can have a secret in it, and the logs of CI are often public.

It is there for ports, addresses, attributes, lists, tags and the presence of a block, and since 2.10.0 for the rules on what a resource can reach (`.denyIfReachable()`, `.denyIfSharedWith()`, `.denyIfReachableAttr()`) and on what is associated with it (`.mustHaveAssociated()`, `.denyIfAssociated()`, but not for a text that is the name of a resource in another module, nor for a role whose own `inline_policy` block may not be there: the reason says it). There, the line says which attribute of which resource it is about, and this can be another resource than that of the finding: `subnet_id of aws_route_table_association.a: var.id has no value in the project`. If only the block that the reference is in may not be there, the line says which block: `whether aws_ecs_service.a has this network_configuration block is not known: var.subnets has no value in the project`. It is not there yet for IAM policies and the IAM members and roles of Google Cloud, nor for a module that pluvian cannot read, where the reason already names the module. If `pluvian.json` pins a version before 2.8.0, that version prints the report, without this line.

## What to do about it

Decide which of these you're in:

1. **The line says that a name is not declared.** Correct the name. Until then, the rule does not judge this resource.

2. **The value is genuinely unknown until apply** (a data-source lookup, a computed value). → **Accept it.** This is the honest outcome. Could-not-evaluate is not a finding to fix; it's a gap to acknowledge. If you need a definite verdict on a runtime value, that's the job of plan-time policy (OPA / Sentinel), not static HCL analysis.

3. **The value _could_ be known but the HCL doesn't expose it.** Give the variable a default, set it in a `terraform.tfvars` that you commit (CI does not see a file that is not committed), or thread a concrete value from the module caller:

   ```hcl
   # Before: var.allowed_cidrs has no default → unknown.
   # After: give it a default, or pass one from the caller.
   variable "allowed_cidrs" { default = ["10.0.0.0/8"] }
   ```

   pluvian now resolves it to a definite verdict (pass or violation).

4. **You don't actually need the rule on this resource.** Narrow the rule's [scope](./scope-to-environment.md) (e.g. environment- or provider-alias-scoped), or [suppress it with an ignore directive](./handle-exceptions.md) + a reason.

5. **pluvian doesn't model an expression you rely on heavily** (e.g. a Terraform built-in not yet supported). Check `docs/ROADMAP.md` for the compound-input coverage list, and consider filing an issue — the supported set grows release over release.

## Make a gap stop the check

For some rules, not knowing is as bad as a violation. Since 2.8.0, a rule can say so with `.onCouldNotEvaluate()`:

```ts
rule()
  .id("no-open-ssh")
  .resource(AwsResource.SecurityGroup)
  .denyIngress(Port.SSH)
  .onCouldNotEvaluate(Effect.Block)
  .message("SSH must not be open to the internet");
```

Then a check of this rule that could not be evaluated fails the build:

```
── COULD NOT EVALUATE, BLOCKING ──
✗ aws_security_group.web  (terraform/main.tf:7): ingress port or cidr is an unresolved reference (no-open-ssh)
    var.admin_cidr has no value in the project

✗ no violations, but 1 could not be evaluated (blocking: 1) — review the section above (5 passed)
```

| In the rule                                   | If it could not be evaluated                                                                                                                  |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| nothing                                       | It is in the report, and changes nothing.                                                                                                     |
| `.onCouldNotEvaluate(Effect.RequireApproval)` | The check asks for [approval](./read-the-output.md#require_approval--the-manual-gate), with the names in `.approvers()`. The exit code is 0. |
| `.onCouldNotEvaluate(Effect.Block)`           | The exit code is 1.                                                                                                                           |

It is separate from `.onViolation()`, which says what a violation does. `Effect.Warn` is refused, as the finding is in the report anyway.

If pluvian already sees that the resource breaks a condition of the rule, the finding for that condition is the violation, and `.onViolation()` decides. So be as strict there as here: in a rule that only warns about a violation and blocks on a gap, one port that is known to be open turns a check that fails into one that passes.

- **Give the rule an `.id()`.** This finding shows the id of the rule and not its message, and without one the id is its place in the spec, such as `rule-3`.
- **Begin with the few rules that matter most.** In the public repositories that pluvian is tested on, the presets give about five times as many gaps as violations. You can [give it to a whole preset](./use-the-cis-presets.md#make-a-preset-strict-about-gaps), but look first at how many you have.
- **To let one through,** put an [ignore comment](./handle-exceptions.md) with the reason above the resource.
- **`pluvian.json` has to pin 2.8.0 or later.** An older version does not know the method, and stops with exit code 2.

### What it does not catch

It only counts where pluvian tried to evaluate the rule on a resource. So these still do not stop a check:

- **A module that pluvian cannot read,** such as one from the registry. pluvian does not see the resources in it, so a security group in there can open SSH to the internet, and the rule says nothing. The module is in the report as `pluvian.module-following`. Check such a module in its own repository, put a copy of it in yours, or check the plan with another tool.
- **A resource that the rule's `.environment()`, `.region()`, `.providerAlias()` or `.unlessTrue()` leaves out:** one whose environment or region is known to be another, one on another provider alias, and one where the attribute of `.unlessTrue()` is known to be `true`. Since 2.9.0 (2.12.0 for `.unlessTrue()`), a resource whose environment, region or attribute is not known is not left out for that reason: where the rule would not hold on it, it is could-not-evaluate, and counts here ([how to read it](./scope-to-environment.md#when-the-environment-is-not-known)).
- **Forms that pluvian does not read yet,** such as the environment variables of a Lambda function given as one value (`variables = var.env`). The [roadmap](../../ROADMAP.md) has them. Since 2.8.1, a list of rules or routes given as one value counts, as in `ingress = var.rules` or `route = local.routes`.
- **A resource type that the rule does not name,** and one that pluvian does not know (`NOT GOVERNED`).

## Could-not-evaluate vs. ungoverned — don't confuse them

Two distinct "gap" categories, both surfaced but for different reasons:

| Output category        | Meaning                                                                            | Action                                                                 |
| ---------------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| **could not evaluate** | pluvian has a rule for this resource, but can't statically resolve a value it needs | Review the reason; accept, supply a default, narrow scope, or suppress |
| **ungoverned**         | pluvian does not know the resource type, so no rule can check it                   | Check it with another tool, or accept the coverage gap                 |

Both are visible so coverage is honest. A clean run has 0 violations, 0 could not evaluate, 0 ungoverned and 0 waived — that's a fully-resolved project without exceptions, in which pluvian knows every resource type.

It does not mean that a rule checks every resource. A resource of a type that pluvian knows, but that no rule of your spec names, is in no list. The [resource → rules index](../reference/rules/resource-index.md) shows which types the shipped rules cover.

## In SARIF / JSON output

Could-not-evaluate entries appear as `note`-level results in SARIF (visible in the security dashboard, but they do not gate) and in the `couldNotEvaluate` array in JSON. If the rule has `.onCouldNotEvaluate()`, the level is `error` for `Effect.Block` and `warning` for `Effect.RequireApproval`, and the entry in JSON has an `effect`. Use the level/array to filter them in your own dashboards. One that an [ignore comment](./handle-exceptions.md) waived is in neither: it is in the [`waived` list](./read-the-output.md#json).

## See also

- [What pluvian does / doesn't](../what-it-does.md) — the static-only boundary.
- [Read the output](./read-the-output.md) — exit codes, JSON, SARIF.
- [Handle exceptions](./handle-exceptions.md) — when could-not-evaluate is a legit gap you want to suppress.
