# Changelog

All notable changes to this package are documented here. Versions follow
[semver](https://semver.org/). Notably, **new spec DSL vocabulary (new rule
conditions, resource types, or attributes) is treated as a feature release**,
not a patch — even when strictly backward-compatible, consumers should know
whether re-reading their spec is warranted.

> Pre-2.0.0 entries below were published as `@dotzen/dotzen` — the same tool,
> before the rebrand (see 2.0.0).

## 2.12.0 (unreleased)

A rule can now say where it does not apply, with `.unlessTrue()`. `cisGcp` uses it to stop two false findings on GKE
Autopilot clusters.

**The version in `pluvian.json` decides which pluvian the CLI runs.** To get this, raise it to `2.12.0`.

### Fixed — GKE Autopilot clusters

```hcl
resource "google_container_cluster" "main" {
  name             = "main"
  location         = "us-central1"
  enable_autopilot = true
}
```

Google always has Workload Identity and Shielded Nodes on in such a cluster, and
[nobody can turn them off](https://docs.cloud.google.com/kubernetes-engine/docs/resources/autopilot-standard-feature-comparison).
Up to 2.11.0, `cisGcp` reported both as missing. For Shielded Nodes there was no way to do what the finding asks, as the
provider refuses `enable_shielded_nodes` beside `enable_autopilot`.

| `enable_autopilot`                                     | `gke-workload-identity` (block) and `gke-shielded-nodes` (warn)                             |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| `true`                                                 | Do not apply to the cluster                                                                 |
| `false`, `null` or left out                            | As before                                                                                   |
| Not known, as in `var.autopilot` where nothing sets it | Could-not-evaluate where the finding was a violation. It names the variable. Else as before |

The other rules on GKE clusters still apply to Autopilot clusters: Google does not list private nodes, nor legacy ABAC,
among what it sets there itself.

### Added — `.unlessTrue(attribute)`

Your own rules can use it too:

```ts
rule()
  .id('gke-workload-identity')
  .resource(GcpResource.ContainerCluster)
  .unlessTrue(GcpAttribute.EnableAutopilot)
  .mustHaveBlock(Block.WorkloadIdentityConfig)
  .message('GKE clusters must enable Workload Identity'),
```

- **It is a filter,** like `.region()`. On a resource that it leaves out, the rule reports nothing and counts no check
  as passed.
- **Only a `true` that pluvian knows leaves a resource out.** An attribute that is left out counts as not `true`, also
  where the provider's default is `true`.
- **It takes one attribute,** once per rule.
- **It is not for exceptions.** For one resource that may break a rule, use an
  [ignore comment](https://github.com/erkos-hq/pluvian/blob/main/docs/user/how-to/handle-exceptions.md) with a reason.

[How to use it](https://github.com/erkos-hq/pluvian/blob/main/docs/user/how-to/scope-to-environment.md#leave-out-resources-where-an-attribute-is-true).

The vocabulary has one more attribute, `GcpAttribute.EnableAutopilot`.

### Before you upgrade

- **The build can pass where it failed,** if its only blocking finding was `gke-workload-identity` on an Autopilot
  cluster, or on a cluster of which pluvian does not know whether it is one. The second case is could-not-evaluate now,
  which is reported but does not fail the build. Give the variable a value
  [in a place that pluvian reads](https://github.com/erkos-hq/pluvian/blob/main/docs/user/how-to/understand-could-not-evaluate.md#where-the-value-of-a-variable-comes-from),
  and pluvian knows. Or
  [make such a gap stop the check](https://github.com/erkos-hq/pluvian/blob/main/docs/user/how-to/understand-could-not-evaluate.md#make-a-gap-stop-the-check).
- **An ignore comment for one of the two rules on an Autopilot cluster** has nothing to waive any more. You can delete it.
- **The number of checks that passed can be lower:** an Autopilot cluster that has a `workload_identity_config` block
  passed the rule, and now the rule leaves it out.
- **Where each cluster leaves `enable_autopilot` out, or has it as `false` or `null`, nothing changes.** That is so for
  the 26 public repositories that we test each release on. In a sample of public Terraform with 90 GKE clusters, 14 of
  them Autopilot, the 24 false findings are gone and no other finding changes.

## 2.11.0

A nested block, such as `access_logs { … }` or `dynamic "ingress" { … }`, can be there once, more than once, or not
at all. pluvian now judges each of them, and a block that Terraform does not make no longer counts. Up to 2.10.0 a rule
often judged one block for all of them, and read a block that is switched off as if it were there. So a rule could pass
by mistake, and the report did not say so.

Read **Before you upgrade** if your Terraform has `dynamic` blocks with a condition, or a block that is there more than
once.

**The version in `pluvian.json` decides which pluvian the CLI runs.** To get this, raise it to `2.11.0`.

### Fixed — a block that is switched off is no block

```hcl
variable "access_logs" {
  default = false
}

resource "aws_lb" "web" {
  dynamic "access_logs" {
    for_each = var.access_logs ? [1] : []
    content {
      bucket  = "logs"
      enabled = true
    }
  }
}
```

This load balancer has no access logs. 2.10.0 read `enabled = true` and passed it. Now the rule of `cisAws` reports it,
and the finding says why there is no block:

```text
‼ aws_lb.web  (terraform/main.tf:5)
    Load balancers must enable access logs
    must be true: access_logs.enabled (no access_logs block: var.access_logs is false)
```

pluvian goes by the condition where it knows it: from a default, from a `.tfvars` file that Terraform loads by itself,
or from the call of a module.

| In a block that is switched off                                             | Up to 2.10.0       | Now                                               |
| --------------------------------------------------------------------------- | ------------------ | ------------------------------------------------- |
| An argument that a rule asks for, such as `enabled = true`                  | A pass             | A violation                                       |
| A block that `.mustHaveBlock()` asks for                                    | Could-not-evaluate | A violation                                       |
| A block that `.denyBlockPresence()` denies                                  | Could-not-evaluate | A pass                                            |
| An open port, a statement of an IAM policy, or an `inline_policy` of a role | Could-not-evaluate | It does not count                                 |
| A hardcoded secret, for `.denyLiteral()`                                    | A violation        | A violation, as before: the secret is in the file |

The notes of 2.5.1 say that a port behind a switch that is off is could-not-evaluate. That is no longer so.

### Fixed — a rule asks each block, and not one of them

```hcl
resource "google_bigquery_dataset" "reports" {
  dataset_id = "reports"

  dynamic "access" {
    for_each = ["allAuthenticatedUsers", "projectReaders"]
    content {
      role          = "READER"
      special_group = access.value
    }
  }
}
```

Everybody with a Google account can read this dataset. 2.10.0 saw the last block only, and passed it. Now it is a
violation, and the finding says which block it is:

```text
✗ google_bigquery_dataset.reports  (terraform/main.tf:1)
    BigQuery datasets must not grant access to allAuthenticatedUsers
    access.special_group is "allAuthenticatedUsers" (in the 1st of 2 access blocks)
```

- **A rule that asks for a value** (`.mustBeTrue()`, `.mustEqual()` and the like) holds if it holds in each block. A
  block that leaves the argument out counts as one without it: `(left out in the 2nd of 2 setting blocks)`.
- **`.denyValue()` and `.denyWhenTrue()`** fire if one block has the value.
- **`.listContains()`, `.listMustInclude()` and the rules that follow references** read the values of all blocks.

### Changed — a block that may not be there is judged both ways

With `for_each = var.logs ? [1] : []`, and no value for `var.logs` in the project, nobody can tell from the files
whether there is a block. pluvian now judges the resource with the block and without it. If both give the same answer,
that is the answer. If they do not, the rule is could-not-evaluate, and the finding names what is not known. In the
load balancer above:

| In the block      | Up to 2.10.0 | Now                                                              |
| ----------------- | ------------ | ---------------------------------------------------------------- |
| `enabled = true`  | A pass       | Could-not-evaluate: it passes with the block, and not without it |
| `enabled = false` | A violation  | A violation: it does not pass either way                         |

This is so for every rule on an argument, a list, a block or a reference in such a block. A database behind a `route`
that may not be there was a violation of `.denyIfReachable()`. Now it is could-not-evaluate:

```text
? aws_db_instance.orders  (terraform/main.tf:54): whether there is a path to aws_internet_gateway is not known
    whether aws_route_table.a has this route block is not known: an expression that pluvian does not work out, with var.public
```

Two things stay as they were: a hardcoded secret in such a block is a violation, and an open port in it is
could-not-evaluate.

The [DSL reference](https://github.com/erkos-hq/pluvian/blob/main/docs/user/reference/dsl.md#blocks-that-are-there-more-than-once)
has the details.

### Changed — `coreSecurity` knows one more secret attribute

Its rule on secret outputs now also looks for `aws_iam_access_key.ses_smtp_password_v4`, the password for sending mail
with that key. An output that shows it needs `sensitive = true`.

### Also fixed

- **`.denyPlaintextListener()`** was a violation where the type of an action is not known and can be `redirect`, such as
  `type = var.kind`. It is could-not-evaluate now.
- **`.denyPlaintextEnvSecrets()`** also reads the `environment` of a Lambda function, and the `service_config` of a
  Google one, where a `dynamic` block makes it.
- **`.mustBeSet()`** called every list left out. A list with something in it is set.
- **`.listContains()` and `.listMustInclude()`** take one value as a list of one: `name = "containerInsights"` was never
  found.
- **Values are read as Terraform reads them.** A value for a variable becomes one of the `type` of that variable. So in a
  module with `type = number`, `var.port == 22` is true for `port = "22"`, and pluvian took it as false. Where it cannot
  tell the type of a value, such a comparison is not known. And an override file decides over a variable or a local
  whatever its name is; one that sorts before the other files, such as `a_override.tf`, had no effect.
- **An override file that changes the call of a module** is always reported as not merged, by
  `pluvian.module-following`. That was missing if the file had a `source` for the module, or a `count = 0`.
- **There is a limit.** The `dynamic` blocks of one resource, and the lists in them, add at most 50,000 blocks,
  arguments and list items. A block that would go beyond it is could-not-evaluate, and the finding says so.

### Before you upgrade

Run the check once with the new version before you raise the pin in CI.

- **A build that passes can fail.** Most often that is a block for logs, encryption or private access that a variable
  switches on and that is off by default. Other new violations are a bad value in one of several blocks, a secret in an
  `environment` that a `dynamic` block makes, a single value that `.listContains()` now finds, and an output that shows
  an SMTP password.
- **pluvian does not see a value that a command sets** (`-var`, `-var-file`, `TF_VAR_…`). If a block is off by default
  and you switch it on that way, pluvian takes it as off. So it can report that a block for logs is missing where your
  plan has it, and pass a port that your plan opens. Put the value in a `terraform.tfvars` file.
- **A build that fails can pass.** A violation becomes could-not-evaluate where it goes by a block that may not be
  there, and for an HTTP listener whose action is not known. And a database passes `.denyIfReachable()` if its only way
  to the internet gateway is a route that is switched off.
- **There are more could-not-evaluate findings.** They change the exit code only for a rule with
  `.onCouldNotEvaluate()`. To fail the build for one, use `.onCouldNotEvaluate(Effect.Block)`. A value for the variable
  in a `terraform.tfvars` file often settles it.
- **On the 26 public repositories that we test each release on, nothing changes.** We also ran `coreSecurity` and the
  CIS presets on 2,411 other folders of public Terraform, more than half of them chosen because they have such blocks.
  There are 53 new violations: 17 load balancers without access logs, 9 GKE clusters without private nodes, 6 machines
  with a public address, and 21 others. 42 checks are could-not-evaluate now, and 67 pass that did not.
- **The JSON report has no new field.** Many findings have new words, as they name the block or say why there is none.

## 2.10.0

Rules that follow a reference from one resource to another now find it inside something larger, such as
`element(aws_subnet.public[*].id, 0)`. A database is followed to the subnets of its subnet group. And the rule on
secret outputs finds a secret however the output is written. Up to 2.9.2 most of these passed, and the report did not
say so.

Read **Before you upgrade** if your spec uses `coreSecurity`, `cisAws`, `cisAzure` or `dataProtection`, or one of these
methods: `.denyIfReachable()`, `.denyIfSharedWith()`, `.denyIfReachableAttr()`, `.mustHaveAssociated()`,
`.denyIfAssociated()` and `.denyInsensitiveSecretOutput()`.

**The version in `pluvian.json` decides which pluvian the CLI runs.** To get this, raise it to `2.10.0`.

### Fixed — a reference inside something larger was not followed

```hcl
resource "aws_instance" "web" {
  subnet_id = element(aws_subnet.public[*].id, 0)
}
```

2.9.2 passed this instance under `.denyIfReachable(AwsResource.InternetGateway)`. Now it is a violation, as it is with
`aws_subnet.public[0].id`. The value is read as an expression, for each rule that follows references:

| The value                                                                                                                | What the rule does                                                                                  |
| ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| `one(…)`, `element(…)`, `try(aws_subnet.a.id, null)`, or `each.value.id` with `for_each = aws_subnet.a`                  | It follows the reference, as the plain one.                                                         |
| `var.on ? aws_subnet.a.id : aws_subnet.b.id`                                                                             | It follows both. Could-not-evaluate if one of them, or each, would be a violation, and else a pass. |
| `module.net.subnet_id`, `data.aws_subnet.a.id`, a variable without a value, or a function that pluvian does not work out | Could-not-evaluate.                                                                                 |

- **`.denyIfReachable()`, `.denyIfSharedWith()` and `.denyIfReachableAttr()`** also look at the values of the resources
  on the way. With `security_groups = var.sgs`, a load balancer may share the group of a database. So the database is
  could-not-evaluate, and 2.9.2 passed it.
- **`.mustHaveAssociated()` and `.denyIfAssociated()`** read lists too (`roles = [aws_iam_role.a.name]`). A repository
  whose lifecycle policy says `repository = each.value.name`, with `for_each = aws_ecr_repository.all`, was reported as
  one without a policy. It passes now.
- **A finding names the value that is missing,** and the resource that has it:
  `security_groups of aws_lb.front: var.sgs has no value in the project`.

The [DSL reference](https://github.com/erkos-hq/pluvian/blob/main/docs/user/reference/dsl.md#cross-resource-association)
has the details.

### Fixed — a database is in the subnets of its subnet group

An `aws_db_instance` names no subnet. It names a subnet group, and pluvian did not follow that. So the rule of `cisAws`
that a database must not be in a public subnet could not fail for one. Now it goes on to each subnet of the group,
which the database can name by a reference or by its `name`:

```text
✗ aws_db_instance.orders  (terraform/main.tf:31)
    Database instances must not be in a public subnet (reachable to an Internet Gateway)
    reachable to aws_internet_gateway via: aws_db_instance.orders (db_subnet_group_name) → aws_db_subnet_group.public (subnet_ids) → aws_subnet.all["public"] ←(subnet_id) aws_route_table_association.public (route_table_id) → aws_route_table.public (route.gateway_id) → aws_internet_gateway.main
```

- **One `aws_subnet` block can have a public and a private subnet.** With `for_each = { public = …, private = … }`,
  `aws_subnet.all["private"]` counted as public by the route table of `aws_subnet.all["public"]`. Now they are two
  subnets, where the key is a plain text or a number.

### Changed — a way through another machine is could-not-evaluate

A private subnet often sends its traffic out by a NAT machine in a public subnet, or by a peering. 2.9.2 followed that
way back to the internet gateway, and reported what is in the private subnet as public. pluvian cannot tell from the
files whether that machine lets traffic in, as a firewall can. So the finding is could-not-evaluate now:
`a route leads to aws_instance.nat, and what comes in by that is not known`. The same goes for a way through another
machine in the same subnet that has a second interface. A NAT gateway lets nothing in, so a way ends there.

### Fixed — a secret in an output, however it is written

`.denyInsensitiveSecretOutput()` found a secret only where it was the whole value of the output. Without
`sensitive = true`, these are findings now:

| The value of the output                                                                       | The finding                                                              |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `aws_db_instance.a[0].password`, `aws_db_instance.a[*].password`                              | A violation.                                                             |
| `nonsensitive(aws_db_instance.a.password)`                                                    | A violation. Terraform takes this one, and shows the secret in the plan. |
| `sha256(aws_db_instance.a.password)`, or the secret in a conditional, a list, a map or a text | Could-not-evaluate.                                                      |
| `aws_db_instance.a`, the whole resource                                                       | Could-not-evaluate.                                                      |

`issensitive(…)`, the number of the instances and any other attribute pass.

### Changed — `coreSecurity` knows four more secret attributes

Its rule on secret outputs now also looks for `aws_db_instance.password`, `aws_rds_cluster.master_password`,
`aws_iam_access_key.secret` and `data.aws_secretsmanager_secret_version.secret_string`. The password of an
`aws_db_instance` is `password`. The rule asked for `master_password` there, so it had never found one.

### Removed — the rule `no-aws-managed-kms` of `dataProtection`

It asked for `key_manager` on an `aws_kms_key`, which has no such argument. So it could never fail. The method that it
used, `.denyIfReachableAttr()`, stays.

### Also fixed

- `.denyIfReachableAttr()` with a number, such as `.denyIfReachableAttr(…, 7)`, never matched. It does now.
- Two resources whose names differ only after a letter outside ASCII, such as `réseau_a` and `réseau_b`, were one for
  the rules that follow references.

### Before you upgrade

Run the check once with the new version before you raise the pin in CI.

- **A build that passes can fail.** These can be new violations: a database in a public subnet, a resource whose
  reference was inside something larger, and an output that shows a secret.
- **There are more could-not-evaluate findings.** They change the exit code only for a rule with
  `.onCouldNotEvaluate()`. With `Effect.Block`, such a rule now fails for each database whose subnets a variable or a
  module gives, and for each output that has a secret in a larger value until it sets `sensitive = true`.
- **A build that fails can pass.** A violation can become could-not-evaluate, also a right one. One
  `aws_s3_bucket_versioning` with `bucket = data.aws_s3_bucket.x.id` can be that of any bucket. So
  `.mustHaveAssociated()` no longer reports the buckets without a versioning as violations, and says for each that it
  cannot tell. The same goes for `.denyIfReachable()` and a resource behind a NAT machine or a peering. To fail the
  build there too, use `.onCouldNotEvaluate(Effect.Block)`.
- **Rules after `...dataProtection` in your spec have new numbers,** as the pack has one rule less: `rule-14` is
  `rule-13` now. This is about rules without an `.id()`. A comment `# pluvian:ignore rule-13` then waives **another
  rule** than the one that you meant, and the finding that you had waived is back. Look for `pluvian:ignore rule-` in
  your Terraform files, and correct the numbers. The JSON and SARIF reports name these rules by the same numbers.
  `init --profile regulated` writes a spec with a rule after this pack.
- **On the 26 public repositories that we test each release on, there is no new violation.** 57 checks that passed are
  could-not-evaluate now: 45 on databases and 12 on Azure machines, whose subnets, groups or interfaces come from a
  variable or a module. So are 2 violations, on two ECR repositories that an example never creates.
- **The JSON report has no new field.** Some reasons of could-not-evaluate findings have new words.

## 2.9.2

### Fixed — a reference was compared as text

Terraform reads the names in a reference, not its text. So these are all the same reference, `aws_subnet.public.id`:

```hcl
subnet_id = aws_subnet . public . id
subnet_id = aws_subnet /* the public one */ .public.id
subnet_id = resource.aws_subnet.public.id
subnet_id = (aws_subnet.public.id)
```

pluvian compared the text, and found `aws_subnet.public.id` only. So a rule that follows references from one resource to
another did not find the next one:

- **`.denyIfReachable()`, `.denyIfSharedWith()` and `.denyIfReachableAttr()` passed the resource.** So did
  `.denyIfAssociated()`, which `coreSecurity` uses for inline IAM policies, and `.denyInsensitiveSecretOutput()` passed
  the output.
- **`.mustHaveAssociated()` reported a resource that has what the rule asks for:** a bucket whose versioning names it
  in one of these forms.
- **Other rules could not evaluate the value,** as in `storage_encrypted = (var.encrypted)`. Nor could the two rules on
  associated resources where the reference is in parentheses. In one rare case `.denyLiteral()` passed a hardcoded secret
  instead: one given as `each . value`, inside a module whose own `each.value` is null.

Now each of these forms is read as the plain one, in `.tf` and in `.tf.json` files, wherever a reference can be:

- Spaces, tabs, line ends and comments around a dot, and before or in an index: `aws_subnet.public [ 0 ].id`.
- The prefix `resource.`, in front of a resource type and a name. Where `resource` is another name, it stays: that of a
  `dynamic "resource"` block (`resource.value`), or the variable of a `for`.
- Parentheses around a reference that is the whole value.

### Before you upgrade

- **Nothing changes in a project that writes its references in the plain form.** `terraform fmt` takes the spaces out,
  and leaves the other forms. On the 26 public repositories that we test each release on, no finding changes.
- **Where a reference is written in one of these forms,** a rule can report a resource that 2.9.1 passed or could not
  evaluate, and give exit code 1 if the rule blocks. A false report of `.mustHaveAssociated()` goes.
- **The version in `pluvian.json` decides which pluvian the CLI runs.** So raise it to `2.9.2`.

## 2.9.1

### Fixed — the name of a provider configuration was compared as text

In `provider = aws.west` Terraform reads names, not text. So it takes spaces, tabs and comments around the dot, and
quotes around it all:

```hcl
resource "aws_db_instance" "orders" {
  provider          = aws . west # the same as aws.west
  storage_encrypted = false
}
```

pluvian compared the text, and did not find the configuration `aws.west`. So a rule with `.providerAlias("west")` left
this resource out, the region of the resource was not known, and its environment could be that of other default tags.

Now each spelling that Terraform takes is the same name:

- **In the `provider` of a resource or a data source,** in `.tf` and in `.tf.json` files.
- **In the `providers` of a module call,** on both sides: `aws . replica = aws . west`. With a space in the name on the
  left, the module kept the configuration of that name that the root has, if any, and so its region.
- **In the `alias` of a provider block** that is written in parentheses: `alias = ("west")`.
- **With the key of an instance after it,** which OpenTofu has: `aws.west["a"]` is the configuration `aws.west`. What
  its block takes from the key, as in `region = each.value`, is not known.

A region rule found `aws .west`, with a space before the dot only, up to 2.8.2, and not on 2.9.0. It finds it again.

### Docs

- The GitHub Actions example that uploads the SARIF report names version 4.39.7 of `github/codeql-action`. The security
  problem that 4.39.7 fixes is in the `init` step of that action, which the example does not use.

### Before you upgrade

- **Nothing changes in a project that writes each of these names as `aws.west`.** On the 26 public repositories that we
  test each release on, no finding changes.
- **Where a name is written in another way,** a rule with `.providerAlias()`, `.region()`, `.environment()` or
  `.denyNonApprovedRegion()` can report a resource that 2.9.0 left out, passed or could not evaluate, and give exit
  code 1 if the rule blocks. Where 2.9.0 went by the region or the environment of another configuration, a finding can
  also go, or become could-not-evaluate.
- **The version in `pluvian.json` decides which pluvian the CLI runs.** So raise it to `2.9.1`.

## 2.9.0

A rule for one environment or for some regions no longer leaves out a resource whose environment or region pluvian
cannot tell. Up to 2.8.2 such a resource was left out, and the report did not mention it. Now the rule is evaluated on
it, and where it would not hold, the finding is could-not-evaluate. More ways to say the environment and the region are
read too, so more resources get a verdict.

Read **Before you upgrade** if your spec calls `.environment()`, `.region()` or `.denyNonApprovedRegion()`, or if your
`pluvian.json` gives a root an `environment`. A project that has none of these gets the same findings, counts and exit
codes as on 2.8.2. On the 26 public repositories that we test each release on, no finding changes: the presets call
none of them.

**The version in `pluvian.json` decides which pluvian the CLI runs.** To get this, raise it to `2.9.0`.

### Changed — a resource whose environment or region is not known is reported

```ts
rule()
  .id('prod-db-encrypted')
  .resource(AwsResource.DbInstance)
  .environment(Environment.Production)
  .mustBeTrue(AwsAttribute.StorageEncrypted)
  .message('A production database must be encrypted at rest'),
```

```hcl
resource "aws_db_instance" "orders" {
  storage_encrypted = false # and no tags: is this production?
}
```

2.8.2 passed this project with `0 checks`. Now:

```text
── COULD NOT EVALUATE ──
? aws_db_instance.orders  (terraform/main.tf:1): environment is not known (prod-db-encrypted)
    no environment tag, and pluvian.json gives this root no environment. If it is production: must be true: storage_encrypted
```

- **Where the rule holds, it passes,** and the check is counted: it holds whatever the environment is.
- **Where the rule would be a violation, the finding is could-not-evaluate.** The reason is `environment is not known`,
  `region is not known` or `environment and region are not known`. The line below it says why, and what the rule would
  report if it applies.
- **A resource that is known to be in another environment or region is left out, as before.** So is one on another
  provider alias under `.providerAlias()`.
- **`.onCouldNotEvaluate()` works on it.** With `Effect.Block`, a resource that may be in production and would break
  the rule gives exit code 1. Without it, the finding is in the report and changes nothing.
- **An ignore comment waives it,** as it does any finding.
- **The same goes for `.region(...)`** where no provider block gives the resource a region, or the region is a reference
  with no value in the project. An `azurerm` provider block has no region, so this goes for every Azure resource.

### Changed — more ways to say the environment are read

- **Tags given as one value.** `tags = local.common_tags`, a variable with a value, and `merge(...)` of such maps are
  read for the `environment` tag. Up to 2.8.2 only a map written in the resource counted. Where a later part of a
  `merge` is not known and could give another value, the environment is not known. So it is where the call of a module
  gives the tags as an expression (`tags = merge(local.common, { Name = "db" })` in a `module` block) and does not write
  `environment` in it: a map that the call gives whole is read, but for a value in it that is an expression which
  pluvian does not work out. In a module that the module passes the tags on to, such a map is read in the same way, and
  a tag that the expression of the call writes is not known.
- **A `merge(...)` in the `default_tags` of a provider block is read too,** part by part, as the tags of a resource
  are. With `tags = merge(var.extra, { environment = "production" })` there, the resources of that block are production.
  Where a part that is not known comes after the tag, the environment is not known, unless the resource writes
  `environment` itself. So it is where pluvian does not know the default tags at all (`tags = var.default_tags`, where
  nothing sets the variable, or a `dynamic "default_tags"` block). Such a map follows the provider configuration that
  the call of a module gives it (`providers = { aws = aws.west }`). Up to 2.8.2 only a map, or a reference to one, was
  read in a provider block: a `merge(...)` there gave no tag.
- **The key in any letter case:** `Environment = "production"`. No other key is read, such as `env`. Where a resource
  has `environment` and the key in another letter case too, `environment` counts, also where one of the two is in the
  `default_tags` of the provider. So a key in another letter case counts only where pluvian reads every part of the
  tags: with `merge(var.tags, { Environment = "production" })` and no value for `var.tags`, the environment is not
  known, as that part can hold `environment` itself. With `environment` written there, it is production.
- **A reference as the value of the tag is followed in a `merge` too:** `merge(local.common, { environment = var.env })`.
- **The value by name, in any letter case:** `development`, `dev` and `sandbox`; `staging`, `stg` and `stage`;
  `production`, `prod` and `prd`. These are the names that `init` knows. Any other value, such as `qa`, is not known.
- **The same names in `pluvian.json`,** for the `environment` of a root. Any other text there is refused, and the
  check stops with exit code 2. Up to 2.8.2 it was taken, and no rule with `.environment()` applied to that root.

### Fixed — the region of a provider block

- **A region given by a reference is worked out,** from a local, the default of a variable or a `.tfvars` file that
  Terraform loads by itself: `region = var.region`. Up to 2.8.2 `.region(...)` did not know such a region and left the
  resource out. `.denyNonApprovedRegion()` compared the text of the reference with the list, and reported
  `resource is in region "${var.region}"`, also where the variable held an approved region.
- **A resource takes the region of a block of its own provider.** Up to 2.8.2 a root had one region for each alias,
  whatever the provider. So an Azure or a Google resource could be judged by the region of an `aws` block. Now its
  region is not known, unless a block of its own provider gives one.
- **The provider configurations that the call of a module gives it are followed.** With
  `providers = { aws.replica = aws.west }`, a resource of the module with `provider = aws.replica` has the region of the
  caller's `aws.west`. So it is for the default one (`aws.replica = aws`), and in a module that the module calls. Up to
  2.8.2 only `aws = aws.<alias>` was followed, one module deep, and that resource had the region of a block
  `aws.replica` of the root, or none.
- **`.denyNonApprovedRegion()` says which value is missing** where the region is a reference with no value:
  `var.region has no value in the project`.

[How to scope a rule](https://github.com/erkos-hq/pluvian/blob/main/docs/user/how-to/scope-to-environment.md) has the
details.

### Changed — an expression that the call of a module gives is not worked out with the names of the module

- **Not for the environment, and not for the region.** Take `env = "${var.prefix}production"` in a `module` block, where
  `var.prefix` has no value, and `tags = { environment = var.env }` in the module. If the module has a variable `prefix`
  of its own, 2.8.2 worked the text out with that one, and went by an environment that the project does not say. Now
  the environment is not known, and the finding says `the call of this module gives a value that pluvian does not know`.
  The same goes for the region of a provider block in a module (`region = var.region`), for tags that the module passes
  on to a module that it calls, and for a resource or a module that the module makes for each element of what it was
  given (`for_each = toset(var.envs)`).
- **A value that the call works out is read as before:** `env = local.env`, where the local has a value. So is a part
  that the project writes, beside one that it does not: with `for_each = var.dbs` in the call, an element whose
  environment is written is known, and one whose environment is such a text is not.
- **Other rules are not changed,** but for `.denyNonApprovedRegion()`, which goes by the same region. They read such an
  argument in the module, as on 2.8.2.

### Before you upgrade

- **A rule with `.environment()` or `.region()` can report where 2.8.2 reported nothing.** Two kinds of findings are
  new. A could-not-evaluate finding, for a resource whose environment or region is not known: it changes the exit code
  only if the rule has `.onCouldNotEvaluate()`. And a violation, for a resource that 2.8.2 could not place and this
  version can: it gives exit code 1 if the rule blocks. Run the check once with the new version before you raise the
  pin in CI.
- **The `enterprise` profile has one such rule,** on `prevent_destroy` for production. On the 26 public repositories it
  gives 98 could-not-evaluate findings where 2.8.2 gave none: none of them says which environment a resource is in.
  To make them go, give each root its environment in `pluvian.json`.
- **A tag `Environment`, and a value such as `Prod` or `stg`, count now.** A rule for production applies to a resource
  with `Environment = "Prod"`, which 2.8.2 left out. Where the `default_tags` of the provider have `environment` too,
  the resource has both tags, and `environment` counts, as on 2.8.2.
- **A violation can become could-not-evaluate where the tags of a resource are not known.** With `tags = var.tags` and
  nothing that gives `var.tags` a value, 2.8.2 went by the `default_tags` of the provider. A tag of the resource
  replaces the one of the provider, so tags that are not known can name another environment, and the environment is not
  known now. The same goes for a map with a key that is not known and can be `environment`:
  `{ environment = "production", (var.key) = "dev" }`, which 2.8.2 read as production. And for the `default_tags` of a
  provider block that are a `merge(...)`, or that pluvian does not know as a whole in another way (a variable without
  a value, a conditional, a function call, a `dynamic` block): they count now for the resources of that block. Where
  2.8.2 gave such a resource an environment all the same, it can be another one now, or not known.
  Give the variable a default, or give the root its environment in `pluvian.json`.
- **`pluvian.json` with an `environment` that is no name of an environment stops the check with exit code 2.** The
  message names the texts that are taken. A root mapped to `prod` gets the rules for production, which 2.8.2 did not
  apply to it.
- **`.denyNonApprovedRegion()` can give another verdict.** Where the region of the provider is a reference, the rule
  goes by its value. A violation that named `"${var.region}"` becomes a pass if the value is in the list. It stays a
  violation, with the value, if it is not. It is could-not-evaluate if the reference has no value in the project, or
  if the block is in a module and the call gives the region as a text that pluvian does not work out.
  An Azure or a Google resource that 2.8.2 judged by the region of an `aws` block is could-not-evaluate, unless a block
  of its own provider gives a region.
- **The environment of a resource in a module can be not known where 2.8.2 gave one.** Only where the call of the
  module gives the value of the tag as a text with an expression that pluvian does not work out
  (`env = "${var.prefix}production"`, with no value for `var.prefix`) and the module has a variable or a local of a name
  in that expression. 2.8.2 went by that name. A violation of a rule for that environment is could-not-evaluate now.
  None of the 26 public repositories has this.
- **The JSON report has no new field.** The new findings are entries of `couldNotEvaluate` with the reasons above.
- **The version in `pluvian.json` decides which pluvian the CLI runs.** So raise it to `2.9.0`.

## 2.8.2

A fix release: `.denyIngress()` and `.denyEgress()` take a source that is nearly every address, such as `0.0.0.0/1`, for
the internet. Up to 2.8.1 only the texts `0.0.0.0/0` and `::/0` counted, and such a source passed. Verdicts change only
where a source is every address or nearly every address and is not written as `0.0.0.0/0` or `::/0`, or where a network
ACL has `deny` entries before an `allow`. On the 26 public repositories that we test each release on, no finding
changes.

**The version in `pluvian.json` decides which pluvian the CLI runs.** To get the fix, raise it to `2.8.2`.

### Fixed — a source that is nearly every address was not taken for the internet

`.denyIngress()` and `.denyEgress()` looked for the texts `0.0.0.0/0` and `::/0`. A source that is as open, and written
in another way, passed:

```hcl
resource "aws_security_group" "open" {
  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/1", "128.0.0.0/1"] # every address, in two halves
  }
}
```

The two halves passed in AWS, Azure and GCP, and in every form a rule can have. So did one half alone, `8.0.0.0/5`,
`2000::/3` (every public IPv6 address) and `0.0.0.0/00`.

Now a source is the internet when it is **wide**: it holds more public addresses than a `/8` of IPv4, or than a `/16` of
IPv6. Such a range does not even fix the first number of an address, and hardly any organisation holds that many.

- **A `/8` of IPv4 or a `/16` of IPv6 passes, and so does anything narrower, as before.** So does a range that is not
  public: `10.0.0.0/8`, and also `10.0.0.0/7`, of which only `11.0.0.0/8` is public.
- **A range is read as a number.** `1.2.3.4/0` and `0.0.0.0/00` are every address. In Azure, `/0` and `0.0.0.0` are any
  source, as `*` and `Internet` are.
- **The finding says why,** when the source is not every address:
  `port 22 open to 0.0.0.0/1 (a public range wider than /8)`.
- **A network ACL is judged by what its `deny` entries leave.** The entries that come before an `allow` are taken off its
  source, and the port is open when what is left is wide. Up to 2.8.1 a `deny` closed a source only when it had the same
  text. So an ACL that denies both halves and then allows `0.0.0.0/0` was reported, though it lets nothing in.
- **Each source is judged by itself.** Many sources, none of them wide, pass, whatever they cover together.

[What counts as the internet](https://github.com/erkos-hq/pluvian/blob/main/docs/user/reference/dsl.md#what-counts-as-the-internet)
has the details.

### Before you upgrade

- **A rule with `.denyIngress()` or `.denyEgress()` can report a source that 2.8.1 passed,** and give exit code 1 if the
  rule blocks. That is a range that holds more public addresses than a `/8` of IPv4 or a `/16` of IPv6, a `/0` written
  in another way, and `/0` or `0.0.0.0` as an Azure source. On the 26 public repositories that we test each release on,
  no finding changes.
- **A range of one organisation is reported if it is wide.** A few holders have two `/8` of IPv4 side by side. An
  ignore comment with the reason waives it.
- **A network ACL that 2.8.1 reported can pass:** one whose `deny` entries close the source before the `allow`. If
  pluvian does not know whether such an entry counts, as when its number is a variable without a value, the rule could
  not be evaluated. That holds for a wide source that 2.8.1 passed too.
- **The version in `pluvian.json` decides which pluvian the CLI runs.** So raise it to `2.8.2`.

## 2.8.1

A fix release: a list of rules or routes given as one value, as in `ingress = var.rules`, is read now. Up to 2.8.0 it
was left out, and a rule on such a list passed whatever it held. A configuration that does not write a list this way
gives the same verdicts, counts and exit codes as on 2.8.0. On the 26 public repositories that we test each release on,
no finding changes: none of them writes a list this way.

**The version in `pluvian.json` decides which pluvian the CLI runs.** To get the fix, raise it to `2.8.1`.

### Fixed — a list of rules or routes given as one value was never read

Terraform takes some lists of blocks as one value: `ingress = var.rules` in place of `ingress { … }`. pluvian read only
the blocks, so such a list was left out, and the rule passed whatever it held, also with
`.onCouldNotEvaluate(Effect.Block)`:

```hcl
variable "admin_rules" {
  default = [{
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
    # ...
  }]
}

resource "aws_security_group" "open" {
  ingress = var.admin_rules
}
```

Up to 2.8.0 this passed. Now:

```text
✗ aws_security_group.open  (main.tf:11)
    SSH must not be open to the internet
    port 22 open to 0.0.0.0/0
```

- **What is read:** the `ingress` and `egress` of `aws_security_group` and `aws_default_security_group`, the `ingress`
  of `aws_network_acl` and `aws_default_network_acl`, the `security_rule` of `azurerm_network_security_group`, and the
  `route` of `aws_route_table` and `aws_default_route_table`, for `.denyIfReachable()`.
- **A value that pluvian knows is read as the blocks it holds:** the default of a variable, a `.tfvars` file, a local,
  what a module is given, `concat(...)`, and a list of such values (`[local.one]`).
- **A field that an element leaves out, or gives as `null`, could not be evaluated** if the rule reads it, as in a
  `dynamic` block: the type of the variable can give it a default that opens the port (`optional(string, "-1")`). An
  empty list, `[]`, is read as no addresses.
- **A value that pluvian does not know could not be evaluated.** The line below the finding names it:
  `var.rules has no value in the project`. So are a `for` expression, a conditional, `each.value.rules`, and in most
  cases `toset(...)`, `tolist(...)` or `flatten(...)` of such a list: pluvian does not work these out yet.
- **A list of route values reads the routes that pluvian knows** beside those it does not know, as in
  `[local.one, var.u]`. If one of them is not known, a rule of `.denyIfReachable()` could not be evaluated, unless a
  route that is known reaches the target. A function with a part that is not known, as in `concat(local.routes, var.u)`,
  is not known as a whole. No line below the finding names the value: the rules on what a resource can reach do not
  have that line yet.

### Before you upgrade

- **A configuration that is written this way can get violations and could-not-evaluate findings** that 2.8.0 did not
  report, and exit code 1: from a new violation of a rule that blocks, or from a finding that could not be evaluated if
  the rule has `.onCouldNotEvaluate(Effect.Block)`.
- **A list of values such as `[local.one]` was could-not-evaluate,** and is read now: a violation if it opens the port,
  and a pass if it does not.
- **One case goes the other way.** An `aws_network_acl_rule` that opens a port, on a network ACL whose own `ingress` is
  given as one value, was a violation. Now it could not be evaluated if that list is not known or holds a `deny`, as
  with `ingress` blocks: the `deny` may come first. AWS says not to use the two together.
- **The version in `pluvian.json` decides which pluvian the CLI runs.** So raise it to `2.8.1`.

## 2.8.0

A feature release about the checks that pluvian could not evaluate. A rule can now fail the check, or ask for approval,
when it could not be evaluated, with the new method `.onCouldNotEvaluate()`. And each of these checks says which value is
missing, where pluvian can tell. A spec that does not call the method gives the same verdicts, counts and exit codes as
on 2.7.2. On the 26 public repositories that we test each release on, no finding changes.

**The version in `pluvian.json` decides which pluvian the CLI runs.** To use the method or to see the new line, raise it
to `2.8.0`.

### Added — a rule can fail the check when it could not be evaluated

Until now, a check that could not be evaluated was in the report and changed nothing. So a security group whose
addresses come from a variable without a value passed the build, whatever the rule on SSH said. A rule can now say what
should happen, with `.onCouldNotEvaluate()`:

```ts
rule()
  .id('no-open-ssh')
  .resource(AwsResource.SecurityGroup)
  .denyIngress(Port.SSH)
  .onCouldNotEvaluate(Effect.Block)
  .message('SSH must not be open to the internet'),
```

```text
── COULD NOT EVALUATE, BLOCKING ──
✗ aws_security_group.web  (terraform/main.tf:7): ingress port or cidr is an unresolved reference (no-open-ssh)
    var.admin_cidr has no value in the project

✗ no violations, but 1 could not be evaluated (blocking: 1) — review the section above (5 passed)
```

- **`Effect.Block`** gives exit code 1. **`Effect.RequireApproval`** gives the approval signal and exit code 0.
  `Effect.Warn` is refused, as the finding is in the report anyway.
- **It is set per rule.** To give it to a preset, write `...coreSecurity.map((r) =>
r.onCouldNotEvaluate(Effect.RequireApproval))`. Look first at how many checks could not be evaluated.
- **An ignore comment waives it,** as it does a violation.
- **A module that pluvian cannot read does not count,** such as one from the registry. pluvian does not see what is in
  it, so a security group in there can be open and the check passes. The module is in the report, as before.
- **Nor does a resource that the rule's `.environment()`, `.region()` or `.providerAlias()` leaves out.** That includes
  one whose environment or region is not known. The docs said that these are could-not-evaluate, which was never so:
  the rule skips them. They now say that, and how to find these resources.
- **In JSON,** the entry has the new optional fields `effect` and `approvers`. In SARIF, its level is `error` or
  `warning` in place of `note`. In VS Code, it is an error or an information, also if `pluvian.showCouldNotEvaluate` is
  off.

[How to use it](https://github.com/erkos-hq/pluvian/blob/main/docs/user/how-to/understand-could-not-evaluate.md#make-a-gap-stop-the-check).

### Added — a check that could not be evaluated says which value is missing

Up to 2.7.2, a variable that nothing sets and a misspelled name gave the same line:

```text
? aws_security_group.db  (terraform/main.tf:16): ingress port or cidr is an unresolved reference (no-open-ssh)
? aws_security_group.web  (terraform/main.tf:7): ingress port or cidr is an unresolved reference (no-open-ssh)
```

Now a line below each says what is behind it:

```text
? aws_security_group.db  (terraform/main.tf:16): ingress port or cidr is an unresolved reference (no-open-ssh)
    var.admn_cidr is not declared in this folder
? aws_security_group.web  (terraform/main.tf:7): ingress port or cidr is an unresolved reference (no-open-ssh)
    var.admin_cidr has no value in the project
```

- **It shows names only,** and never the text of an expression: that can be a secret, and the logs of CI are often
  public.
- **It is there for ports, addresses, attributes, lists and tags,** and not yet for IAM policies and the IAM members
  and roles of Google Cloud. On the 26 public repositories that we test each release on, 805 of 2,305 findings have
  it. Of the others, 573 are modules that pluvian cannot read, where the reason already names the module, and most of
  the rest are IAM policies.
- **Nothing else changes.** The first line is as it was, and so are verdicts, counts and exit codes.
- **In JSON,** it is a new optional field, `detail`, in an entry of `couldNotEvaluate` and of `waived`. In SARIF, it is
  at the end of the message. In VS Code, it is the second line of the hint.

[What each of these lines means](https://github.com/erkos-hq/pluvian/blob/main/docs/user/how-to/understand-could-not-evaluate.md#how-to-read-a-could-not-evaluate-finding).

### Migration

- **Specs.** A spec that does not call `.onCouldNotEvaluate()` gives the same findings and the same exit code as
  before. No shipped preset calls it. To use it, raise the version in `pluvian.json` to `2.8.0`: an older version stops
  with exit code 2, as it does not know the method.
- **Tools that read the JSON report.** `schemaVersion` is still `1`. An entry of `couldNotEvaluate` or of `waived` can
  have the new optional fields `detail`, `effect` and `approvers`. A reader that refuses fields it does not know has to
  allow them.

## 2.7.2

A correctness release of one fix: pluvian refuses more of the mistakes that a spec can have. Up to 2.7.1, most of the
mistakes below did not stop the check, and a rule could then find nothing, or less than it says, with nothing in the
report to say so. Read **Before you upgrade** if you have rules of your own: a spec that ran can now stop with exit
code 2, and a rule can find violations once you correct it. A spec of the shipped presets alone gives the same results
as before. No DSL vocabulary is added. On the 26 public repositories that we test each release on, no finding changes,
but they run the presets only.

**The version in `pluvian.json` decides which pluvian the CLI runs.** While it pins an older version, that version loads
the spec, without these checks. So raise it to `2.7.2`.

### Fixed — a setting given twice: only the last one counted

A rule has one target and one of each setting, so a second call replaced the first one:

```ts
rule()
  .id('no-public-ssh')
  .resource(AwsResource.SecurityGroup)
  .resource(AwsResource.SecurityGroupRule) // only this one counted
  .denyIngress(Port.SSH)
  .message('No SSH from the internet')
```

This rule checked no `aws_security_group`. Now pluvian judges nothing, and ends with exit code 2:

```text
✗ spec has invalid rules:
  rule 1 (no-public-ssh): .resource() is given twice: only the last one would count. Give all of them in one call
```

| Given twice                                     | What the rule did up to 2.7.1                                                      |
| ----------------------------------------------- | ---------------------------------------------------------------------------------- |
| `.resource`, or `.resource` and `.allResources` | applied to the last one only                                                       |
| `.environment`, `.region`, `.providerAlias`     | applied to the last one only                                                       |
| `.onViolation`                                  | had the last effect: with `.onViolation(Effect.Warn)` last, the build did not fail |
| `.approvers`                                    | named the last approvers only                                                      |
| `.id`, `.message`, `.rationale`                 | had the last text                                                                  |

The same value twice is refused too. Conditions can be repeated, as before. And you can still give a rule of a shipped
preset its `.id()`, `.message()`, `.rationale()` or `.onViolation()` once more, as in
`...cisAws.map((r) => r.onViolation(Effect.Warn))`.

### Fixed — a spec with no rules passed everything

`export const spec = []` ended with `✓ passed (0 checks)` and exit code 0. Now it is exit code 2:

```text
✗ could not load spec /work/infra/.pluvian/spec.ts: its `spec` array has no rules, so nothing would be checked
```

### Fixed — a port that does not exist

A port is a whole number from 0 to 65535. `.denyIngress(70000)` and `.denyIngress(-1)` found only rules for all
traffic, such as `protocol = "-1"` in AWS, and in Azure not even those. `.denyIngress(22.5)` found rules for all
traffic and ranges of ports around it, but no rule for port 22 alone. `.denyEgress` takes the same ports. All of these
are refused now.

### Fixed — a misspelled enum member inside a longer text

If you misspell a member of an enum inside a longer text, the word `undefined` takes its place. Since 2.5.8, pluvian
refuses a name with that word in it, but it did not see the word next to a letter or a digit, or in a value that a
condition compares:

- ``.denyWhenTrue(`x${AwsAttribute.Nope}`)`` looked for an attribute named `xundefined`, and passed everything.
- ``.denyValue(attribute, `${Team.Nope}@example.com`)`` compared with `undefined@example.com`, and passed everything.

Now both are refused. An id may have the word in it (`no-undefined-tags`), and a value may be the word alone.

### Changed — an entry that is not a rule is named

A list without its `...` (`cisAws` where `...cisAws` is meant), an imported name that does not exist (`cisAwz`, not
`...cisAwz`) or a comma too many ended in `✗ unexpected error: TypeError: b.validate is not a function`, or a similar
text. The exit code was 2, and still is. Now the message says which entry it is, together with the problems of the
other rules:

```text
✗ spec has invalid rules:
  rule 2: is a list, not a rule. Is "..." missing?
```

[What the builder refuses](https://github.com/erkos-hq/pluvian/blob/main/docs/user/reference/dsl.md#what-the-builder-refuses)
has more on each of these checks.

**Before you upgrade:**

- **Run `npx @erkos/pluvian@2.7.2 update`** in the project's folder, on a branch, and then
  `npx @erkos/pluvian@2 check`. If a rule has any of these mistakes, the build stops with exit code 2 and no rule is
  run. The output lists the problems of all rules together, and an ignore comment does not help.
- **New violations.** A rule that had only its last target, region or effect does all of its work once you correct it. If
  it blocks, the build can then fail with exit code 1.
- **A setting that you change later.** A rule of your own that has an effect cannot get another one. So a spec is
  refused if it changes the effect of a rule from a file that your projects share, or if it puts
  `.map((r) => r.onViolation(Effect.Warn))` on a list with such a rule in it. Leave the effect out of the rule (a rule
  without one blocks), or share a function that takes it:
  `export const house = (effect: Effect) => [rule()….onViolation(effect)]`. The same goes for the other settings. In a
  rule of a shipped preset, the effect, id, message and rationale can each be changed once, not twice: if your shared
  file has changed the effect, the spec cannot change it again.
- **`.denyIngress(-1)` and `.denyEgress(-1)` for "all traffic" are refused.** `.denyIngress(-1)` did find the AWS and
  GCP rules for all traffic, but not the Azure ones (`*`). Write a port instead. `.denyIngress(Port.SSH)` finds all of
  those, but also a rule for that port alone, or for a range with that port in it. So you can get new violations.
  `.denyEgress(Port.SSH)` does the same for what `.denyEgress` reads, which is only the `egress` block of an AWS
  security group and `aws_vpc_security_group_egress_rule`, as before.
- **A project with an empty spec on purpose** stops now. Take the check out of its CI until it has a rule.
- **`undefined` inside a longer text** is refused, even if it is what you mean: in a name (a tag `isundefined`), and
  in a value to compare (`.denyValue(attribute, 'undefined@example.com')`). A value that is only the word `undefined`
  is still taken.
- **The VS Code extension checks with its own version,** whatever `pluvian.json` pins. So after its update, the editor can
  refuse a spec that your CI still takes. If the spec imports rules from a `.cjs`, `.mjs` or similar file that Node keeps in
  memory, reload the window after you correct one of them: until then the editor can still show the old mistake, or miss
  a second setting that you add.
- **A spec that loads is still no proof that each rule finds what you mean.** Try a new rule on Terraform that breaks it.
  A typo in plain text (`.resource('aws_secuirty_groop')`) or in a compared value (`.denyValue(attribute, 'mysqll')`), for
  example, still passes with nothing in the report. Use the enums.

## 2.7.1

A fix for large reports. On macOS and Linux, a report of more than about 64 KB was often cut when another program read
it, in all three formats. Now it arrives whole. On the 26 public repositories that we test each release on, no finding
changes. No DSL vocabulary is added, and you need not read your spec again. If a program of yours starts pluvian, or if
a disk can be full in your CI, read **Before you upgrade**.

**The version in `pluvian.json` decides which pluvian the CLI runs.** While it pins an older version, that version
prints the report, and a large one can still be cut. So raise it to `2.7.1`.

### Fixed — a large report was cut when another program read it

`pluvian check --format json | jq` got the first 65,536 bytes or little more, so `jq` stopped at broken JSON. SARIF and
the terminal report were cut in the same way, and nothing said so. The exit code was right, and a report that was
written to a file (`> pluvian.sarif`) was whole, unless the disk was full.

pluvian ended before the other program had taken all of the report. Now it waits for that, however slow the other
program is. If that program stops reading early, as `head` does, pluvian still ends with the exit code of the check.

### Fixed — a report that could not be written was not an error

If the disk was full, the file had a part of the report, and nothing said so. A check without `block` violations ended
with 0. Now pluvian ends with exit code 2, and says why:

```text
✗ cannot write all of the output: ENOSPC: no space left on device, write
```

### Fixed — the approval signal could be inside a line of the report

With `PLUVIAN_ENV_FILE=/dev/stdout`, the line `PLUVIAN_REQUIRES_APPROVAL=…` goes into the same pipe as the report. With a
large report, it could land in the middle of a line, so a job that looks for it at the start of one did not find it. Now
it comes after the report, on a line of its own.

### Docs

[Read the report in another program](https://github.com/erkos-hq/pluvian/blob/main/docs/user/how-to/read-the-output.md#read-the-report-in-another-program)
is a new section: how to use a pipe in CI so that a violation still fails the job, and what a program that starts
pluvian has to do.

**Before you upgrade:**

- **Run `npx @erkos/pluvian@2.7.1 update`** in the project's folder, and then `npx @erkos/pluvian@2 check`.
- **A program that starts pluvian has to read its output while it runs,** stdout and stderr both. If it first waits for
  pluvian to end, and reads only then, it now waits for good if the report is larger than about 64 KB. Up to 2.7.0, it
  got a cut report. In Python, for example, use `communicate()`, and not `wait()` before `read()`.
- **A job whose disk is full can fail now,** with exit code 2. Up to 2.7.0, it ended with 0 if there were no `block`
  violations.
- **A program that reads the report can find more in it,** as the end is no longer missing.

## 2.7.0

A new command, `pluvian update`, raises the version in `pluvian.json`. `init` now says what it did not do, and how you
can do it. If your project pins another version than the one in your VS Code extension, the editor now shows that all
the time, and not only once. On the 26 public repositories that we test each release on, no finding changes. No DSL
vocabulary is added, and you need not read your spec again. A script that runs `init` can stop with exit code 2 now:
read **Before you upgrade**.

### Added — `pluvian update` raises the version in `pluvian.json`

While `pluvian.json` pins an older version, that version checks your project, without the fixes of the newer ones. Up
to 2.6.2, you had to edit the file yourself. Now you run `update` of the version that you want, in the project's
folder:

```text
$ npx @erkos/pluvian@2.7.0 update
  updated  "pluvian.json": 2.5.8 → 2.7.0

Read the notes of each version after 2.5.8, up to 2.7.0, and first "Before you upgrade":
  https://github.com/erkos-hq/pluvian/blob/main/packages/cli/CHANGELOG.md
Then run: npx @erkos/pluvian@2 check
```

- Write the whole version, and not `@2`: npm can start an older 2.x that is in its cache or installed in your project.
- Only the version changes. The rest of the file stays as you wrote it. If there is no version, `update` adds it; if
  there is other text, such as `^2.5.0`, `update` replaces it.
- It never lowers a version. If the one in the file is newer, it stops with exit code 2.
- It looks for no newer version, runs no check, and commits nothing.
- It does not write through a link in your project, or to a file that is not all UTF-8. It stops, and you edit the
  version yourself.
- If `package.json` names an older pluvian, it prints the command for that too.

When `check` runs an older version for you, or refuses to, it now names this command.

### Changed — `init` says what it did not do

`init` never changes a file that is there. Up to 2.6.2, it said "skipped" and ended with exit code 0, also if you had
asked for something that it then did not do. Now:

- **`init --presets soc2` in a project with a spec** prints the lines to add, and ends with exit code 2 if the spec
  does not name the pack. Add it at the end of the list: a rule without an `.id()` gets its name from its place in
  the list, and your ignore comments may use that name. `--profile` does the same for the packs of the profile, and
  prints a link to the rules that the profile has of its own.
- **`init --terraform <path>` with a `pluvian.json` that is there** stops, as the path would have no effect.
- **If `pluvian.json` names another spec than `.pluvian/spec.ts`,** `init` no longer makes a `.pluvian/spec.ts` that
  no check reads. If the spec that it names is not there, `init` says so.
- **If `pluvian.json` cannot be read,** `init` stops and makes nothing.
- It makes no empty `terraform/` folder if a `pluvian.json` is there.

### Changed — `init` stops at arguments that it does not know

`init --preset soc2`, without the `s`, made a project in a new folder named `soc2`. So did `init --presets a, b`, with
a space, in a folder named `b`. Now `init` and `update` stop with exit code 2, and make nothing, at an option that they
do not know, an option without a value or given twice, a second folder, or an empty one. `init --help` prints how to
call it; it made a project before. `check` still ignores an option that it does not know.

### Changed — the VS Code extension shows a different version for as long as it differs

The extension checks with its own engine, also if `pluvian.json` pins another version. Up to 2.6.2, it said so in one
notification after each start of the editor, and then no more. Now you see it when you point at pluvian in the status
bar, or at a finding, with the command that raises an older version. The notification comes once for each project and
pair of versions.

### Fixed — `check` could wait forever for a `pluvian.json` that is no file

If `pluvian.json` was a pipe, or a link to a device such as `/dev/zero`, `check` did not end. Now it stops with exit
code 2.

### Engine API

The package index also exports `pinStatus` and the type `PinStatus`: whether a pinned version is the same, older,
newer, or not an exact version.

### Docs

[Raise the version](https://github.com/erkos-hq/pluvian/blob/main/docs/user/how-to/raise-the-version.md) is a new page.
[Use the presets](https://github.com/erkos-hq/pluvian/blob/main/docs/user/how-to/use-the-cis-presets.md#add-a-pack-later)
has a new section on how to add a pack later.

**Before you upgrade:**

- **Run `npx @erkos/pluvian@2.7.0 update`** in the project's folder, and then `npx @erkos/pluvian@2 check`. Update the
  VS Code extension too.
- **A script or a CI job that runs `init`** can stop with exit code 2, where it ended with 0 before:
  - with an option that `init` does not have, such as `--format`;
  - with `--presets` or `--profile`, if the project has a spec that does not name each of the packs;
  - with `--terraform`, if the project has a `pluvian.json`;
  - if `pluvian.json` cannot be read, or if there are two of them.

  If the script only has to make sure that the files are there, run `init` without options.

- **A script that reads what `init` prints:** the names have quotes now, as in `created  "pluvian.json"`.
- **No check passes or fails because of this release,** but for a `pluvian.json` that is a pipe or a device.

## 2.6.2

A security release with two fixes, both of low severity: a file that is added beside your rules, or a second
`pluvian.json`, could switch rules off. Now the check stops with exit code 2 and names both files. On the 26 public
repositories that we test each release on, no finding changes. No DSL vocabulary is added, and you need not read your
spec again. Some builds that passed can stop now: read **Before you upgrade** if your spec imports other files, or if
you have a `.pluvian/pluvian.json`.

**The version in `pluvian.json` decides which pluvian the CLI runs.** While it pins an older version, that version
loads your spec, without the fix for imports. So set it to `2.6.2`.

### Fixed — a file beside your rules could take their place

If your spec imports `./rules`, that can be `rules.ts`, `rules.js`, or `index.ts` in a folder `rules/`, for example.
Up to 2.6.1, pluvian ran the first one that it found, and did not say that there was another. So a merge request that
added `rules.js` beside `rules.ts`, and changed no file of yours, could replace your rules with others, or with none.
In our test with 22 ways to import a file, an added file could do that in 19. A compiled `rules.js` that was left
beside a newer `rules.ts` had the same effect: the check went by the old rules.

Now pluvian looks up the relative imports before it runs any of the spec. If the file that would run is not the only
one that the import plainly names, the check stops:

```text
✗ could not load spec /path/to/your-project/.pluvian/spec.ts: it is not clear which file an import means.
    "./rules" in spec.ts can be rules.js or rules.ts: delete or rename what is not meant.
```

This matters if a file can be added to the folder of your rules without a review by the people who own them: for
example, if `CODEOWNERS` has `.pluvian/spec.ts`, and not the whole folder `.pluvian/`.

pluvian does not look at npm packages that the spec imports, or at names that start with `#`, and it cannot see a path
that the spec puts together when it runs.

### Fixed — a second `pluvian.json` could take the place of yours

`pluvian.json` can be at the top of the project or in `.pluvian/`. Up to 2.6.1, the one at the top counted if both were
there, and pluvian did not say so. So if yours is in `.pluvian/`, a merge request that added one at the top could name
another spec, other Terraform folders or an older version. `init` did this too: in a project with a
`.pluvian/pluvian.json`, it made a second one at the top.

Now the check stops if both are there, and `init` leaves yours alone and adds no other.

### Docs

[Protect the rules](https://github.com/erkos-hq/pluvian/blob/main/docs/user/how-to/protect-the-rules.md) is a new page:
which files decide what the check does, and how to have changes to them reviewed, with `CODEOWNERS` examples for GitHub
and GitLab.

**Before you upgrade:**

- **Set `"version"` in `pluvian.json` to `2.6.2`**, and run `npx @erkos/pluvian@2.6.2 check`. If `package.json` has
  pluvian too, run `npm i -D @erkos/pluvian@2.6.2`. Update the VS Code extension too: it checks with its own engine.
- **The check stops with exit code 2, where it ran before, if your project has one of these.** If you do not know a
  file that the message names, find out who added it before you delete anything.
  - A compiled `.js` file beside its `.ts` file, if the import can mean both. Delete it, and compile into another
    folder.
  - A file and a folder with the same name, such as `rules.ts` and `rules/index.ts`. Rename one of them.
  - Both `pluvian.json` and `.pluvian/pluvian.json`. Up to 2.6.1, the one at the top counted, so keep that one if your
    check did what you want. Paths in a `pluvian.json` start in its own folder.
  - JSON that is imported without its extension. Write `./approvers.json`, and not `./approvers`.
  - A folder that is found by the `main` in its `package.json`. Write the path of the file that `main` names.
  - A path in quotes that is no import, but leads to two files, or to one of the two cases above. Write it in parts:
    `path.join(__dirname, "..", "app")`.
  - More than 1,000 relative paths in the spec and in what it imports, as in a bundle. Import the files that the bundle
    was made from.

## 2.6.1

A security release with three fixes, each of low severity: for what pluvian prints in a CI log, for the approval file
that it writes in CI, and for how it loads your spec. On the 26 public repositories that we test each release on, no
finding changes. No DSL vocabulary is added, and you need not read your spec again. One kind of build that passed can
stop now, with exit code 2: see the second point of **Before you upgrade**.

**The version in `pluvian.json` decides which pluvian the CLI runs.** While it pins an older version, that version
does the whole check, without these fixes. So set it to `2.6.1`. Protect that file as you do your spec: whoever can
change it can pin an older version, or name another spec.

### Fixed — text from your files could be a command for the CI runner

CI runners take some of what a job prints as commands: GitHub Actions `##[name]`, and `::name::` at the start of a
line, Azure Pipelines `##vso[…]`, TeamCity `##teamcity[…]`. Up to 2.6.0, pluvian printed such text from your files as
it is, in the terminal report, JSON and SARIF: for example the name of a resource or of a file, the source of a module
that it does not follow, the reason in an ignore comment (only 2.6.0 prints it), or the version in `pluvian.json`. So
a merge request could give the runner a command, for example to set a variable for the next steps in Azure Pipelines,
or to mask a word in the log of GitHub Actions. (We checked this with the code of those two runners, not with a real
job.)

Now the first character of such text is an escape, as in `\x23#vso[…]`, and in JSON and SARIF `\u0023#vso[…]`. Whoever
parses the JSON gets the text as it is in your file, so a step that prints values from it has to escape them itself.

This matters if a merge request can change your Terraform but not your spec. `.pluvian/spec.ts` is code that the check
runs, so whoever can change it can print such a command in any version.

### Fixed — a link in the place of the approval file was followed

In CI, pluvian writes `PLUVIAN_REQUIRES_APPROVAL=true` or `=false` to `pluvian.env`, or to the file in
`PLUVIAN_ENV_FILE`. Up to 2.6.0, if a merge request added a link with that name, the check wrote that line over the
file that the link led to, or made one there. Now pluvian puts a file in the place of the link, leaves alone what the
link led to, and says so. The report and the exit code are the same as without a link.

- A link in another place, such as `/dev/stdout`, works as before. `docs/user/how-to/read-the-output.md` says what
  counts as your repository.
- A link to a folder on the way to the file is still followed. Choose a path whose folders a merge request cannot
  change.
- If the file cannot be written, the message says so in plain words, and no longer as an "unexpected error". The exit
  code is 2, as before.
- A job with `rm -f pluvian.env` before the check, as in our GitLab template since 2.5.1, was not affected.
- `init` made a file where a link named `pluvian.json` or `.pluvian/spec.ts` led, if nothing was there. Now it skips
  the link, as it does with a file that is there.

### Fixed — pluvian ran a copy of your spec from the temp folder

Up to 2.6.0, pluvian kept the compiled spec in a folder named `jiti` in the system's temp folder, and ran that copy in
the next check if the spec had not changed. Whoever could write there could put other rules, or other code, in place
of yours. That needs a temp folder that others can write to: `/tmp` on a Linux machine with several users, a CI runner
that keeps its temp folder from one job to the next, or a CI job that has its temp folder inside the repository. Now
each run compiles the spec from its file. The VS Code extension has this fix too.

A run of the CLI takes longer now, if the temp folder had a copy: about 0.1 seconds, and 0.24 seconds with a spec of
1,000 rules. In the editor, a check after a save takes as long as before.

**Before you upgrade:**

- **Set `"version"` in `pluvian.json` to `2.6.1`**, and run `npx @erkos/pluvian@2.6.1 check`. If `package.json` has
  pluvian too, run `npm i -D @erkos/pluvian@2.6.1`. Update the VS Code extension too: it checks with its own engine.
- **If `pluvian.env` is a link in your repository on purpose**, you find a file in its place after a run in CI. A
  later job that reads the file that the link led to finds an old value there, or no file, so an approval step can be
  left out. Put the path that you want in `PLUVIAN_ENV_FILE`, and let both jobs use it. If the folder of the link
  cannot be written to, the check ends with exit code 2, where it wrote through the link before.
- **A script that looks for `##[`, `##vso[` or another `##name[` in the output**, or for `::` at the start of a line,
  finds `\x23#[` or `\x3a:` there now, and `\u0023#[` in the text of JSON and SARIF. A rule message that you wrote as
  a command for the runner is only text now.

## 2.6.0

The report now shows what your ignore comments waived. Up to 2.5.9, a finding that a `# pluvian:ignore` comment
waived was in no report: a project with every finding waived printed `✓ passed`, and whoever read that could not
know that there were exceptions. Now each one is listed, with its place and the reason in the comment. No exit
code changes, so no build passes or fails because of this release. No DSL vocabulary is added, and you need not
read your spec again. The `--format json` `schemaVersion` is still 1, with one new field. In the engine API,
`CheckReport` has a new required field. Read **Before you upgrade** if you use the engine API, if a script reads
the last line of the output, or if your ignore comments say something that should not be in a CI log.

### Added — waived findings are in the report

```text
── WAIVED ──
○ aws_security_group.bastion  (terraform/main.tf:2): SSH must not be open to the internet (no-public-ssh, blocking)
    port 22 open to 0.0.0.0/0
    ↳ bastion host, key-only and logged

✓ passed (12 checks), 1 waived
```

| Where      | What you see                                                                                               |
| ---------- | ---------------------------------------------------------------------------------------------------------- |
| Terminal   | the section above, and the number beside the verdict; if nothing is waived, the output is as before        |
| JSON       | `waived`: each finding, its `kind`, and `waiver` with the `reason` and the `ruleId` that the comment names |
| SARIF      | the same list in `runs[0].properties.waived`                                                               |
| VS Code    | the number in the tooltip of the status bar, and the list in the `pluvian` output channel; no squiggle     |
| Engine API | `CheckReport.waived`, with the types `Waived` and `Waiver`                                                 |

- A could-not-evaluate finding that a comment waived is listed too.
- A waived finding of a `RequireApproval` rule does not ask for approval, as before. It is listed as
  `approval required`.
- A comment in the file of a module is listed once for each call of the module.
- A comment that waives nothing is not listed.
- In SARIF they are not results. By its documentation, GitHub code scanning has an alert for each result and does
  not use SARIF's `suppressions`, so each waived finding would be an open alert there. (Not tried with an upload.)

This also closes a gap. In a `.tf.json` file, pluvian reads an ignore comment after the JSON is decoded. So one with
a letter written as a JSON escape, `"//": "\u0070luvian:ignore no-public-ssh"`, waived its finding, and a search of
the code for `pluvian:ignore` did not find it. As no report had it either, only a reader of that file could see it.
Such a comment still works, and the report lists what it waives.

### Changed — hidden characters in JSON and SARIF

Control and format characters, for example one that changes the order of the text on the screen, are now written
as JSON escapes such as `\u202e`. Up to 2.5.9 most of them were in the file as they are, where you could not see
them. Whoever parses the file gets the same values.

**Before you upgrade:**

- **Look at what is waived today.** Set `"version"` in `pluvian.json` to `2.6.0` on a branch and run
  `npx @erkos/pluvian@2.6.0 check`. Without the new version in `pluvian.json`, the version that is pinned there
  does the check, and it lists nothing.
- **Reasons are in more places now:** the output of CI, and the JSON and SARIF files that you store or upload. If a
  comment has something that their readers should not see, change it first.
- **A script that reads the last line** finds `, 1 waived` (or another number) at the end of the line with the
  verdict, if something is waived. The exit code or `--format json` is the better thing to go by.
- **Code that builds a `CheckReport` itself**, such as a test of a tool that uses the engine API, does not compile
  until it has `waived`. An empty list will do. Code that only reads one needs no change.

## 2.5.9

A correctness release of one fix: which folder pluvian reads for a local module. Up to 2.5.8 there were
projects where Terraform and OpenTofu planned another one, so a module that breaks your rules could be
planned while the report said `✓ passed`. In the cases below pluvian now reads the folder that is planned,
or tells you that it did not read it. Read **Before you upgrade** if your repository has links
(symlinks) to modules or roots, or to a folder above one, a `.terraform` folder in Git, a module `source`
with `\`, a variable or `.terraform` in it, or a `terraform.tfvars` with a capital letter in its name: a
build that passed can now fail, and one that failed can pass. No DSL vocabulary is added. The report types
and the `--format json` `schemaVersion` (1) are unchanged; in the engine API, `EngineError` has a new kind,
`DataFolderInvalid`. On the 26 public repositories pluvian is measured on, nothing changed.

### Fixed — the module that was checked was not always the one that is planned

`terraform init` keeps a list of the modules of a root in `.terraform/modules/modules.json`, with the folder
of each. As long as the `source` of a local module in that list is the one in your code, Terraform and
OpenTofu plan the folder in the list, and a plain `init` does not correct it while that folder exists. pluvian
did not read the list. So with a `.terraform` folder in Git, a pull request could send the plan to another
folder than the one that was checked. Now pluvian judges nothing then, and ends with exit code 2:

```text
✗ /work/infra/.terraform/modules/modules.json: module "web" has the source "./modules/web", but its folder is "modules/web-2" in this list.
    Terraform and OpenTofu go by what is in the .terraform folder. Delete that folder, do not commit it, and run "terraform init" or "tofu init" again. If you use workspaces, select yours again after that.
```

The other cases need no `.terraform`:

| In the project                                                                      | 2.5.8 read                               | Terraform and OpenTofu plan                                                                                      | Now                        |
| ----------------------------------------------------------------------------------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | -------------------------- |
| a module that is called by a link, and itself calls `../net`                        | `net` beside the link                    | `net` beside the module itself                                                                                   | the folder that is planned |
| a root in `pluvian.json` that is a link, and calls `../web`                         | `web` beside the link                    | `web` beside the root itself                                                                                     | the folder that is planned |
| a source with `\` after the `./`, as in `./modules\web`, on macOS and Linux         | a folder whose name has the `\` in it    | `modules/web`                                                                                                    | the folder that is planned |
| a source with a variable in it, as in `./${var.name}`                               | a folder with that very text as its name | OpenTofu: the one that the value names. Terraform: the same if the variable has `const = true`, or else an error | could not evaluate         |
| `Terraform.tfvars`, on a disk that ignores letter case (usual on macOS and Windows) | nothing from it                          | with the values in it                                                                                            | the values in it           |

In the first four rows, 2.5.8 said "could not evaluate" if there was no such folder. If there was one, the
verdict was on that one: a pass, or a violation in code that is not planned.

The first two rows also go for a link to a folder above the module or the root, if the source goes up past that
link. And the link can lead out of the folder of `pluvian.json`. The module or the root behind it is still
checked, but `../net` or `../web` is could-not-evaluate now, which does not fail the build. (If that folder has
a link in the project too, where 2.5.8 looked for it, it is checked as before.) To have it checked, put
`pluvian.json` in a folder that has both your project and the linked folders in it.

A source that starts with `.\` or `..\` was could-not-evaluate on every system. It is followed now.

### Changed — the check stops where `.terraform` makes the result unsure

It ends with exit code 2 and says what to do, also if:

- the list has the same source and a folder that does not exist, has something twice, or cannot be read;
- a link in `.terraform` would make `init` write to the files that pluvian reads, or delete them;
- a `.tf` or `.tfvars` file that pluvian reads is itself a link into a `.terraform` folder;
- pluvian cannot find this out, for example because `.terraform/providers` has more than 20,000 files.

A `.terraform` folder as `init` writes it changes nothing, and an entry with another source does not count: it
is from before you changed the call, and `init` writes it anew. `docs/specs/08-module-following.md` has the
whole list, under "Which folder is planned".

### Changed — other things that are reported

- **A source that leads into a `.terraform` folder**, such as `./.terraform/modules/vpc/modules/subnets`, is
  could-not-evaluate. Before `init`, that folder is not there, and `init` can replace it.
- **A `.tf` file whose name is not valid text** (a byte that is not UTF-8, possible on Linux) is an error that
  says so, with exit code 2. It was one before, "no such file", unless another file had the replacement
  character `�` in that place: then that one was read twice, and this one not at all.
- **The VS Code extension** shows the new error on the file or folder that it is about, and checks again when
  the `.terraform` folder or the list of modules in it changes. It says "Terraform syntax error" only for an
  error that has a place in the file.

**Before you upgrade:**

- **Try it before your CI does.** Set `"version"` in `pluvian.json` to `2.5.9` on a branch and run
  `npx @erkos/pluvian@2.5.9 check` twice: on a fresh clone, and on a machine where `init` has run.
- **The build can stop with exit code 2** where it passed or had violations: with a `.terraform` folder in
  Git, or on a machine where a link to a module leads to another folder than when `init` ran. No rule is run
  for any root then, and an ignore comment does not help. Delete the `.terraform` folder, in Git too, add
  `.terraform/` to `.gitignore`, and run `init` again. The build can also stop for a `.tf` or `.tfvars` file
  that is a link into `.terraform` (put the file itself in its place), and for a syntax error in a file that
  pluvian did not read before.
- **Before you delete `.terraform`**, note which workspace is selected (`terraform workspace show`), as that
  choice is kept there. Run `init` with the options that you gave it before, such as `-backend-config`, and
  select the workspace again.
- **New violations (exit code 1)** in modules that are called with `../` from a module or a root that is a
  link, or that is below one, in modules with `\` in the source, and from the values in `Terraform.tfvars`.
- **A build that failed can pass:** a violation in a module with a source into `.terraform` was reported if
  `init` had run. It is could-not-evaluate now, which does not fail the build. To have such a module checked,
  copy it into your project and call it there. A violation that was in a folder that is not planned is gone
  too, as is one that the values in `Terraform.tfvars` put right. And where a link leads out of the folder of
  `pluvian.json`, one in `../net` or `../web` can be could-not-evaluate now (see below the table).
- **What pluvian still does not read:** a folder that `TF_DATA_DIR` names in the place of `.terraform`, and
  OpenTofu's own `.tofu` files (OPEN in the ROADMAP).
- **Until you upgrade**, see to it that `.terraform` is not in Git, also for each pull request. This command
  looks in the whole repository, but not in its submodules, and should print nothing:

  ```bash
  git ls-files ':/' | grep -iE '(^|/|")\.terraform(/|"|$)'
  ```

  It does not find the cases in the table above. For those, look for links to a module or a root, or to a
  folder above one, for `\` or `${` in a module `source`, and for a `terraform.tfvars` with a capital letter in
  its name.

## 2.5.8

A correctness release of one fix: a spec with a misspelled enum member in a rule, or with one of the other
wrong arguments below, is refused. Up to 2.5.7 it ran, and such a rule could pass everything with nothing
in the report to say so. A spec of the shipped presets alone gives the same results as before. Read
**Before you upgrade** if you have rules of your own: a spec that ran can now stop with exit code 2, and
a rule that found nothing can find violations once you correct it. No DSL vocabulary is added. The report
types and the `--format json` `schemaVersion` (1) are unchanged; in the engine API, a
`RuleValidationError` can have the id of the rule (`ruleId`). On the 26 public repositories pluvian is
measured on, nothing changed, but they run the presets only.

### Fixed — a rule with a misspelled enum member ran, and could pass everything

`npx` runs a spec without checking its types. So a member that its enum does not have was `undefined`,
where an editor shows an error:

```ts
rule()
  .id('no-secrets')
  .resource(AwsResource.DbInstance)
  .denyLiteral(AwsAttribute.Pasword) // it is `Password`
  .message('No password in the code')
```

This rule passed every database. Now pluvian judges nothing, and ends with exit code 2:

```text
✗ spec has invalid rules:
  rule 1 (no-secrets): .denyLiteral(): argument 1 is undefined. Is an enum member misspelled, or no longer there?
```

A member that a release removed is `undefined` too, such as `AzureResource.MysqlServer`, gone since 1.5.2.
This is what `undefined` did up to 2.5.7:

| Where it was given                                                                                                                                                                                                                                                                                         | What the rule did                                                                                                                                         |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.denyIngress`, `.denyEgress`, `.denyWhenTrue`, `.denyAcl`, `.denyValue`, `.denyLiteral`, `.listContains`, `.denyIfAssociated`, `.denyBlockPresence`, `.denyIgnoreChanges`, `.denyProvisioner`, `.denyFloatingProviderVersion`, `.denyIfReachable` (its type), `.denyIfSharedWith`, `.denyIfReachableAttr` | **passed everything** (two exceptions below)                                                                                                              |
| `.resource`, `.region`                                                                                                                                                                                                                                                                                     | **applied to no resource**                                                                                                                                |
| `.onViolation`                                                                                                                                                                                                                                                                                             | **counted its violations without showing them, and did not fail the build** (`--format json` and `sarif` had them)                                        |
| `.environment`, `.providerAlias`                                                                                                                                                                                                                                                                           | applied everywhere                                                                                                                                        |
| `.mustBeTrue`, `.mustBeFalse`, `.mustBeSet`, `.mustEqual`, `.mustBeOneOf`, `.mustBeAtLeast`, `.mustBeAtMost`, `.mustHaveTags`, `.mustHaveAssociated`, `.mustHaveBlock`, `.listMustInclude`, `.denyNonApprovedRegion`, `.requireResource`                                                                   | flagged what is right as well                                                                                                                             |
| `.denyInsensitiveSecretOutput`                                                                                                                                                                                                                                                                             | ended in an "unexpected error" if an output that is not `sensitive` has a value that pluvian does not know, such as a reference to a resource or a module |
| `.approvers`                                                                                                                                                                                                                                                                                               | ended in an "unexpected error" if the rule has a violation (not with `--format json` or `sarif`)                                                          |
| `.id`, `.rationale`                                                                                                                                                                                                                                                                                        | went on without it                                                                                                                                        |
| `.message`, `.couldNotEvaluateWhenLeftOut`                                                                                                                                                                                                                                                                 | was refused already                                                                                                                                       |

The two exceptions: `.denyIngress` and `.denyEgress` still flagged a rule for all traffic (`protocol = "-1"`)
that is open to the internet. And where a value was not known, some of these rules said "could not
evaluate", as a correct rule does.

A list with a right value too was no better: `.denyIngress(Port.Ssh, Port.RDP)` found an open RDP port, not
an open SSH port, and did not say so.

### Changed — other calls that are refused

An editor shows most of these as errors too:

- **`null`, or a value of another type.** `.denyValue(attribute, 5)` found no violation, and
  `.mustEqual(attribute, 5)` flagged a resource that has 5: write `'5'`. A list as one argument, as in
  `.resource([A])` or `.denyLiteral([A, B])`, matched nothing: write `.resource(A)` and
  `.denyLiteral(A, B)`.
- **More arguments than the method has.** `.denyBlockPresence(A, B)` looked for A only.
- **No value where a method takes a list.** `.denyIngress()` and `.denyValue(attribute)` found no
  violation, and neither did a list of your own that is empty (`.denyIngress(...ports)`). `.region()`
  applied the rule everywhere. Only `.approvers()` may be empty.
- **A name that cannot be one:** empty text, as in `.region(process.env.REGION ?? '')`, and text with the
  word `undefined` in it, which is what a misspelled member leaves in
  `` `aws_db_instance.${AwsAttribute.Pasword}` ``.
- **An effect or a direction that does not exist.** With `.onViolation('blokc')` the output had the
  number of violations but not which, and the build did not fail.

`docs/user/reference/dsl.md` has the whole list, under "What the builder refuses".

### Changed — how an invalid spec is reported

The message has the rule's `.id()` next to its number, if it has a valid one. The VS Code extension counts
the rules from 1 now, as the CLI does; it counted from 0. The message for a name that no provider can have
(`.denyFloatingProviderVersion('AWS')`) has a new text.

**Before you upgrade:**

- **The build stops with exit code 2** if a rule has any of this, and no rule of the spec is run. An ignore
  comment does not help. The output lists the problems of all rules together.
- **Try it before your CI does.** Set `"version"` in `pluvian.json` to `2.5.8` on a branch and run
  `npx @erkos/pluvian@2.5.8 check`.
- **New violations.** A rule that passed everything, applied to no resource, or had an effect that does not
  exist does its work once you correct it. If it blocks, the build can fail with exit code 1 then.
- **Calls that worked by chance are refused too:** a port or a limit as text (`.denyIngress('22')`,
  `.mustBeAtLeast(attribute, '7')`), and, in some conditions, a list with one value
  (`.denyIngress([Port.SSH])`, `.denyLiteral([attribute])`). Write `.denyIngress(Port.SSH)`,
  `.mustBeAtLeast(attribute, 7)`, `.denyLiteral(attribute)`.
- **A spec that loads is no proof that each rule finds what you mean.** Try a new rule on Terraform that
  breaks it. These mistakes, for example, still pass with nothing in the report:
  - A typo in plain text. `.resource('aws_secuirty_groop')` applies to nothing, as a spec may name a type
    that pluvian does not know. Use the enums.
  - A typo in a value that a condition compares, as in `.denyValue(attribute, 'mysqll')`: it can be any
    text.
  - A number in `.denyIfReachableAttr(type, attribute, 5)`, which matches nothing. Write `'5'`.
- **Until you upgrade**, install the types of your version (`npm i -DE @erkos/pluvian@2.5.7`) and open the
  spec in an editor. It marks a misspelled member, a value of another type and an argument too many, but
  not an empty list or an empty region.

## 2.5.7

A correctness release of one fix: a rule of your own that denies a member of a bucket in IAM's form
(`group:all@example.com`) now finds it in the bucket's access control lists too, which write it as
`group-all@example.com`. The verdicts of the shipped presets do not change: the two members they deny,
`allUsers` and `allAuthenticatedUsers`, are written the same in both. Read **Before you upgrade** if
you have a rule with `.denyValue(GcpAttribute.Member, …)` on `GcpResource.StorageBucketIamMember`, on
one of the three lists below, or with `.allResources()`. No DSL vocabulary is added; the engine API, the
report types and the `--format json` `schemaVersion` (1) are unchanged. On the 26 public repositories
pluvian is measured on (`coreSecurity` and the cloud's CIS preset), nothing changed, but none of them has
such a list.

### Fixed — a rule that denies a member of a bucket passed an access control list that has it

Since 2.5.5, a rule on the member of a `google_storage_bucket_iam_member` also judges the access
control lists of a bucket: `google_storage_bucket_access_control`, `google_storage_bucket_acl` and
`google_storage_default_object_acl`. It compared the text, so a rule with IAM's form passed a list that
lets in the same group, with nothing in the report to say so:

```ts
rule()
  .id('no-all-staff')
  .resource(GcpResource.StorageBucketIamMember)
  .denyValue(GcpAttribute.Member, 'group:all@example.com')
  .message('The all-staff group must not have access to a bucket')
```

```hcl
resource "google_storage_bucket_acl" "reports" {
  bucket      = "reports"
  role_entity = ["READER:group-all@example.com"]
}
```

This is a violation now:

```text
✗ google_storage_bucket_acl.reports  (main.tf:1)
    The all-staff group must not have access to a bucket
    member includes "group-all@example.com" ("group:all@example.com" in IAM)
```

It works for `user:…`, `serviceAccount:…` (a list writes both as `user-…`), `group:…`, `domain:…`,
`projectOwner:…`, `projectEditor:…` and `projectViewer:…`. `docs/user/reference/dsl.md` has the
spelling of each.

### Changed — "could not evaluate" where a list does not show whom it lets in

These passed a rule in IAM's form, and are "could not evaluate" if they may be a member it denies:

- **A text of which only a part is known**, such as `group-${var.team}`.
- **A project by its number.** A list can have `project-owners-123456789012` where IAM has
  `projectOwner:my-project`, and nothing in the files links the two.
- **A user or a group by an ID**: `user-` or `group-`, and a text with no `@`. As the teams of a project
  are groups with an ID too, such a group may also be a `projectOwner:…`, a `projectEditor:…` or a
  `projectViewer:…`.

**Before you upgrade:**

- **New violations.** If the rule blocks, a project that passed may now fail.
- **New "could not evaluate".** It does not fail a build. Expect it most from a rule that denies a team of
  a project: a list can have the project's number, and Google's examples do. On 426 such lists in other
  public Terraform, many of them copies of the provider's examples, there were 38 more for a
  `projectOwner:…` rule, 30 each for `projectEditor:…` and `projectViewer:…`, 25 for a `user:…` or a
  `serviceAccount:…`, 2 for a `group:…` and none for a `domain:…`.
- **A rule that names both forms**, as 2.5.5 said to, still finds what it found, and can get a new "could
  not evaluate" too. You can take the list's form out of it, unless that has a number or an ID
  (`project-owners-123456789012`): without it, that violation becomes a "could not evaluate".
- **A rule that names only the list's form** (`group-all@example.com`) gives the same verdicts as before.
  It finds that text only: it passes `group:all@example.com` in IAM, and a number or an ID in a list.
- **What can still pass, and should not**, with nothing in the report:
  - A canned list that lets in the teams of the project, such as `predefined_acl = "projectPrivate"`,
    passes a rule that denies them.
  - An email or an ID with nothing before it (`READER:all@example.com`), which is not a form that Google's
    API reference lists, is compared as it is written. It passes a rule that denies
    `group:all@example.com`.
  - A rule that names a project by its number (`projectOwner:123456789012`) passes a list that has the
    project's ID. Name the project by its ID, as IAM does.
- **To accept a list**, write `# pluvian:ignore <ruleId>: <reason>` above the resource, with the `ruleId`
  that `--format json` shows. It also takes away a "could not evaluate", for instance where you know
  whose number it is. It silences the rule for the whole list, also for a member added later. A rule with
  no `.id()` is `rule-<N>`, its place in your spec, which changes if you add or move rules before it.
- **Until you upgrade**, name both forms:
  `.denyValue(GcpAttribute.Member, 'group:all@example.com', 'group-all@example.com')`. In 2.5.6 that finds
  the member by its email only: an ID in a list still passes. For a project, name its number too
  (`project-owners-123456789012`), or a list that has it passes.

## 2.5.6

A correctness release of one fix: `cisGcp`'s rule "Cloud SQL instances must not have a public IPv4
address" now flags an instance that leaves `ipv4_enabled` out. No violation of a shipped preset goes
away, and new ones are likely if you have Cloud SQL instances: read **Before you upgrade**. No DSL
vocabulary is added; the engine API, the report types and the `--format json` `schemaVersion` (1) are
unchanged. On the 26 public repositories pluvian is measured on (`coreSecurity` and the cloud's CIS
preset), nothing changed, but each Cloud SQL instance there takes the value from a variable. On
Google's public Terraform samples, with 170 Cloud SQL instances, the violations of this rule go from
13 to 141, and 11 checks could not be evaluated.

### Fixed — a Cloud SQL instance that leaves out `ipv4_enabled` passed "must not have a public IPv4 address"

Where `ip_configuration` leaves `ipv4_enabled` out, the Google provider sets it to `true`. With no
`ip_configuration` at all, Cloud SQL assigns a public address itself. The rule flagged only an
`ipv4_enabled` that is `true`, so both of these passed, with nothing in the report to say so. Each is
a violation now:

```hcl
resource "google_sql_database_instance" "orders" {
  name             = "orders"
  database_version = "POSTGRES_16"
  settings {
    tier = "db-custom-2-7680"
  }
}

resource "google_sql_database_instance" "billing" {
  name             = "billing"
  database_version = "POSTGRES_16"
  settings {
    tier = "db-custom-2-7680"
    ip_configuration {
      private_network = google_compute_network.app.id
    }
  }
}
```

The second has a private address and a public one. `ipv4_enabled = null` counts as left out. pluvian
judges a read replica by its own `ip_configuration`, not by its primary's: if the primary is private,
write `ipv4_enabled = false` on the replica too. This passes the rule:

```hcl
ip_configuration {
  ipv4_enabled    = false
  private_network = google_compute_network.app.id
}
```

### Changed — a Cloud SQL clone or point-in-time restore can be "could not evaluate"

An instance made with a `clone` or a `point_in_time_restore_context` block can take the setting from
its source, which pluvian does not look up. If it leaves `ipv4_enabled` out and has no
`ip_configuration` block, it is "could not evaluate", and the reason says why. With `cisGcp` it
passed before. With a `.mustBeFalse(GcpAttribute.Ipv4Enabled)` of your own it was a violation.

**Before you upgrade:**

- **New violations.** The rule blocks, so a project that passed may now fail.
- **The fix changes a running instance.** `ipv4_enabled = false` takes its public address away, and it
  needs another way in, such as a `private_network`. Check what connects to the public address first:
  if you turn it on again, the instance gets a different one.
- **An old provider.** With google 3.0 to 3.16, an instance with a `private_network` that leaves
  `ipv4_enabled` out has no public address, and is a violation all the same.
- **Override files.** pluvian does not merge an instance in an override file (`override.tf`,
  `*_override.tf`) into the original, and judges each on its own. If one of them leaves `ipv4_enabled`
  out, that one is a violation, even if the other says `false`. This is open in `docs/ROADMAP.md`
  ("Override files are not merged").
- **What can still pass, and should not.** An `ipv4_enabled = false` inside a `dynamic` block that may
  not be there passes, though without the block the instance is public. This is open in
  `docs/ROADMAP.md` ("An optional `dynamic` block is judged as if it were there").
- **A rule of your own** with `.denyWhenTrue(GcpAttribute.Ipv4Enabled)` still passes an instance that
  leaves it out. Use `.mustBeFalse(GcpAttribute.Ipv4Enabled)`.
- **The detail of a finding** on an instance with `ipv4_enabled = true` reads `must be false: …`, where
  it read `must not be true: …`.
- **To accept a public address**, write `# pluvian:ignore <ruleId>: <reason>` above the instance, with
  the `ruleId` that `--format json` shows. The rule has no id of its own, so it is `rule-<N>`, its
  place in your spec: it changes if rules are added or moved before it, also by a later version of a
  preset.
- **Until you upgrade**, a rule of your own with `.mustBeFalse(GcpAttribute.Ipv4Enabled)` on
  `GcpResource.SqlDatabaseInstance` finds these instances. In 2.5.5 it also flags each clone and
  point-in-time restore that leaves the attribute out.

## 2.5.5

A correctness release of one fix: `cisGcp`'s four IAM rules, against public members and the Owner
and Editor roles, now also judge such a grant on a bucket or a project written as a binding or a
policy, and a bucket's access control lists (the seven resources listed below). No violation of a
shipped preset goes away, and new ones may appear: read **Before you upgrade** if you have any of
these. No DSL vocabulary is added; the engine API, the report types and the `--format json`
`schemaVersion` (1) are unchanged. On the 26 public repositories pluvian is measured on
(`coreSecurity` and the cloud's CIS preset), no violation changed, and 18 more checks could not be
evaluated.

### Fixed — a GCP grant written as a binding, a policy or an access control list was not checked

`cisGcp`'s IAM rules are on `google_storage_bucket_iam_member` and `google_project_iam_member`, and
judged only those two. The resources listed below, which can grant the same access, were not checked
at all, so both of these passed, with no violation and no "could not evaluate". Each is a violation
now:

```hcl
resource "google_storage_bucket_iam_binding" "site" {
  bucket  = "site"
  role    = "roles/storage.objectViewer"
  members = ["allUsers"]
}

resource "google_project_iam_policy" "app" {
  project     = "app"
  policy_data = data.google_iam_policy.app.policy_data
}

data "google_iam_policy" "app" {
  binding {
    role    = "roles/owner"
    members = ["user:ana@example.com"]
  }
}
```

The rules on who the member is (`allUsers`, `allAuthenticatedUsers`) and those on the role (Owner,
Editor) now also judge:

- `google_storage_bucket_iam_binding` and `google_project_iam_binding`;
- `google_storage_bucket_iam_policy` and `google_project_iam_policy`, whose policy is read from a
  `data "google_iam_policy"` of the same module, or from JSON.

Those on who the member is also judge a bucket's access control lists, whose roles are not IAM roles:

- `google_storage_bucket_access_control`;
- `google_storage_bucket_acl`, with its canned lists (`predefined_acl = "publicRead"` lets in
  `allUsers`);
- `google_storage_default_object_acl`.

It reaches a rule of your own with `.denyValue(GcpAttribute.Member, …)` or
`.denyValue(GcpAttribute.Role, …)` on `GcpResource.StorageBucketIamMember` or
`GcpResource.ProjectIamMember` too. An access control list writes a member in a form of its own,
though: `group-all@example.com` for `group:all@example.com`, and `user-…` and `domain-…` in the same
way. Only `allUsers` and `allAuthenticatedUsers` are the same in both. To deny another member there,
name both forms, or the list passes:
`.denyValue(GcpAttribute.Member, 'group:all@example.com', 'group-all@example.com')`.

A finding names the resource that grants the access, and reads `member includes "allUsers"`. A
`data "google_iam_policy"` is still listed as not governed: the finding is on the resource that uses
it.

### Changed — `.denyValue(…)` reads the text around a `${…}` with more care, and in lists too

- In a list, an item that cannot be one of the denied values because of the text around its `${…}`
  now passes, as a single value already did: `"serviceAccount:${var.name}"` cannot be `allUsers`. It
  was "could not evaluate". This holds for every list that `.denyValue(…)` reads, such as the `access`
  blocks of a BigQuery dataset. An item with more than one `${…}` is still "could not evaluate".
- A value with a `${…}` is "could not evaluate", and no longer passes, where the text around it may
  not be the value's own: with a `%{…}` directive in the same text, or where the first `}` may not be
  the end of the `${…}`.

**Before you upgrade:**

- **New violations.** The four rules block, so a project that passed may now fail. An Owner or Editor
  role in a binding, or in a `binding` block of a `data "google_iam_policy"`, is a violation also
  where its members are not known.
- **New "could not evaluate".** Members, a role, a policy or a list that comes from a variable with no
  default, or from another value pluvian cannot resolve, is "could not evaluate". In a policy written
  as JSON, one `${…}` or reference makes all of it so, also the bindings that are written out. In a
  `dynamic "binding"` that may not be there, a member or a role written out is "could not evaluate"
  even if it is harmless.
- **More checks.** With `cisGcp`, each binding and policy counts as four more checks, and each access
  control list as two (for each instance, with `count` or `for_each`).
- **No members, no grant.** A binding with `members = []` gives its role to no one, so it passes.
- **What can still pass, and should not.** In the `member` or `role` of an `_iam_member`, a `%{…}`
  directive in a text with no `${…}`, or a `? :` inside a longer text, is still read as plain text. In
  any of these resources, a text that a module's caller builds from a variable may be read with the
  module's own variable of that name. Both are open in `docs/ROADMAP.md` ("Template directives and
  escapes" and "Compound module-call arguments in the caller's scope").
- **A rule of your own on a binding itself**, `GcpResource.ProjectIamBinding` or
  `GcpResource.StorageBucketIamBinding` with `.denyValue(GcpAttribute.Role, PrimitiveRole.Owner)`, now
  goes by what the binding grants. Its finding reads `role includes "roles/owner"`, where it read
  `role is "roles/owner"`. It passes with `members = []`, or with a variable whose default is `[]`,
  where it was a violation: pluvian does not read `-var`, `-var-file` or `TF_VAR_*`, so a list given
  only there is not seen.
- **To accept a grant**, write `# pluvian:ignore <ruleId>: <reason>` above the resource the finding
  names, with the `ruleId` that `--format json` shows. For a policy, that is the resource with the
  `policy_data`, not the `data` block. These rules have no id of their own, so it is `rule-<N>`, their
  place in your spec: it changes if you add or move rules before them.
- **Until you upgrade**, a rule of your own like that one finds the role of a binding. Nothing in
  2.5.4 finds the members of a binding, or what a policy or an access control list grants.

## 2.5.4

A correctness release of one fix: `cisAzure`'s rule against SSH and RDP open to the internet now
judges the security rules written as resources of their own. Verdicts move only toward a violation
or "could not evaluate": read **Before you upgrade** if you have Azure network security groups. No
DSL vocabulary is added; the engine API, the report types and the `--format json` `schemaVersion`
(1) are unchanged. On the 26 public repositories pluvian is measured on (`coreSecurity` and the
cloud's CIS preset), no violation changed, and 7 more checks could not be evaluated.

### Fixed — an Azure security rule written as its own resource passed "SSH/RDP must not be open to the internet"

Azure takes the rules of a network security group in two ways: as `security_rule` blocks in the
group, or each as an `azurerm_network_security_rule`. `cisAzure`'s `nsg-no-public-ssh` is on
`azurerm_network_security_group`, and judged only the blocks. A rule of its own was not checked at
all, so this passed, with nothing in the report to say so. It is a violation now:

```hcl
resource "azurerm_network_security_rule" "ssh" {
  name                        = "ssh"
  priority                    = 100
  direction                   = "Inbound"
  access                      = "Allow"
  protocol                    = "Tcp"
  source_port_range           = "*"
  destination_port_range      = "22"
  source_address_prefix       = "*"
  destination_address_prefix  = "*"
  resource_group_name         = "app"
  network_security_group_name = azurerm_network_security_group.app.name
}
```

It reaches a rule of your own with `.denyIngress(…)` on `AzureResource.NetworkSecurityGroup` in the
same way. It is how a rule on `AwsResource.SecurityGroup` already judges `aws_security_group_rule`
and `aws_vpc_security_group_ingress_rule`. A rule that names both Azure types,
`.resource(AzureResource.NetworkSecurityGroup, AzureResource.NetworkSecurityRule)`, found these
before and gives the same result now.

**Before you upgrade:** `nsg-no-public-ssh` blocks, so a project that passed may now fail, where an
`azurerm_network_security_rule` opens port 22 or 3389 to everyone (a source of `*`, `Internet` or
`0.0.0.0/0`, for example). Where it may open one, but its port, source, direction or access comes
from a variable with no default, or from another value pluvian cannot resolve, the result is "could
not evaluate". A `%{if}` directive in its source, direction or access is still read as text, as
everywhere, and can pass (`docs/ROADMAP.md`, "Template directives and escapes"). Each
`azurerm_network_security_rule` counts as one more check. To accept an open one, write
`# pluvian:ignore nsg-no-public-ssh: <reason>` above that resource: a comment above the group does
not cover it. Until you upgrade, a rule of your own that names both types finds the same.

## 2.5.3

A fix release for the VS Code extension, and for a program that calls `check()` more than once
in a process: each check now reads `.pluvian/spec.ts` again. The CLI's verdicts do not change, as
each run is a new process. No DSL vocabulary is added; the engine API, the report types and the
`--format json` `schemaVersion` (1) are unchanged. On the 26 public repositories pluvian is
measured on (`coreSecurity` and the cloud's CIS preset), no finding changed.

### Fixed — the VS Code extension kept the rules it first read from `.pluvian/spec.ts`

The extension checks a project again when its spec is saved, but it went on using the rules it
had read when it started, until VS Code reloaded it. A rule added, removed or changed in
`.pluvian/spec.ts`, or in a TypeScript file the spec imports, did not show in the editor: a third
approver added to `.approvers(…)`, for one, was missing from the diagnostic. A program that calls
`check()` had the same problem: a second call in the same process used the spec as the first call
read it. Each check now reads the spec again, and the TypeScript files it imports. A JSON,
`.cjs`, `.mjs` or `.js` file the spec imports may still be read only once: after you edit one,
reload the window (**Developer: Reload Window**).

**Before you upgrade:** the CLI was not affected, as each run is a new process, so no verdict
changes in CI. In the editor a check takes a few milliseconds longer (about 8 ms on `demo/`), and
what a spec does at its top level besides building rules (start a timer, add a listener, write a
log line) now happens on every check instead of once.

## 2.5.2

A correctness release of fixes only, all in how the rules read the policies of AWS resources.
Verdicts move toward a violation or "could not evaluate", except in a rule that requires
an inline policy of a role, which now finds its `inline_policy` blocks (see that section): read
**Before you upgrade** in each section. No DSL vocabulary is added; the engine API, the report
types and the `--format json` `schemaVersion` (1) are unchanged. On the 26 public repositories
pluvian is measured on (`coreSecurity` and the cloud's CIS preset), no finding changed.

### Fixed — the policy rules did not read an OpenSearch domain's `access_policies`

`denyPublicPrincipal`, `denyIamWildcard` and `requireSslOnlyPolicy` read a resource's `policy`.
Six resource types have their IAM policy under another name, so a rule on one of them passed
whatever that policy said, a domain open to everyone too:

```hcl
resource "aws_opensearch_domain" "logs" {
  domain_name     = "logs"
  access_policies = data.aws_iam_policy_document.everyone.json
}
```

They read it there now, as they read a `policy`:

- `access_policies` of `aws_opensearch_domain` and `aws_opensearch_domain_policy`;
- `access_policy` of `aws_cloudwatch_log_destination_policy`;
- `policy_document` of `aws_cloudwatch_log_resource_policy`, and of
  `aws_codeartifact_domain_permissions_policy` and
  `aws_codeartifact_repository_permissions_policy`.

**Before you upgrade:** no preset has these rules on these types. A rule of your own that does may
now find a violation, or say "could not evaluate" where the policy is not known; none of the 26
public repositories pluvian is measured on declares one of these types. `denyPublicPrincipal`
does not read a statement's `Condition`, here as for any policy, nor what else limits who can
reach a domain: a domain open to `Principal "*"` from some addresses only (`aws:SourceIp`) is a
violation, and so is the open policy of a domain in a VPC or with fine-grained access control.
`requireSslOnlyPolicy` fails a policy without a `Deny` of HTTP; a domain enforces HTTPS with
`domain_endpoint_options` instead (`cisAws`'s `opensearch-enforce-https`). The `policy_document`
of an `aws_cloudwatch_log_account_policy` or an `aws_cloudwatch_log_data_protection_policy` is no
IAM policy, and the `content` of an `aws_organizations_policy` is no grant: neither is read.

### Fixed — a role's `inline_policy` blocks passed "IAM roles must not have inline policies"

`coreSecurity`'s `iam-role-no-inline-policy` (a warning) flags a role that an
`aws_iam_role_policy` names. A role can also have inline policies of its own, as
`inline_policy` blocks, which make the same thing in AWS; it passed with them. It is a violation
now:

```hcl
resource "aws_iam_role" "app" {
  name               = "app"
  assume_role_policy = data.aws_iam_policy_document.trust.json

  inline_policy {
    name   = "read-reports"
    policy = data.aws_iam_policy_document.read.json
  }
}
```

The message names the block: `declares an inline_policy block, the same as an
aws_iam_role_policy — use a managed policy instead`. The provider makes no inline policy of a
block without a `name` or a `policy`, or with `""` or `null` for one, so such a block passes, as
`inline_policy {}`, which says the role has none, does. When every block may make none, the rule
is "could not evaluate": a `dynamic "inline_policy"` whose `for_each` is not known makes it, or
its name or policy may be `null` or `""`. That is a variable or a local that is `null` (a default
can take its place), an element, a branch of a conditional, or a function that may give one, such
as `try`, `lookup` or `one`; not a `null` inside `jsonencode(…)`, which makes a text of it.

This holds for any rule with `denyIfAssociated(AwsResource.IamRolePolicy, AwsAttribute.Role)` or
`mustHaveAssociated(…)` with the same two, on `AwsResource.IamRole`.

**Before you upgrade:** a role with `inline_policy` blocks now gets this warning. A rule with
`mustHaveAssociated(AwsResource.IamRolePolicy, AwsAttribute.Role)`, which requires a role to have
an inline policy, moves the other way: such a role passes where it was a violation or "could not
evaluate", and is "could not evaluate" where every block may make none. None of the 26 public
repositories pluvian is measured on writes an `inline_policy` block, so no finding changed there.

### Fixed — a bare `Principal` text in a document made of others passed `denyPublicPrincipal`

When the AWS provider makes an `aws_iam_policy_document` of other documents
(`source_policy_documents`, `override_policy_documents`, `source_json` or `override_json`), it
reads a `Principal` that is a text by itself as `*`, whatever the text says, and writes
`"Principal": "*"`. pluvian read it as the text, so this document passed, although its policy lets
everyone read the bucket. It is a violation now:

```hcl
data "aws_iam_policy_document" "bucket" {
  source_policy_documents = [jsonencode({
    Statement = [{
      Effect    = "Allow"
      Action    = "s3:GetObject"
      Resource  = "arn:aws:s3:::reports/*"
      Principal = "arn:aws:iam::123456789012:root"
    }]
  })]
}
```

The message is the one for `*`, which is what the provider writes: `Allow statement grants access
to Principal "*" (public)`. To name an account there, write `Principal = { AWS = "arn:…" }`, which
the provider keeps.

These are "could not evaluate" now; they passed before:

- a text by itself other than `*`, written straight into a resource's `policy`. AWS's policy
  grammar has only `*` by itself, and what AWS makes of another text is not known;
- such a text in a module's output that a document is made of. pluvian reads the output as a
  policy by itself, before it knows that the provider reads it again.

**Before you upgrade:** a check can newly fail on `denyPublicPrincipal` for a document made of
others. On the 26 public repositories pluvian is measured on, no finding changed: none writes a
`Principal` text other than `*` by itself.

### Fixed — the trust policy and `inline_policy` of an `aws_iam_role` were not read

`denyPublicPrincipal`, `denyIamWildcard` and `requireSslOnlyPolicy` read a resource's `policy`.
An `aws_iam_role` has none: its trust policy, which says who may take the role, is
`assume_role_policy`, and its inline policies are `inline_policy` blocks. So a rule on
`AwsResource.IamRole` passed every role, also this one, which any AWS account may take:

```hcl
resource "aws_iam_role" "deploy" {
  name = "deploy"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { AWS = "*" }
    }]
  })
}
```

Of a role, the three rules now read its trust policy and each of its `inline_policy` blocks,
written or made by a `dynamic` block, as one policy. One that cannot be read, such as `var.trust`
or `file("trust.json")`, is "could not evaluate", also beside one that can; what a statement of
another one grants is still found. An `inline_policy` of which the provider makes no policy,
without a `name` or a `policy` or with `""` or `null` for one, is none. One whose name or policy
may be `null` or `""` (see the entry above) may not be there, as one of a `dynamic` block may not.

**Before you upgrade:** only a rule on `AwsResource.IamRole` changes; no preset has one with these
conditions. Such a rule can newly fail, or be "could not evaluate" where the trust policy comes
from a variable, as in modules whose caller gives the trusted principals. As for a bucket policy,
`denyPublicPrincipal` does not read a statement's conditions: `{ AWS = "*" }` with
`aws:PrincipalOrgID` is still a violation. `requireSslOnlyPolicy` on a role fails unless one of
its policies denies non-SSL transport. On the 26 public repositories pluvian is measured on, no
finding of a preset changed. A rule with `denyPublicPrincipal` on every role there finds no public
trust policy, and could not evaluate 136, whose principals the caller of a module gives.

## 2.5.1

A correctness release of fixes only: verdicts move in both directions, so read **Before you
upgrade** in each section. No DSL vocabulary is added. Some projects that ran before now stop
with exit code 2: a `terraform` path with no Terraform files, a provider name that no provider can
have, an argument named like a block type, a `.tf.json` file that is not valid, and a `.tfvars`
file that cannot be read. For programs that call `check()`, `EngineError` has one new kind,
`NoTerraformFiles`; the report types and the `--format json` `schemaVersion` (1) are unchanged.

On the 26 public repositories pluvian is measured on (`coreSecurity` and the cloud's CIS preset),
no violation appeared or went away. 605 checks that could not be evaluated now pass, nearly all of
them policies whose `aws_iam_policy_document` has a `count`; 19 passes are now "could not
evaluate"; and 709 checks no longer run, all of them passes: the settings checks of local modules,
which are no longer judged as roots, and those that now count once per directory.

### Fixed — the CI examples pin each GitHub Action, limit the job's token and run Node 26

- **Actions are pinned by commit SHA.** The GitHub Actions workflow in the
  tutorial (§9), the SARIF example in _read the output_ and the reference
  template in `src/templates/ci-templates.ts` used `actions/checkout@v4`,
  `actions/setup-node@v4` and `github/codeql-action/upload-sarif@v3`: older
  major tags, which can be moved to other code. They now name the commits
  pluvian's own CI uses, with the version in a comment (checkout v7.0.1,
  setup-node v7.2.0, upload-sarif v4.39.6), the form Dependabot and Renovate
  keep up to date.
- **A read-only token.** The GitHub Actions examples set no `permissions:`
  block, so the job's token took the repository's default permissions, which
  can be read-write. They now set `contents: read`. The SARIF example adds
  `security-events: write` for the upload and `actions: read`, which
  codeql-action needs in a private or internal repository; the reference template lists
  both as comments in its `permissions:` block, and its commented-out SARIF
  steps say to uncomment them. The READMEs no longer name `upload-sarif@v3`.
- **Checkout keeps no token.** Each example's `actions/checkout` step sets
  `persist-credentials: false`. Otherwise checkout keeps the job's token for
  later git commands, and every later step in the job (an install script, an
  npx tool) can read it. No later step in the examples needs it for git.
- **No copy into `$GITHUB_ENV`.** The reference template's "expose approval
  signal" step copied `pluvian.env` into `$GITHUB_ENV`. pluvian appends
  `PLUVIAN_REQUIRES_APPROVAL` there itself, so the step only repeated the
  line, and when pluvian stopped before writing `pluvian.env` (a refused pin,
  a crash) it copied one committed in the pull request instead, setting
  whatever variables that file named for the job's later steps. The step and
  its `PLUVIAN_ENV_FILE` are gone; GitLab still reads `pluvian.env` as its
  dotenv artifact.
- **GitLab removes a committed `pluvian.env` first.** The GitLab template and
  the SARIF example in _read the output_ run `rm -f pluvian.env` before the
  check. GitLab uploads `artifacts:reports` whatever the job's result, so when
  pluvian stopped before writing the file (a refused pin, a crash), a
  `pluvian.env` committed in the merge request was uploaded in its place and
  its variables reached any later job that still ran after the failed check.
- **Node 26.** The examples ran Node 20, which reached end of life in April
  2026; they now run Node 26, the version pluvian's own CI tests on (the GitLab
  examples use `node:26`).

If you copied an earlier example, update it the same way. These changes are to
the examples only, not to the engine or the CLI.

### Fixed — several `# pluvian:ignore` comments on one block all count

- **Several comments on one block.** Only the first comment on a block had any
  effect, and pluvian printed nothing about the others. The extension's Quick
  Fix adds one comment per rule, so accepting a second finding on the same block
  did nothing. Every comment directly above the block now counts, and so does one
  at the end of its first line. A comment further away, such as one left over
  from a deleted block, still counts only when it is the first.
- **Modules pluvian did not read.** A comment for `pluvian.module-following` now
  works. The dot in the name was not accepted, so the comment the Quick Fix wrote
  for that hint had no effect.
- **No Quick Fix on an ungoverned type.** That hint comes from no rule, so a
  comment could not remove it. `pluvian.showUngoverned` turns these hints off.

**Before you upgrade:** comments that did nothing can start to work, so a check
that failed can pass.

- A second comment on a block now silences the rule it names. If it names no
  rule (`# pluvian:ignore: <reason>`), it silences every rule on that block.
- A `# pluvian:ignore pluvian.module-following` comment now hides the notice that
  a module was not read.

To see the difference, run `check --format json` before and after you change
`version` in `pluvian.json`, and compare the findings. (With the old version still
there, the new CLI runs the old one.)

### Fixed — a finding is on its own block's line

pluvian took the first text that looked like a block's header for the block. That
could be a copy in a comment or a heredoc, and the finding was then on the copy's
line. Ignore comments are matched by line, so they went wrong too:

- **A commented-out copy above a block.** An ignore comment on the real block had
  no effect, and the extension's Quick Fix wrote its comment on the copy.
- **A second `locals` block in a file.** Its findings were on the first one's
  line, so an ignore comment on the first also silenced the others, and one on
  the second did nothing.
- **Labels without quotes** (`resource aws_s3_bucket logs {`). Findings were on
  line 1, so an ignore comment for a block on line 1 silenced them, and one on
  the block itself did nothing.
- **A comment before the header on its line** (`/* web */ resource "…" "…" {`).
  An ignore comment above it did nothing for that block and silenced the next one.

Each finding is now on the line its own block starts on, and an ignore comment
covers that block only.

**Before you upgrade:** the verdict can change where an ignore comment meets one of
these cases.

- A check that passed can fail: where an ignore comment silenced a block it was not
  written for, as above, and where it stands above or inside a copy of the block in
  `/* … */` or in a heredoc. Put it directly above the real block.
- A check that failed can pass: an ignore comment on a block in any of these cases
  now works.
- In a file with a heredoc that pluvian cannot follow to its end, no ignore comment
  counts: its marker (`EOT`) is not plain ASCII, or an invisible character such as a
  no-break space stands next to it on a line of its own. Use an ASCII marker and
  retype that line.
- Findings can be on another line than before, so a tool that compares them by
  line can report them as new.

### Fixed — text in a file that could hide a finding

- **`pluvian:ignore` in a string or a heredoc.** Only a comment counts now. Before,
  an example in a heredoc silenced the next block, and
  `locals { password = "… # pluvian:ignore: x" }` silenced itself.
- **An argument named like a block type, outside any block** (`resource = 1`). The
  parser keeps the argument and drops every `resource` block of that file, so the
  check passed without looking at them. Such a file is now an error that names the
  line (exit code 2). The same goes for `data`, `module`, `variable`, `output`,
  `locals`, `provider` and `terraform`. Terraform does not accept such a file either.
  Not covered: a file with a heredoc pluvian cannot follow to its end (a marker that
  is not plain ASCII, or an invisible character next to it).

**Before you upgrade:** a check that passed can fail in these two cases. In rare
cases a check that failed can pass: where text in a string or a heredoc was taken for
an ignore comment, it could keep a real one after it from counting.

### Fixed — only the first `terraform` block of a file was read

Terraform accepts several `terraform` blocks in one file and reads them as one.
pluvian read the first only, which went wrong both ways:

- **Missed:** a backend that is not encrypted, in a later block, passed
  `requireEncryptedBackend` (in `coreSecurity` and four other presets). One whose
  `encrypt` is a variable passed too; that is now reported as could-not-evaluate.
- **Reported by mistake:** "no backend declared", "not pinned in
  required_providers" and "required_version is not set", for settings a later block
  has. Where that setting was itself wrong (a `local` backend, a floating version),
  the check failed, but with the wrong reason and line.

Now all blocks of a file count together, and a finding is on the line of the block
it is about. One exact `required_version` is enough, in whichever block: Terraform
checks them all. Without one, every block that has a version is reported.

**Before you upgrade:** a check on such a file can newly fail, or newly pass. A
`pluvian:ignore` above the first block does not cover a finding on a later one: put
it above that block. One written inside a `terraform` block applies to the next
block, as everywhere, so it can now waive a finding there: move it above the block
it is for. This fix does not affect a file with one `terraform` block, unless it
has two backends or two `required_providers`, which Terraform refuses: each is now
checked.

### Fixed — settings in another file of the directory counted as missing

Terraform reads a directory as one module. pluvian judged each file alone: with the
version and providers in `versions.tf` and the backend in `backend.tf`, it reported
`backend.tf` for having no version and no pinned providers, and `versions.tf` for
having no backend. The presets `soc2`, `nist80053`, `pciDss` and `dataProtection`
have such rules.

- The `terraform` blocks of a directory now count together, as they do within a
  file. A version, backend or provider list that no file has is still reported in
  each file with such a block, so an ignore comment in one does not hide it in the
  others. A provider missing from the list is reported on the list only.
- A loose `required_version` is no finding when another file has an exact one:
  Terraform checks both.
- An override file (`override.tf`, `*_override.tf`) is judged by what it sets: a
  version there must be exact, also when another file has an exact one, because
  Terraform uses the override. It does not give the other files what they lack.
- A `.tf` file whose name starts with a dot is no longer read, by any rule.
  Terraform does not read it either.

**Before you upgrade:** a check can newly pass, and the number of passed checks can
be lower: these rules now count per directory, not per file. This fix reports
something new in three rare cases only: a hidden file held something a rule asks for; one
file has two `required_providers`, and one of them names a provider without a
version; or a later `terraform` block of an override file sets `required_version`
to nothing (`= null`), which is now reported on that block. Remove the ignore
comments you wrote for these false alarms: they would now waive a real finding on
their block, and the false alarm in the other file no longer fails the check beside
it.

### Fixed — a local module was judged as if it were a root

Terraform reads a root and the modules it calls as one configuration: it uses the
backend of the root and ignores one in a module, and it checks the version
constraints of all of them. pluvian asked each local module for what belongs in the
root.

- **Missed:** a root without a `terraform` block passed `denyLocalBackend` when the
  module it calls declares a backend, though the state of that root is in a local
  file. It is now reported on the root's directory (in `soc2`, `pciDss` and
  `dataProtection`).
- **Reported by mistake:** every local module that has a `terraform` block but no
  backend (`denyLocalBackend`), or a backend that is not encrypted
  (`requireEncryptedBackend`). Both rules now look at the root only.
- **Reported by mistake:** a module whose `terraform` block has a loose
  `required_version` or provider version, or none, where the root that calls it pins
  it (`requireExactTerraformVersion`, `denyFloatingProviderVersion`). Loose versions
  are what HashiCorp advises for a module. A provider counts as pinned by the root
  only if both have the same `source`. Where the root does not pin a version, its
  modules are judged as before. A version that only a module pins does not count for
  a root with a `terraform` block; a root without one is, as before, not asked for
  versions when a module it calls has such a block.
- A finding on a root that is the project's own directory (`"terraform": "."`) and
  has no `terraform` block had an empty file name. It is now `.`, also in the JSON
  and SARIF reports.

**Before you upgrade:** a check can newly fail where a root has no `terraform` block.
Give the root a `terraform` block with its backend and, where your rules ask for them,
its versions: a root with such a block is asked for those too. An ignore comment cannot
waive this finding, as there is no block to put it on.

A check can newly pass, and the number of passed checks can be lower. With
`coreSecurity` or `nist80053`, which do not forbid local state, a root without a
backend now passes also when a module it calls declares one that is not encrypted. If
you also run Terraform in the directory of a module, list it in `terraform` in
`pluvian.json`: only there is its backend checked.

### Fixed — a provider that is not in use counted as not pinned

`denyFloatingProviderVersion('aws', 'google', 'azurerm')`, as in `soc2`, reported an
AWS-only project for having no version of `google` and `azurerm`. A project on one
cloud could not pass `soc2` without listing providers it does not use.

- A provider that is not in `required_providers` is now reported only if it is in use:
  the directory has something of it (a resource, a data source, a `provider` block, an
  import and the like), or hands it to a module in `providers = { … }`. One that is in
  `required_providers` with a version that floats is reported whether it is in use or
  not, as Terraform installs it.
- A root is also asked for the providers of the local modules it calls, unless the
  module pins them. That includes a module that is off (`count = 0`, or an empty
  `for_each`): Terraform installs its providers too.
- pluvian does not read a module from a registry or Git. It goes by the address:
  `terraform-aws-modules/vpc/aws` and `github.com/acme/terraform-aws-vpc` use `aws`.
- An entry for one of HashiCorp's providers counts by its source too, not only by its
  name: `amazon = { source = "hashicorp/aws", version = "~> 5.0" }` pins `aws`, also
  beside an entry `aws` with a version that floats. Terraform applies both.
- A name that no provider can have, such as `'AWS'` or `'hashicorp/aws'`, is now an
  error in the spec (exit code 2). With such a name the rule always failed; now it
  would always pass.
- A local module whose `source` is a file, not a directory, stopped the check with
  `ENOTDIR`. It is now reported as not found, like a path that does not exist.

**Before you upgrade:** a check that failed can pass, and findings can name fewer
providers than before.

- Remove the ignore comments you wrote for this false alarm. They would now waive a
  real finding on their block.
- Check the names in your own rules. A rule that says `'azure'` or `'gcp'`, not the
  provider's name (`azurerm`, `google`), failed on every project without such an entry.
  Now it passes on every project that does not use that name.
- An unpinned provider is no longer reported where pluvian does not see that it is in
  use: only in a registry or Git module whose address does not name it in one of the
  two forms above; only in a local module that cannot be read (a path that does not
  exist or is outside the project); or only in a test file, which pluvian does not
  read. The `pluvian.module-following` note still names each module
  that is not read, unless it is off. To have the version checked, add the provider to
  `required_providers`.
- The same goes for an entry that floats and has another name than your rule, if it is
  not one of HashiCorp's: `dd = { source = "DataDog/datadog", version = ">= 3.0" }`,
  with a rule that says `'datadog'`. Give the entry the provider's own name. And for
  `aws` where its only entry is `amazon`, as above, and an override file gives `amazon`
  another source.

A check that passed can fail in these cases:

- A root without a `terraform` block uses a provider that its modules with such a block
  do not use. Those modules were reported for it; now the root is. If the finding on the
  module was waived, the check fails now. An ignore comment cannot waive it on the root,
  as there is no block to put it on. Give the root a `terraform` block that pins the
  provider; it is then asked for what your rules want there, such as an exact
  `required_version`.
- An entry with another name for the provider floats, beside one that is pinned and has
  the provider's name but another source.
- A file of a local module that is off, or of one that it calls, cannot be read or
  parsed. pluvian did not look at all of them.

### Fixed — `.tf.json` files were never read

Terraform also reads configuration written in JSON, in files whose name ends in
`.tf.json`. CDKTF and other tools write such files. pluvian left them out without a word:
a project with nothing else passed every check, and in a project with both, whatever was
in the JSON went unchecked.

- They are now read like `.tf` files: resources, modules, variables, providers, versions,
  backends and override files (`*_override.tf.json`). The same configuration gives the
  same findings in both, at the line of the block.
- JSON does not say whether `"x": { … }` is a nested block or a map. pluvian reads it as a
  block, except for `tags` and `labels`. So a rule can look into a map there, which it
  cannot in a `.tf` file.
- To accept a finding, put the ignore directive in the `"//"` of the block, which Terraform
  skips: `"//": "pluvian:ignore <rule>: <reason>"`. See
  `docs/user/how-to/handle-exceptions.md`.
- `pluvian init` finds folders that only have `.tf.json` files.
- The VS Code extension checks when such a file is opened or saved, and marks findings in
  it. It offers no Quick Fix there, as a `#` comment would break the file.

Two changes also apply to projects without such files:

- A check that ends without a result, because the parser stopped working, now exits with
  code 2 and says so.
- A folder whose name ends in `.tf` is left out, as Terraform does. Before, it stopped the
  check.

**Before you upgrade:** a check can newly fail, also in a module that has such a file.

- Findings in `.tf.json` files are new. Fix them where the file comes from, or accept them
  as above.
- A `.tf.json` file that is not valid JSON, has text where Terraform wants a block, or sets
  an argument or a map's key twice, stops the check with a parse error (exit code 2), as a
  broken `.tf` file does.
- A value that a `.tf` file takes from a variable or a local in a `.tf.json` file is now
  known: what could not be evaluated can become a violation, or pass.
- If your CI job or a pre-commit hook runs pluvian only when `*.tf` files change, add
  `*.tf.json`.

### Fixed — a port open to all of IPv6 in an inline `ingress` or `egress` block

`.denyIngress(…)` and `.denyEgress(…)` did not read `ipv6_cidr_blocks` in an `ingress` or
`egress` block of a security group. So SSH open to every IPv6 address passed:

```hcl
resource "aws_security_group" "web" {
  ingress {
    from_port        = 22
    to_port          = 22
    protocol         = "tcp"
    cidr_blocks      = ["10.0.0.0/8"]
    ipv6_cidr_blocks = ["::/0"] # passed, fails now
  }
}
```

- It is now read like `cidr_blocks`: in a `dynamic` block, from a variable or a local, and
  in a `.tf.json` file.
- Other spellings of `::/0`, such as `::0/0`, count too, in all resources these two
  conditions read.
- In such a block, a list built with `concat`, `toset`, `tolist` or `flatten` is read where
  a local holds it or a module call passes it, as in
  `admin = concat(var.office, ["0.0.0.0/0"])` and `cidr_blocks = local.admin`. This passed
  too, for IPv4 as well as IPv6.
- `cidr_blocks = null`, written in the block, is "not set", as in Terraform. Before, pluvian
  said that it could not evaluate it.

**Before you upgrade:**

- A check can newly fail, where a port you deny is open to `::/0`, or to `0.0.0.0/0` through
  such a list.
- There can be new findings that could not be evaluated. They do not fail a check. One is
  an `ipv6_cidr_blocks` that pluvian cannot work out, such as a variable without a default
  or with the default `null`. Others, also for `cidr_blocks`, are a field that an element
  of a `dynamic` block leaves out, and `flatten` of a local with entries that such functions
  build.

### Fixed — a rule for all traffic opened no port

`.denyIngress(…)` and `.denyEgress(…)` did not read the protocol of an AWS rule. One for all
traffic has the ports 0 to 0, so the most open rule possible passed the check:

```hcl
resource "aws_security_group" "web" {
  ingress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1" # all traffic, on every port
    cidr_blocks = ["0.0.0.0/0"] # passed, fails now
  }
}
```

- A protocol of `-1` or `all` now opens every port, whatever the ports say. This holds for
  `.denyIngress` in security groups, `aws_security_group_rule`,
  `aws_vpc_security_group_ingress_rule` and network ACLs, and for `.denyEgress` in the two
  places it reads: the `egress` blocks of a security group and
  `aws_vpc_security_group_egress_rule`. The finding ends in "(all traffic)".
- **Network ACLs are read in order.** The entry with the lowest number decides, so "deny 22,
  deny 3389, then allow all" in one `aws_network_acl` passes. So does the same with a range of
  ports in the last entry, which was flagged before. Between separate `aws_network_acl_rule`
  resources, pluvian says that it could not evaluate this: it cannot tell whether each of them
  is always created.
- The `dynamic "ingress"` blocks of a network ACL are read. They passed unseen.
- The sources of an `aws_security_group_rule` are read when they come from a variable, a local
  or a function. `cidr_blocks = var.allowed` passed, whatever the variable had.

**Before you upgrade:**

- A check can newly fail where all traffic is open to the internet, or where such a variable
  has `0.0.0.0/0` or `::/0` in it. With `.denyEgress(…)`, the usual "allow everything out"
  rule of a security group now fails, as it does open those ports.
- A `dynamic` block of a security group can newly fail if a function gives its list, as in
  `for_each = toset(var.cidrs)`, and the list has an open address. It was "could not evaluate".
- There can be new findings that could not be evaluated. They do not fail a check. One is all
  traffic from a source that is only known later, such as `[aws_vpc.main.cidr_block]` or
  `[module.vpc.vpc_cidr_block]`. Others are an
  `aws_security_group_rule` with `cidr_blocks = each.value.cidr_blocks`, a protocol in a
  variable without a default, and a network ACL with `dynamic` blocks.
- Some violations are now "could not evaluate", and no longer fail a check, as the port may
  not be open:
  - a `dynamic "ingress"` or `dynamic "egress"` block of a security group that may not be
    there, as in `for_each = var.open ? [1] : []` when `open` has no default or is `false`;
  - such a block that is there, with a `for_each` pluvian does not work out. It works out a
    list, set or map that it knows, and `<condition> ? [1] : []` where it knows whether the
    condition holds. It does not work out a `for`, a function such as `compact(…)`,
    `var.on ? var.rules : []`, or a conditional that is in a local, in parentheses or in another
    conditional. Nor does it know a switch of a module if the caller gives a comparison or
    another condition for it, as in `open = var.env != "prod"` or `open = !var.closed`;
  - a rule whose `type`, `action`, `rule_action` or `egress` is not known;
  - a range of ports in a network ACL, after a `deny` that may close the port: one in another
    resource, in a `dynamic` block that may not be there, or with a number, action, protocol,
    port or source that is not known.

### Fixed — conditions and lists that were read wrongly

In `a == "x" || b == "y"`, pluvian took everything from the first quote to the last for one
text. The condition was then decided by a comparison that is not there, and any rule could
pass, or fail, on the wrong value:

```hcl
variable "env" {
  default = "dev"
}

resource "aws_db_instance" "main" {
  # This is false. pluvian read true, and the rule on encryption passed.
  storage_encrypted = var.env != "dev" && var.env != "test" ? true : false
}
```

- Conditions with `&&`, `||`, `!` and parentheses are now read part by part. A part can be a
  switch (`var.on`), or a variable or local compared with a text, a number, `true` or `false`.
  A local that holds such a condition is read too. What pluvian cannot decide in such a
  condition is "could not evaluate", as before: a variable without a default where it matters,
  `>`, a function, or a comparison with a text that has a conditional in it, such as
  `"app-${var.on ? "a" : "b"}"`.
- A quoted reference in a conditional is followed. `var.on ? "${var.cidr}" : "10.0.0.0/8"` was the
  text `${var.cidr}`, in which no rule found `0.0.0.0/0`.
- A condition that starts with a text, in a list that is given to a function, is "could not
  evaluate". `concat(["prod" == var.env ? "0.0.0.0/0" : "10.0.0.0/8"], [])` was one text. So is a
  text with a `%{if …}` in such a list, and one with two conditionals, which was read as one.
- `flatten` takes away every level of lists, as it does in Terraform. It took one, so a rule did
  not find `0.0.0.0/0` in `flatten([[["0.0.0.0/0"]], ["10.0.0.0/8"]])`.
- `.denyValue(…)` passed a value it could not read if there was a `{` in it, as in
  `lookup({ prod = "Owner" }, var.env)`. That is "could not evaluate" now.
- `.denyPlaintextConnectionSecret()` passed `var.use_key ? "" : "S3cret"` if `use_key` had no
  default. A conditional that can give a text which is written in it is "could not evaluate" now.

**Before you upgrade:** a verdict can change either way where a value depends on such a condition.
A check can newly fail. `.environment(…)` rules now see resources whose environment tag depends on
one. Some violations become "could not evaluate", which does not fail a check: where a condition
compares with a text pluvian cannot read, and where a secret has a reference in it and stands in a
conditional, as in `var.on ? "S3cret-${var.id}" : "x"`. The last one is about `.denyLiteral(…)`,
where such a text was "could not evaluate" already outside a conditional, and about
`.denyPlaintextConnectionSecret()`.

### Fixed — a `terraform` path with no Terraform files passed

With `"terraform": "./terraform"` and all the code in `terraform/dev` and `terraform/prod`,
pluvian read nothing and said "✓ passed", unless a rule was about the project as a whole. Like
Terraform, it reads the files directly in a directory, not those in its subfolders. Such a path is
now an error, as one that does not exist already was:

```
✗ no Terraform files in ./terraform
  pluvian reads only the .tf and .tf.json files directly in that folder, not in its subfolders.
  These subfolders have some. In pluvian.json, replace "./terraform" with those you want checked:
    ./terraform/dev
    ./terraform/prod
```

The check ends with exit code 2. In VS Code, the error is on `pluvian.json`.

**Before you upgrade:**

- A check that had nothing to read now stops, also if it found something before, such as a missing
  backend. List the folders that have the code instead:
  `"terraform": ["./terraform/dev", "./terraform/prod"]`.
- If one path of a list has no Terraform files, the whole check stops, also for the other paths.
  Take it out of the list until it has some.
- A new project stops too until it has its first `.tf` file, also right after `pluvian init`.
- The message names ten folders at most. It leaves out `modules`, `node_modules`, folders that
  start with a dot, and what is below a link. In a very large tree it only looks in the nearest
  folders, and says that there may be more.
- For programs that call `check()`: `EngineError` has a new kind, `NoTerraformFiles`.

### Fixed — a rule for ping was "port 22 open"

`.denyIngress(…)` read the ports of a rule whatever its protocol. Ping uses ICMP, which has no
ports, so a rule that only lets ping in could fail the check:

```hcl
resource "google_compute_firewall" "ping" {
  name          = "allow-ping"
  network       = "default"
  source_ranges = ["0.0.0.0/0"]
  allow {
    protocol = "icmp" # was "port 22 open to 0.0.0.0/0", passes now
  }
}
```

In Google Cloud this was every such rule, and in Azure each one with `*` for the ports. In AWS it
was one from 0 to 255, for example: those are a type and a code of ICMP, not ports.

- A rule for a protocol without ports now opens none: ICMP, for IPv4 and IPv6, and the
  protocols of VPNs and tunnels: ESP, AH, GRE and IPIP. Their numbers count too, such as `"1"`
  for ICMP. In AWS this also holds for `.denyEgress(…)`.
- Any other protocol is still read by its ports, also one that is misspelled. UDP is too: the
  CIS benchmark for AWS wants the ports of SSH and RDP closed for UDP as well.

**Before you upgrade:**

- A rule for one of those protocols gives no finding any more: no violation, and no "could not
  evaluate" for a port or a source that is not known.
- In Azure and GCP, a rule for every port is now "could not evaluate" if pluvian does not know its
  protocol, as with `protocol = var.protocol` without a default, or `protocol = lower("TCP")`. It
  was a violation, so a check can stop failing there. If the rule names some of the ports, it is a
  violation as before.
- pluvian cannot see `-var`, `-var-file` or `TF_VAR_…`. If one of these turns a protocol from
  `icmp` into `tcp`, the rule passes now. It was a violation, by accident. The same goes for the
  ports and the direction in the next section.
- In GCP, a finding about a rule with `protocol = "all"` now ends in "(all traffic)".

### Fixed — Azure and Google Cloud rules that are not written out were not read

`.denyIngress(…)` skipped the parts of these rules that a variable, a function or a `dynamic` block
gives. This passed, whatever the variables had:

```hcl
resource "google_compute_firewall" "ssh" {
  name          = "allow-ssh"
  network       = "default"
  source_ranges = var.allowed # passed, also with the default ["0.0.0.0/0"]
  dynamic "allow" {
    for_each = var.ports # passed, also with the default ["22"]
    content {
      protocol = "tcp"
      ports    = [allow.value]
    }
  }
}
```

These rules are now read like those of AWS:

- Google Cloud: the `source_ranges`, `direction` and `ports` of a firewall, and its
  `dynamic "allow"` blocks.
- Azure: the direction, access, ports and sources of an `azurerm_network_security_rule` or a
  `security_rule` block, and the `dynamic "security_rule"` blocks of a group.
- Azure: an empty list no longer hides the other argument, as in `destination_port_ranges = []`
  beside `destination_port_range = "22"`. `Inbound`, `Allow` and `Internet` count in any
  case, and the source `Any` is everyone.

**Before you upgrade:**

- A check can newly fail where a variable, a local, a function or a `dynamic` block opens a port to
  the internet.
- There can be new findings that could not be evaluated. They do not fail a check. They are about
  parts that pluvian does not know: a variable without a default, `each.value.ranges` of a list it
  cannot work out, or a rule without any source or port, as in an override file.
- Some violations are now "could not evaluate", and no longer fail a check:
  - a Google Cloud rule with `ports = var.ports` that is not known. It counted as every port. If
    the ports are known, only those count, so it can pass too;
  - in a module, a source that is decided by a condition of the caller, as in
    `source = var.open ? "*" : "10.0.0.0/8"`.

### Fixed — `terraform.tfvars` was not read

pluvian took the `default` of a variable for its value, also where a file that Terraform loads by
itself sets another one. This passed:

```hcl
# main.tf
variable "allowed" {
  default = ["10.0.0.0/8"]
}
resource "aws_security_group" "web" {
  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = var.allowed
  }
}

# terraform.tfvars
allowed = ["0.0.0.0/0"]
```

It is now "port 22 open to 0.0.0.0/0". For each path under `"terraform"` in `pluvian.json`, pluvian
reads `terraform.tfvars`, `terraform.tfvars.json`, and every `*.auto.tfvars` and
`*.auto.tfvars.json`, in Terraform's order. Their values go to modules through the calls. The VS
Code extension checks again when such a file changes.

**Before you upgrade:**

- Results can change in both directions. A check can newly fail where such a file opens something,
  or turns off encryption. It can stop failing where the file closes what the default leaves open,
  or sets a `count` to 0. Findings that could not be evaluated become a pass or a violation.
- Many projects do not commit `terraform.tfvars`. Then a check on your machine uses its values and
  CI does not, so the two can differ.
- If one of these files cannot be read, the check stops with an error. This happens when it has a
  typing mistake, or when git-crypt has locked it. A link that leads nowhere is left out.
- A secret in such a file is never a violation. `denyLiteral`, `denyPlaintextConnectionSecret` and
  the presets' rules on hardcoded secrets go by the `.tf` files, as before. There are two
  differences. An element of a `for_each`, or a `dynamic` block, that is only there because of such
  a file can be "could not evaluate". And a resource that such a file turns off (`count` is 0) is
  not checked, also not for a secret in its `.tf` file.
- Keys of a `for_each` that come from such a file are now in the output, as in
  `aws_instance.web[a]`.
- `-var`, `-var-file` (as with `prod.tfvars`) and `TF_VAR_…` are still not known to pluvian.
- If a job or a hook only runs when some files change, add these files to its filter:
  `\.tf(vars)?(\.json)?$`.

### Fixed — `"true"` and `"30"` were not read as a bool and a number

Terraform converts a text where it wants a bool or a number, and pluvian did not. So
`publicly_accessible = "true"` passed `denyWhenTrue`, and `backup_retention_period = "30"` was a
violation of `mustBeAtLeast(…, 7)`. It is the same now with and without quotes, for:

- `mustBeTrue`, `mustBeFalse` and `denyWhenTrue`: `"true"`, `"1"`, `"false"` and `"0"`;
- `mustBeAtLeast` and `mustBeAtMost`;
- the ports of an AWS rule. They could not be evaluated;
- `count`: a resource or a module with `"0"` is not there, and a resource with `"2"` is there twice;
- a variable or a local that decides a conditional, as in `var.on ? "a" : "b"` with the default
  `"false"`. That could not be evaluated. Inside a module, it still can't;
- the items of a list, for `listContains` and `listMustInclude`: `22` and `"22"` are the same.

**Before you upgrade:** a check can newly fail where such a text turns something on that a rule
denies, opens a port, or picks a hardcoded secret in a conditional. It can stop failing where
`"true"` or `"30"` is what a rule asks for, or where a `count` is `"0"`.

### Fixed — a secret that depends on `each` or `count.index` passed `denyPlaintextConnectionSecret`

`password = each.value.password` in a `connection` block passed where pluvian does not know what is
in the `for_each`. So did `password = "S3cret-${count.index}"` where it does not know the `count`.
Both can be a text in the code, so they are "could not evaluate" now, as for `denyLiteral`.

Where `each` only says which file or which variable it is, the check still passes, as in
`private_key = file("${each.key}.pem")`. Such a value can still be "could not evaluate" in two cases:

- A module gets it through an argument of its call. There, pluvian only knows that the argument
  depends on `each` or `count.index`.
- There is more in the text, as in `"${file("${each.key}.pem")}${file("ca.pem")}"`.

### Fixed — an `aws_iam_policy_document` was read as safe where pluvian did not understand it

This passed `denyIamWildcard`, because the provider's default for `effect` is `"Allow"` and pluvian
did not know that:

```hcl
data "aws_iam_policy_document" "admin" {
  statement {
    actions   = ["*"]
    resources = ["*"]
  }
}
resource "aws_iam_policy" "admin" {
  policy = data.aws_iam_policy_document.admin.json
}
```

It is a violation now. The rest of such a document is read as Terraform does too, for
`denyIamWildcard`, `denyPublicPrincipal` and `requireSslOnlyPolicy`:

- an `effect`, or a list of actions or principals, that comes from a variable, a local, a function
  that pluvian knows, or an argument of a module. These passed;
- `dynamic` blocks for `statement`, `principals` and `condition`;
- the documents that one is made of: `source_policy_documents`, `override_policy_documents`,
  `source_json` and `override_json`. A statement with the same `sid` replaces the earlier one;
- `minified_json`;
- a document, or an `output`, in an override file (`override.tf`, `*_override.tf`): it changes the
  block as Terraform merges it. One that is written twice, not in an override file, is an error in
  Terraform, and "could not evaluate";
- a policy in JSON or `jsonencode` that a module puts out (`policy = module.x.policy`), also as one
  of these documents. It could not be evaluated;
- an instance of a document with `count` or `for_each`, as `data.aws_iam_policy_document.x[0].json`
  or `x[each.key]`. It could not be evaluated. What a statement takes from `count.index` or `each`
  is not known, and `x[*]`, which can be no document at all, is "could not evaluate" too.

What pluvian cannot work out is "could not evaluate" now, where it passed before. That is so for
a function it does not model (`sort`, `distinct`, `compact`, `formatlist`), an ARN that a module
puts out (`[module.role.arn]`), a `name` or an `id` that is the text of its author, such as that of
an `aws_s3_object`, and a text with a `%{if …}` in it. It still passes where the value can never
be `*`, as with `"s3:${var.action}"` or `aws_iam_role.app.arn`.

Policies in JSON and `jsonencode`, of a resource or of a document, are read as the provider reads
them, too:

- `"*:*"` counts as `"*"`;
- `"aws:SecureTransport" = false` without quotes is what `requireSslOnlyPolicy` asks for, and the
  key can be in small letters;
- a name such as `Statement`, `Effect` or `Action` can be in any case, as `action`. Such a
  statement passed. A name written twice, as `Action` and `action`, or twice the same in one
  object, makes it "could not evaluate": the provider keeps one of them;
- a policy that is `null`, a number or a list is "could not evaluate". It passed, or, for
  `requireSslOnlyPolicy`, was a violation;
- an escape counts as what it stands for: `"\u002a"` is `*`;
- comments in a `jsonencode(...)` are left out. They made the policy "could not evaluate", and the
  `container_definitions` of a task too;
- an expression that only starts with `jsonencode(...)`, such as `jsonencode(a) == "" ? … : …`, is
  "could not evaluate". The first part was read as if it were all of it;
- a name that the policy works out (`(var.k) = …`), or a `%{if …}` that starts in one text and
  ends in another, makes the policy "could not evaluate". So does the text `%%{if …}` or `%%{endif}`,
  which pluvian cannot tell from a `%` before a `%{~ if …}`, and a directive whose expression has
  more than names, numbers, brackets and operators other than `/` and `%`, such as a comment or a
  text.

`denyIamWildcard` no longer quotes the list of a `NotAction` in its message, which could hold the
value of a sensitive variable: it says `Allow with NotAction grants every action that is not in its
list`.

**Before you upgrade:**

- A check can newly fail for a policy that allows every action or everyone. The usual cases are a
  statement without an `effect`, and a list in a variable.
- A check can newly fail on `requireSslOnlyPolicy`, where pluvian could not evaluate the policy
  before: statements that are all in `dynamic` blocks, documents made of others, `minified_json`,
  JSON that a module puts out, and an instance of a document (`x[0]`). It also fails where an
  override file or a later document replaces the statement that denies HTTP.
- A check can stop failing on `requireSslOnlyPolicy`, where the statement that denies HTTP is in a
  `dynamic` block or in another document, or has a variable in it.
- A check can newly fail on `denyPrivilegedContainers`, where the `jsonencode(...)` of the
  `container_definitions` has comments, and on any rule where an argument of a function is written
  with an escape, as in `concat(["\u0030.0.0.0/0"], var.more)`.
- You can see more findings that could not be evaluated. They do not fail a check.
- Still not read: `x[*]` in a list of documents, and an instance of a document behind a
  conditional or in `try(...)`. They are "could not evaluate".

### Fixed — an `Allow` with `NotPrincipal` passed `denyPublicPrincipal`

AWS means `NotPrincipal` for `Deny`, but takes it with `Allow` too. Then it lets in every
principal that is not in its list, anonymous users too, and AWS's own policy check warns of it.
pluvian did not read `NotPrincipal`, or `not_principals` in an `aws_iam_policy_document`, so such a
policy passed. It is a violation now:

```hcl
data "aws_iam_policy_document" "bucket" {
  statement {
    actions   = ["s3:GetObject"]
    resources = ["arn:aws:s3:::reports/*"]
    not_principals {
      type        = "AWS"
      identifiers = ["arn:aws:iam::123456789012:root"]
    }
  }
}
```

The message does not quote the list, which could hold the value of a sensitive variable: `Allow
with NotPrincipal grants access to every principal not in its list (public)`.

A `*` for everyone, by itself or of the type `AWS`, leaves no one, so it passes. These are "could
not evaluate":

- a list that may hold `*`, as `[var.admins]`. An ARN, such as `aws_iam_role.admin.arn`, is never
  `*`;
- a `*` of another type, as `{ Service = "*" }`, and anything of a type that AWS does not have,
  such as `*`, or of a type that is not known, as `{ (var.type) = … }`: what AWS makes of it is
  not known. The provider writes a `not_principals` block of the type `*` for `*` alone as a bare
  `*`, when it is the only one;
- a text by itself other than `*`, as `NotPrincipal = "arn:…"`. AWS takes only `*` there, and
  the provider reads any such text as `*` when it makes a document of others;
- a `NotPrincipal` that is there with no one in it, as `{ AWS = [] }` or `identifiers = []`.

**Before you upgrade:** a check can newly fail on `denyPublicPrincipal` for an `Allow` with
`NotPrincipal`. Of the public modules that pluvian is tested on, some can make one from a
`dynamic "not_principals"` block, but none of the callers there fills it in.

### Fixed — the VS Code extension's store page (extension only)

The extension's page on the Marketplace and Open VSX still said it was an
unpublished placeholder, and that clicking the status bar opens a report (it
runs the check again). It now explains what the extension does, how to start,
what each marker means and both settings.

## 2.5.0

A correctness release: verdicts move in both directions, so read **Migration**
first. The spec DSL gains one modifier, `.couldNotEvaluateWhenLeftOut(reason)`.
Every existing DSL call, the engine API (`check` and the report types) and the
`--format json` `schemaVersion` (1) are unchanged. `cisAws` has one more rule
(145 rules across 8 presets).

### Migration

Check these when you move a pin from 2.4.x:

- **A pin mismatch runs the pinned version** instead of refusing with exit 2
  (the first "Changed" section below). CI that must not reach a registry sets
  `PLUVIAN_NO_REEXEC=1` and keeps the refusal.
- **`pluvian.json` is shape-checked.** An empty `terraform` list checked
  nothing and passed; it is now a `ConfigInvalid` error (exit 2), as are a
  missing or non-string `spec` and a non-string `version`.
- **Waivers that name a rule by its place.** A rule with no `.id()` is
  `rule-<N>`, where `N` counts every rule before it in the spec. `cisAws` has
  a new last rule, so an id-less rule listed after `cisAws` in a spec (a later
  preset's or your own) is now `rule-<N+1>`: update each
  `# pluvian:ignore rule-<N>` that names one. `cisAws`'s old S3 rule, "S3
  buckets must block public ACLs" (`rule-6` when `cisAws` comes first), is
  gone: a waiver naming it now names nothing, and a bucket with no public
  access block is flagged as `s3-public-access-block`. Give a rule of your own
  an `.id()` before you waive it.
- **Findings that can newly fail a build.** Each was a silent pass in 2.4; the
  sections below give the details:
  - cross-resource rules (`denyIfReachable`, `denyIfAssociated`, …) between
    resources in different `.tf` files of one module;
  - a nested module call that reads `each.*`, and a caller's variable inside a
    list or map passed to a module (`cidrs = [var.cidr]`);
  - `denyIfAssociated` (`coreSecurity`'s inline-policy rules) through a
    conditional the `.tf` files decide
    (`user = local.first ? aws_iam_user.a.name : aws_iam_user.b.name`);
  - `mustHaveTags` when a required key is written only in a comment, or only
    inside a string, a heredoc or a nested object of a `merge(…)` argument;
  - a rule of your own on `GcpAttribute.ShieldedNodesEnabled`, which now reads
    the attribute Terraform has, `enable_shielded_nodes`.
- **Findings that stop failing a build.** Six false positives from the
  dogfood review are fixed. An MSSQL server that leaves out
  `minimum_tls_version`, and an indexed call such as
  `password = tolist(["x"])[0]`, are could-not-evaluate (shown, but not a
  failure). A `# pluvian:ignore` in a followed module's file now suppresses.
- **More could-not-evaluate.** `denyLiteral`, the presets' hardcoded-secret
  rules included, passes only a value shown not to be written in the `.tf`
  files; any other value it cannot read is could-not-evaluate where 2.4
  passed it. This adds no violations.
- **Changed text.** The DynamoDB encryption rule and `cisAws`'s S3 public-ACL
  rule have new messages, and the ingress/egress detail names only the ports
  that are open. A tool that matches on message or detail text needs
  updating. Rule ids change only as the waiver note above says.

### Added — `.couldNotEvaluateWhenLeftOut(reason)`

A modifier for the condition right before it, which must be `mustEqual`,
`mustBeOneOf`, `mustBeAtLeast` or `mustBeAtMost`. When the attribute is left
out (or `null`), the rule reports could-not-evaluate, "`<attr>` is left out:
`<reason>`", instead of a violation. Use it when the provider's default
depends on the provider version. The builder refuses it after any other
condition, without a reason, or twice. `cisAzure`'s MSSQL rule now uses it:

```ts
rule()
  .resource(AzureResource.MssqlServer)
  .mustBeOneOf(AzureAttribute.MinimumTlsVersion, SqlTlsVersion.V12)
  .couldNotEvaluateWhenLeftOut(
    'azurerm 3.0+ defaults to 1.2; 2.x allows TLS 1.0',
  )
```

### Changed — a pin mismatch re-runs the pinned version instead of refusing

`pluvian.json`'s `version` is the version that runs. When the engine you launched
differs (CI says `npx @erkos/pluvian@2`, the repo pins `2.4.4`), the CLI now
installs that exact version into a temporary directory (`npm install --prefix
<empty dir> --ignore-scripts …`) and runs it — with the same node and the same
arguments — instead of failing every CI until someone bumps the pin by hand: one
line on stderr, the pinned engine's stdout (`--format json|sarif` stays clean) and
exit code.

It is deliberately not `npx`: `npm exec` prepends the repository's
`node_modules/.bin` (and every ancestor's) to the PATH of what it runs, so a
committed `node` or `sh` would execute inside the gate; and `npx` shares exit 1 with
every npm failure. A failed install is reported as "could not install", never
confused with the engine's own exit 1.

Safety, because the pin is repo content and the result is executed:

- only a strict `x.y.z[-prerelease]` pin is ever handed to npm (no tags, ranges,
  URLs, paths or build metadata), and the installed package must be exactly that
  `@erkos/pluvian@<pin>`; no install scripts run;
- a loop guard (`PLUVIAN_REEXEC_FROM`) stops the child re-execing; the user's
  arguments never touch a shell on any platform (only the fixed `npm install` does,
  on Windows);
- `--prefix` is always an EMPTY temp directory, so a committed
  `node_modules/@erkos/pluvian` can never stand in for the fetch; `npm` is looked up
  on a PATH stripped of repository-controlled entries (`node_modules/.bin`, relative
  or in-repo directories), so a committed `npm` there is never what we run (the
  filter is lexical: a symlinked PATH entry is not followed);
- **trust boundary:** the repository's `.npmrc` is honoured only where the first hop
  already did. When `npx` itself fetched the engine you launched (`npm_command=exec`
  AND the engine sits in npm's `_npx` cache) the file is copied into that empty
  directory (registry, scopes, auth) — protect `.npmrc` like `pluvian.json` and
  `.pluvian/`, as `npx @erkos/pluvian@2` already requires. For an installed engine
  (global, CI image, `npm run`, or launched through `npx` without being fetched)
  the re-run adds no such exposure — it used to refuse on a mismatch: nothing is copied and the
  lowercase `npm_config_*` variables npm exports under `npm run` are dropped (the
  environment outranks the flag). If no registry is reachable that way it refuses as
  before, with a `note:` saying so.

Offline, an unknown version or a non-exact pin → the `VersionMismatch` refusal of
2.4, now with a `note:` line saying why. **`PLUVIAN_NO_REEXEC=1`** (any affirmative
value; for air-gapped CI) → the same refusal with no `note:` line: the run was told
not to re-run. The VS Code extension is unchanged: it notifies and runs
in-process. New: `cli/reexec.ts`, unit tests, and an end-to-end test with a fake
`npm` that plants hostile `node_modules/.bin` entries.

### Changed — `denyLiteral` passes only a value shown not to be written in the `.tf` files

`denyLiteral`, which the presets' hardcoded-secret rules use, passed every value
it could not read, though such a value may be a constant. It now passes a value
only when it is shown not to be written in the `.tf` files:

- a reference to a resource or data source the module declares;
- a root variable with no value (the value comes from outside: a `.tfvars`
  file, `TF_VAR_…`);
- a `var`, `local` or `each.*` whose own value is shown not to be written;
- an expression built only from those.

Any other value it cannot read is could-not-evaluate where 2.4 passed it, and a
literal written in the file is a violation, as before. This adds no violations.
On the 26 dogfood repositories, 3 secret attributes move from pass to
could-not-evaluate, and each one hides a real literal. Known silent passes, all
also in 2.4, are listed in `docs/ROADMAP.md`. For example, `.tf.json` files
are not read, so a variable declared only in one, with a literal default, looks
like a root variable with no value and passes; and a default given by
`optional(…)` in a variable's type is not read.

### Changed — the terminal prints a violation's detail

Under each violation's message, the terminal now prints its detail
(`port 22 open to 0.0.0.0/0`, `missing tags: owner`), shown inert like the
message:

```text
✗ aws_security_group.web  (terraform/main.tf:2)
    SSH and RDP must not be open to the internet
    port 22 open to 0.0.0.0/0
    ↳ CIS AWS Foundations Benchmark v1.4, control 5.2
```

Violations from the outputs, settings and module-call checks now carry their
detail (it was dropped). The ingress/egress detail names the ports each open
rule opens, once each, instead of every port the rule asks about
(`port 22/3389` for a group that opens only 22). Both changes reach
`--format json` and the VS Code extension; SARIF carries no detail and is
unchanged.

### Fixed — `pluvian.json` problems and CI scaffolding

- **`pluvian.json` is shape-checked.** A missing or non-string `spec`, a
  missing/ill-formed `terraform` (a path, a `{ "path", "environment" }` object, or
  a non-empty list of those), or a non-string `version` is now a `ConfigInvalid`
  error naming the field and the type it got (never the value) — it used to escape
  as a raw `TypeError` (`✗ unexpected error`) or, for a non-string `version`, a
  mismatch that could never resolve. An empty `terraform` list is rejected too: it
  checked nothing and passed. Unknown keys stay allowed.
- **What the terminal prints from the repository is inert text.** The findings
  report (resource names, files, module sources, reasons, messages), errors about
  `pluvian.json`, the spec and parse failures, the pin, the `init` output, the
  re-exec `note:` line and the last-resort "unexpected error" all go through one
  sanitizer: terminal control characters (ESC/CSI/OSC, C1, a lone CR), bidi,
  zero-width and invisible tag / variation-selector characters appear as visible
  escapes (`\x1b`, `\u202e`). A hostile repository can no longer clear the
  screen, retitle the window, forge a hyperlink or overwrite earlier lines.
  Multi-line error detail keeps its line breaks and is indented under its message,
  so it cannot start a line of its own. `--format json|sarif` are machine formats
  and are not altered.
- **The version-mismatch error only suggests a command for an exact pin.** The
  copy-paste `run: npx @erkos/pluvian@<pin> check` line was built from whatever
  `version` held (`2.4.3; touch /tmp/x # check` was a runnable shell line). It now
  appears only for an exact `x.y.z[-prerelease]`; anything else says the pin must
  be exact.
- **CI templates and `init` name a major that exists.** The GitHub Actions and
  GitLab templates emitted `npx @erkos/pluvian@1` (there is no 1.x on npm), and
  `init` printed an unversioned `npx @erkos/pluvian check` (= latest). Both now say
  `@2`, from one constant that a test keeps equal to this package's major, and
  `init` links the CI setup page instead of a source path the npm tarball does
  not ship.

### Fixed — cross-resource links between `.tf` files of one module

The association index (`mustHaveAssociated` / `denyIfAssociated`) and the
graph (`denyIfReachable` / `denyIfSharedWith` / `denyIfReachableAttr`) were
keyed by **file** since v1.9.21, on the assumption that a file trace
identifies a module instance. It does not: a Terraform module is a
directory, and the idiomatic layout splits it across `network.tf`,
`storage.tf`, `encryption.tf`… Every link between resources in different
files of one root (or one module call) was lost:

- **False violation:** an S3 bucket in `storage.tf` whose
  `aws_s3_bucket_server_side_encryption_configuration` lives in
  `encryption.tf` failed `mustHaveAssociated`.
- **Silent false pass:** an EFS mount target / DB in `storage.tf` placed in
  a public subnet declared in `network.tf` passed `denyIfReachable` (no
  violation, no could-not-evaluate). `denyIfAssociated` missed inline
  policies in another file the same way.

Both are now keyed by **module instance** — the file trace with its last
`.tf` replaced by that file's directory (`hcl/trace.ts` `moduleInstance`).
The v1.9.21 isolation is preserved: two calls of one module, two roots,
and a root vs a module it calls never link. Verdicts change only for
projects that split a module across files.

Internal: the graph layer moved from `engine/evaluate.ts` to
`engine/graph.ts` (no behavior change). New tests: `hcl/trace.test.ts`,
multi-file cases in `evaluate.crossresource` / `evaluate.graph`, and the
`multi-file` integration fixture (a split root + a split followed module).

### Fixed — `# pluvian:ignore` in a followed module's file now suppresses

Findings inside a followed module carry the trace
`env/prd › modules/sg/main.tf (sg)`, but directives were recorded under the
module file's own path (`modules/sg/main.tf`) and compared with the **first**
trace segment (`env/prd`), so a directive in a module file never matched
anything — including the one the VS Code "insert ignore" Quick Fix writes.

A module file's directives are now recorded **once per call, under that call's
exact trace**, and matched by plain string equality (`cli/ignores.ts`): **one
directive in a module file covers that finding in every call of the module**
(rule-scoped and unscoped forms alike). Directives in root files are
unaffected. Matching deliberately never parses a trace back into a file path:
a module label or `for_each` key is free text and could imitate another file's
trace, letting a finding borrow an unrelated directive — the `ignore-forged`
fixture pins that.

Exact matching is only sound if two different call chains can never print the
same trace, so traces are now **injective**: where `parse.ts` builds one, `%`
and the hop separator `›` are escaped in paths, `()` in the root directory,
and `()[]` in labels / `for_each` keys, plus control characters (C0/C1), bidi
and invisible format marks everywhere (`hcl/trace.ts`) — so a trace carries
nothing a terminal acts on. Ordinary names are untouched: normal traces (and
SARIF) are byte-identical. Adjacent collisions closed the same way:
the default `terraform {}` settings finding of a root directory is stored under
its escaped name, never ending in `.tf` or `)` (a directory called
`modules/sg/main.tf (sg)` or `y.tf` could borrow a module file's / another
root's directive); a root directory and a followed-module instance can
no longer share a scope key (`foo (bar)` vs module `foo` called `bar`); and the
real `for_each` keys `""` / `"?"` are tagged `[]` / `[?]` instead of printing
like "no key". New: `ignore-module`, `ignore-forged`,
`ignore-collide-label|key|dir|root|rootfile` and `scope-collide-root|key` integration
fixtures, `ignores.test.ts` and the `trace escapes` unit tests.

### Fixed — an unresolvable module `for_each` no longer binds `each.key = "?"`

`module "m" { for_each = var.protos }` (no default) is followed once with no
`each.*` bindings — but the module-level expansion still handed the child the
synthetic key `?`, so a rule like `protocol = each.key` saw the literal `?` and
passed silently, with no could-not-evaluate entry, and `protocol = each.value`
crashed the engine with a `TypeError` (resource-level `for_each` already
degraded correctly). The "no concrete key" case is now an explicit flag
(`ForEachElement.unkeyed`), used for both the trace tag and the `each.*`
binding; the child's `each.key` stays unresolved and the finding degrades to
could-not-evaluate. Fixture: `module-each-key-unresolved`.

### Fixed — a module call's `each.*` is its own element, never an enclosing call's

A module call nested inside a `for_each` module resolved its arguments against
the enclosing instance's scope, where the OUTER element was already bound. An
inner call with `for_each = { x = "HTTP", y = "HTTPS" }` and
`proto = each.value`, inside an outer instance whose element was `"HTTPS"`,
gave both inner instances `"HTTPS"`: the plaintext `inner["x"]` passed with no
finding (and an outer `"HTTP"` would have flagged both). Other cases of the
same bug, all fixed:

- a nested call's `each.key` read the outer key; a nested call with an
  unresolvable `for_each` read the outer element instead of degrading;
- an argument that could not be resolved at the call (`"x-${each.value}"`,
  `"db-${count.index}"`) was kept as text and read later inside the child,
  where a resource's own `for_each`/`count` gives `each`/`count` another
  meaning;
- a caller variable inside a list or a map (`cidrs = [var.cidr]`) was read
  later against the CHILD's variable of the same name — `0.0.0.0/0` in the
  caller could be checked as the child's default `10.0.0.0/8`;
- an enclosing call's `each.value.<field>` passed down through a variable was
  lost;
- a resource with an unresolvable `for_each`, and a data source with any
  `for_each` (data sources are not expanded), saw the module call's element.

A call's arguments are now resolved where they are written (`hcl/call-args.ts`):
`each.*` in an argument is this call's element; the caller's `var`/`local`
references resolve in the caller's scope, inside lists and maps too; and an
argument that still depends on `each.*` or `count.index` and cannot be worked
out is an unknown (could-not-evaluate), never text read later. A block with its
own `for_each` inside the module binds its own element, or none when it cannot
be expanded. Still open: an argument that combines caller variables in an
expression that does not work out to a plain value or list
(`merge(var.tags, { … })`) is still read in the child's scope, as before
(`docs/ROADMAP.md`). Fixture: `module-nested-for-each`.

### Fixed — a literal-name association no longer crosses module instances or roots

`bucket = "data"` links an SSE configuration to `aws_s3_bucket.data` by name. The
lookup was project-wide, so a `for_each` instance with no SSE passed because a
sibling instance had one, and a prod bucket passed on a dev root's SSE. A literal
link now counts only inside the parent's own module instance. A match found only in
another instance or root is ambiguous — every instance has a resource with that
label, and the literal names a cloud resource, not an instance — so it is reported
as could-not-evaluate (`mustHaveAssociated` and `denyIfAssociated` alike), never a
pass and never a new violation. Fixture: `module-for-each-literal-sse`.

### Fixed — the VS Code extension keeps its diagnostics when a file does not parse

One half-typed `.tf` made the whole check fail, and the extension answered by
clearing every diagnostic in the workspace and raising an error popup on every
save (and every startup). Now a check that cannot run leaves the last successful
findings on screen, puts an **Error on the file to fix** (the `.tf` at the line
and column HCL reports; `pluvian.json` or the spec file for those failures), shows
`⚠ n` on a warning-coloured status bar with the reason in the tooltip, and only
raises a popup for a check you ran yourself (`pluvian: Check Project`). The error
carries its own source (`pluvian (check failed)`), so the ignore Quick Fix never
offers to "ignore" a syntax error. Each project keeps its own state: one failing
project does not touch the others. The popup has fixed wording (a VS Code
notification renders `[text](command:…)` as a clickable link, and a file name or
a `pluvian.json` `"version"` can spell one — the pin-mismatch notice now quotes the
pin only when it is a plain version), repository text elsewhere is shown inert and
bounded (terminal/bidi controls escaped, a 2 MB one-line parse error cut), the
ignore Quick Fix is withheld in a project whose check is failing (its findings
predate the edit), a save made while a check runs queues one more run instead of
being dropped, and a missing spec file is marked on `pluvian.json`.

Also in the extension: a finding inside a followed module whose directory name
contains `%` or `›` now squiggles the real file (the engine escapes both in
traces; the extension decodes them back), and the trace's label is stripped with
plain string operations instead of a regex that took 23 s on a 160k-space hop.
The "no `pluvian.json` here" message suggests `npx @erkos/pluvian@2 init` (the
bundled engine's major), never an unversioned `npx`.

### Fixed — the false positives the dogfood review found

The 2.5.0 dogfood run (`coreSecurity` plus the cloud's CIS preset on 26 public
Terraform repositories, 344 roots) classified every violation. These false
positives are fixed:

- **`cisAws` S3 public ACLs.** "S3 buckets must block public ACLs" checked
  `block_public_acls` on `aws_s3_bucket`, which never has it, so every bucket
  failed. Two rules replace it: `s3-block-public-acls` checks the attribute on
  `aws_s3_bucket_public_access_block`, in the old rule's place, and
  `s3-public-access-block` (new, last in `cisAws`) requires each bucket to
  have an access block. A bucket with none still fails.
- **Encrypted state backend** (`encrypted-state`): the `gcs`, `azurerm` and
  `remote` backends pass, since they always encrypt state. Only the `s3`
  backend's `encrypt` was read.
- **Secret-looking variables must be marked sensitive:** a name ending in
  `_version` (a write-only argument's version counter,
  `secret_string_wo_version`) or `_special` (a set of characters,
  `random_password_override_special`) is not taken for a secret; an
  `ephemeral = true` variable passes; and the finding names the word that
  matched and how to waive this rule only.
- **Left out is the safe default** for the container registry admin user
  (`cisAzure`) and GKE legacy ABAC (`cisGcp`): both rules are now
  `denyWhenTrue`, so leaving the attribute out passes. It is off by default
  in every provider version.
- **`GcpAttribute.ShieldedNodesEnabled`** read `shielded_nodes.enabled`,
  which no resource has; it now reads `enable_shielded_nodes`.
- **A link through a conditional.** `mustHaveAssociated` missed a link
  written through a conditional
  (`repository = var.create ? aws_ecr_repository.this[0].name : var.repo`). A
  plain true/false condition that the `.tf` files decide (a local, a module
  variable's default, or a value written in the module call) now picks the
  link. A comparison, or a root variable (a `.tfvars` file can override its
  default), leaves it undecided: could-not-evaluate, never a pass or a
  violation. `denyIfAssociated` follows the same links, so a decided link is
  a violation where 2.4 passed.

Also: the DynamoDB rule's message says what it checks, "DynamoDB tables must
use a KMS key for encryption at rest" (a table is always encrypted, with an
AWS-owned key by default).

### Fixed — reading function calls and tag maps

- **A call followed by more text is not the call.** `tolist(["x"])[0]` was
  read as the list `["x"]`. A value that is a call with anything after it is
  now unresolved, so `password = tolist(["x"])[0]` is could-not-evaluate
  where 2.4 flagged it.
- **A call's arguments are read past strings, templates, heredocs and
  comments.** A parenthesis inside one no longer cuts the call short
  (`merge({ Note = ":)" }, …)` resolves), and a key written only in a comment
  inside the object (`# cost_center = "c"`) no longer counts as a tag: the
  resource is missing `cost_center` (2.4 passed it).
- **`merge(…)` reads an object argument's own keys.** The key fallback read
  key-like text anywhere in the object, so
  `{ Name = var.name, note = "cost_center = 1" }` counted `cost_center` as set
  (a silent pass). It now reads only the keys at the start of the object's own
  entries, and a quoted key (`"cost_center" = var.cc`), which 2.4 missed, is
  read. A key it cannot read (a template, a reference, a `for` expression)
  makes the set incomplete: a required tag that key could be is
  could-not-evaluate, not missing. The known text of a template key still
  bounds it: `"kubernetes.io/cluster/${var.name}"` can never be
  `cost_center`, so a missing `cost_center` is still a violation.

### Docs and packaging

- The VSIX carries the MIT `LICENSE`.
- The README counts are generated and checked by `npm run check-docs` (1,100+
  recognized resource types, not "~3,200"), and "0 false positives across
  35+ real-world module repos" is replaced by the measured dogfood numbers and
  the method. Both reach the npm page with this release.
- A `# pluvian:ignore` directive goes on its own line directly above the block
  it waives, or at the end of the block's first line. The tutorial and the
  "handle exceptions" how-to showed it inside the block, where it waives the
  next block in the file instead and leaves the intended one flagged.

## 2.4.4

**Docs: brand-led README.** The package README (and the repo's) now opens
with the `/pluvian` wordmark — Red Hat Display Bold glyph paths in teal,
the same stance as erkos.dev — plus the site tagline, npm/VS Code/Open
VSX/CI/MIT badges, and the erkos ecosystem line. No functional changes.

## 2.4.3

**Extension: icon `/p` enlarged.** The mark now fills 64% of the icon
height (was ~48%) — reads clearly at the 16px tab size. Also in this
release: the icon generator is committed as
`packages/vscode/scripts/icon.mjs` (glyph-path pipeline, immune to the
opentype.js rounding-cache NaN), replacing the previously stale
text-based `icon.svg`. No functional changes.

## 2.4.2

**Extension: icon glyph fix — real Red Hat Display paths.** The 2.4.1 icon
PNG was rendered through an SVG `<text>` element, and the rasterizer's font
fallback silently replaced Red Hat Display with a system font (and got the
`/` and `p` baseline wrong). The icon is now generated by extracting the
actual glyph paths from the Red Hat Display Bold TTF with opentype.js and
rasterizing those — no font dependency anywhere in the pipeline, `/p`
rendered as one string so kerning and baseline come from the font itself.
`icon-paths.svg` (the extracted-path source) is committed alongside the
PNG for future regeneration. No functional changes.

## 2.4.1

**Extension: brand identity — `/p` icon + first Open VSX release.**

The extension now ships a brand icon: `/p` in teal (the product marker) on
dark, rendered in Red Hat Display 700. The same icon serves both the VS Code
Marketplace and Open VSX (both read the `icon` field from the VSIX manifest).
Also in this release: the extension is now published to **Open VSX**
(`open-vsx.org`), covering Cursor, Windsurf, and VSCodium users. No functional
changes to the engine or extension behavior.

## 2.4.0

**Extension: the ignore Quick Fix (spec 11 P2 complete).** On any pluvian
finding, `Cmd+.` / the 💡 menu now offers **"pluvian: ignore '<ruleId>' on
this block"** — it inserts a rule-scoped directive directly above the
resource block:

```hcl
# pluvian:ignore no-open-ssh: <reason>
resource "aws_security_group" "open_ssh" {
```

The Quick Fix always emits the rule-scoped form (never the
suppress-everything one), matches the block's indentation, and ships the
reason as a placeholder the human must fill before the next save — an
ignore is a decision with a justification, not a dismiss button. The
engine honors it on the next check; editor and CI agree by construction.
With this, spec 11's P2 is complete (visibility toggles in P1,
multi-root/nested discovery in 2.3.0). Engine, CLI, and verdicts
unchanged.

## 2.3.0

**Extension: multi-root + nested project discovery (spec 11 P2).** The
extension now finds pluvian projects in two layouts: each workspace folder
that is itself a project (multi-root workspaces), and pluvian projects
nested under an opened parent folder — the "I opened the folder that
contains my projects" case. Each project checks independently (isolated
`var`/`local` scope, exactly like the CLI's multiple roots) with findings
aggregated in one Problems panel, one status bar, and a per-project report
in the output channel. Activation now also fires for nested configs
(`workspaceContains:**/pluvian.json`); one project failing operationally no
longer blanks the others' diagnostics. Discovery is a pure, unit-tested
module with depth/dir bounds (`node_modules` and friends never scanned).
Dormant message updated accordingly. Engine, CLI, and verdicts unchanged.

## 2.2.4

**Extension-only: Marketplace builds now ship the engine.** The 2.2.2 and
2.2.3 Marketplace VSIXs were uploaded without `node_modules` — `vsce
publish --no-dependencies` excludes it entirely (it assumes a
self-contained bundle), so the extension crashed on activation with
`Cannot find module '@erkos/pluvian'` and every command surfaced as
"command not found". Publishing now uploads the exact smoke-tested VSIX
via `vsce publish --packagePath`. Engine, CLI, and verdicts unchanged.

## 2.2.3

**Extension-only: dormant workspaces get guidance, not a raw error.**
First user-found extension bug (dogfooding works): VS Code renders
statically contributed commands in the palette even when the extension
never activated for the workspace — so running _pluvian: Check Project_ in
a folder without `pluvian.json` (or a parent folder of pluvian projects)
surfaced VS Code's raw "command not found". The command is now always
registered; when dormant it explains how to wake the extension instead.
Engine, CLI, and verdicts unchanged.

## 2.2.2

**First VS Code extension release.** The engine now ships a second face:
**`erkos.pluvian-vscode`** on the Visual Studio Marketplace — in-editor
diagnostics from the exact same `check()` the CLI runs (dormant without a
`pluvian.json`; squiggles on `.tf` save; pin mismatch notifies and runs).
Versioned in lockstep with the engine, cut from the same tag, gated by the
same CI. The VSIX bundles the engine as a staged closure (jiti + hcl2json
WASM as real files — no user-side Node/npm), and every release smoke-tests
the bundled engine against the demo project before upload.

Also in this release: November audit clears (8 fixable moderates via
`npm audit fix`), dependency refreshes, and the Marketplace publish
pipeline itself (`publish-extension` job, org-scoped `VSCE_PAT` — verified
compatible ahead of the 2027-01 global-PAT deprecation).

## 2.2.1

**Docs-only: corrected README on npm.** The 30-second-demo and Quick Start
commands read `check ./terraform/` — but the CLI's positional argument is
the **project root** (the directory containing `pluvian.json`), so that
command failed with "pluvian config not found". The correct no-arg form
(`npx @erkos/pluvian@2 check`, run from inside the project) now ships in
the tarball README. No code changes; the engine is identical to 2.2.0.

## 2.2.0

**Failure-track hardening (public API grows).** Operational failures now
always ride the `Result` failure track — no raw exceptions escape the
engine. Follow-up to the railway-oriented-architecture review.

### Added

- New `EngineError` variant `ConfigInvalid { path, detail }` — a malformed
  or unreadable `pluvian.json` (bad JSON, permission error, race) is a
  typed error with a clean message instead of a raw `SyntaxError` with a
  stack trace. Consumers doing exhaustive `switch` on `EngineError` get a
  compile error until they handle it — by design.
- `readEngineConfig` has direct unit coverage for the first time (both
  candidate paths, precedence, malformed JSON, unreadable file).

### Fixed

- An unreadable `.tf` file mid-scan (deleted between discovery and read,
  permission error) now maps to `ParseFailed` instead of crashing the run.
- In the VS Code extension, both failure modes previously surfaced as a
  silent unhandled rejection (status bar stuck); both now render a proper
  message.

### Unchanged

- Verdicts, rule catalog, presets, and CLI behavior are untouched. Dev
  toolchain majors landed since 2.1.0 (vitest 5, Stryker 10, Node 26 CI)
  have no runtime footprint in the published package.

## 2.1.0

**Public engine API.** `check` (and its report/finding types) is now exported
from the package index, so embedders run the exact engine the CLI runs —
in-process, identical verdicts. First consumer: the pluvian VS Code extension
(in-editor diagnostics from the same `check()` the pipeline uses).

### Added

- `check(projectRoot, engineVersion, opts?)` exported from the package index,
  with `CheckReport`, `Violation`, `Unevaluable`, `EngineError`,
  `RuleValidationError`, and `Result` types.
- `readEngineConfig` + `EngineConfig` / `LoadedConfig` / `TerraformRoot`
  exported (embedders read the `pluvian.json` pin themselves).
- New `opts.enforcePin` (default `true`): `false` runs the check even when
  `pluvian.json` pins a different `version` — for surfaces that surface the
  mismatch to the user instead of refusing (the extension notifies and runs;
  the CLI/CI keep refusing).
- `./package.json` subpath export (embedders read the bundled engine version
  for the pin comparison).

### Unchanged

- CLI behavior, verdicts, rule catalog, presets, and outputs are untouched —
  this release only widens the public API surface.

## 2.0.0

**Rebrand: dotzen → pluvian.** Same engine, same verdicts, same discipline —
new name. pluvian (from _Pluvianus aegyptius_, Herodotus's crocodile bird —
the bird that cleans the beast's teeth) is the first tool under the
**erkos** umbrella. The engine, rules, presets, and outputs are unchanged;
only names changed. Migration below.

### Breaking changes (all name-bearing surfaces)

- **Package**: `@dotzen/dotzen` → **`@erkos/pluvian`**. The old package is
  deprecated; install/command invocations change:
  `npx @erkos/pluvian@2 check ./terraform/`.
- **Binary**: `dotzen` → `pluvian` (`pluvian check`, `pluvian init`).
- **Contract files**: `dotzen.json` → **`pluvian.json`**; `.zen/spec.ts` →
  **`.pluvian/spec.ts`** (update the `"spec"` path inside the config).
- **Ignore directive**: `# dotzen:ignore` → **`# pluvian:ignore`** — old
  directives stop matching, so previously-suppressed findings re-fire (the
  loud, safe direction: rename them when you upgrade).
- **CI env vars**: `DOTZEN_REQUIRES_APPROVAL` → `PLUVIAN_REQUIRES_APPROVAL`;
  `DOTZEN_ENV_FILE` → `PLUVIAN_ENV_FILE`; default dotenv artifact
  `dotzen.env` → `pluvian.env` (and SARIF upload file `pluvian.sarif`).
- **Stable ruleIds**: `dotzen.module-following` → `pluvian.module-following`;
  `dotzen.ungoverned` → `pluvian.ungoverned` (SARIF filters keyed on these
  must be updated).
- **SARIF**: `tool.driver.name` is now `@erkos/pluvian`.

### Migration checklist

1. `npx @erkos/pluvian@2 init` in a fresh clone, or manually: rename
   `dotzen.json` → `pluvian.json`, `.zen/` → `.pluvian/`, and fix the
   `"spec"` path inside the config.
2. In your spec, the import is `from '@erkos/pluvian'` (the engine resolves
   it to itself — still no local install needed to run).
3. Update CI: `npx @erkos/pluvian@2 check`, env-var renames, dotenv/SARIF
   artifact names.
4. Rename `# dotzen:ignore` directives in your `.tf` files.
5. Spec DSL API is otherwise unchanged — `rule()`, presets, conditions, and
   effects are identical to 1.9.37.

### No engine change · 144 rules across 8 presets

816 unit + 40 integration green post-rename; zero behavior differences.

## 1.9.37

Docs — **no engine change.** Fixes a Quick Start ordering bug on the npm README.

### Fixed — Quick Start order (init before check)

The Quick Start listed `check` (step 1) before `init` (step 2), but `check` is
spec-driven and errors with no `.zen/spec.ts`. Reordered to the logical flow:
**init** (creates the spec + version-pinned `dotzen.json`) → **edit** →
**check** → **CI**. Folded the version-pinning note into step 1 (init already
pins) and dropped the redundant standalone "pin the version" step.

### No spec DSL API changes · no rule changes · 144 rules across 8 presets

Consumers need not change anything. 816 unit + 40 integration, 0 regressions.

## 1.9.36

Feature — **`dotzen init --profile` / `--presets`**. The scaffold now generates a
ready-to-go spec from the curated profiles and/or à-la-carte presets, instead of
a hand-written sample to edit.

### Added — `init` flags

- `--profile startup|enterprise|regulated` — a curated bundle (presets + bespoke
  rules: ownership tags, prod `prevent_destroy` approval gate, data residency).
- `--presets coreSecurity,cisAws,...` — à la carte, any of the 8 packs
  (`coreSecurity`, `cisAws`, `cisAzure`, `cisGcp`, `pciDss`, `soc2`,
  `nist80053`, `dataProtection`).
- They **compose**: `--profile enterprise --presets pciDss` = the enterprise
  bundle + PCI. The union is **deduped** (duplicate rule IDs are a load error,
  so a preset is never double-spread). Invalid names error cleanly.

```bash
npx @dotzen/dotzen@1 init                       # default: [...coreSecurity]
npx @dotzen/dotzen@1 init --profile enterprise  # curated bundle
npx @dotzen/dotzen@1 init --presets coreSecurity,cisAws,pciDss
```

### Changed — default `init` output; examples are generated

- `dotzen init` with no flags now writes `[...coreSecurity]` (the real
  secure-by-default baseline) instead of the old hand-written 12-rule sample.
  The sample's educational rule catalog is retired in favor of the actual
  baseline spread — find rule patterns in `docs/` + `examples/`.
- `examples/{startup,enterprise,regulated}/.zen/spec.ts` are now **generated**
  from a single profiles-data module (`src/cli/profiles.ts`) via
  `npm run gen-examples` — the `init` output and the example templates can no
  longer drift apart.

### No spec DSL API changes · 144 rules across 8 presets

No new condition kinds or builder methods. Consumers need not change existing
specs. 816 unit + 40 integration, 0 regressions.

## 1.9.35

Docs — **no engine change.** Fixes the README links on npmjs.com.

### Fixed — README links on npm

Relative links (`./examples/`, `./docs/...`) resolve on GitHub but 404 on
npmjs.com (no repo context). Converted all 12 to absolute GitHub URLs (files
→ `blob/main`, dirs → `tree/main`) so they work on both surfaces. With 1.9.34
(ASCII diagrams) this completes the npm README audit (mermaid / relative
links / raw HTML all clear).

### No spec DSL API changes · no rule changes · 144 rules across 8 presets

Consumers need not change anything. 801 unit + 40 integration, 0 regressions.

## 1.9.34

Docs — **no engine change.** Fixes the README diagrams on npmjs.com.

### Fixed — README diagrams on npm

npmjs.com renders README as plain markdown and doesn't execute mermaid (GitHub
does), so the three mermaid diagrams showed as raw code fences on npm. Replaced
all three with ASCII art that renders identically on npm, GitHub, plain text,
and offline — consistent with dotzen's zero-dependency ethos. (1.9.33 shipped
the rewritten README with mermaid; this corrects it for the npm surface.)

### No spec DSL API changes · no rule changes · 144 rules across 8 presets

Consumers need not change anything. 801 unit + 40 integration, 0 regressions.

## 1.9.33

Docs/packaging — **no engine change.** Refreshes npm's README (which had
diverged from the repo) and brings the project docs in line with current reality
ahead of launch.

### Fixed — npm README sync

npm was publishing a stale, divergent `packages/cli/README.md` (npm reads the
package-local README, not the repo root). Added a `prepack` script that syncs
the root README into the package on every `npm pack`/`publish`, so npmjs.com now
shows the current README. (A symlink wouldn't work — npm pack excludes symlink
targets outside the package dir.)

### Changed — launch README rewrite

Rewrote the README: accurate state (was "v0 / ~200 tests / not yet published" —
actually v1.9.x, 801 tests, published with provenance); the AI-generated-
Terraform problem + the static-analysis insight; a 30-second demo; positioning
vs OPA/Sentinel/Checkov/tfsec; Mermaid diagrams (the parse→evaluate pipeline and
the graph reachability chain); a "where dotzen fits" defense-in-depth layering.
Lead with **fail-fast in the AI agent's own loop**. Install commands use a
major-pin (`@1`) — `dotzen.json` remains the exact enforcement pin.

### Changed — doc refresh

- `docs/specs/02-spec-dsl.md` documents the v1.9.26–29 graph conditions
  (`denyIfReachable` / `denyIfSharedWith` / `denyIfReachableAttr`), which were
  missing.
- `docs/specs/10-graph-layer.md` `Proposed` → `Implemented`; reflects the
  shipped edge types, conditional edges, list traversal, path detail, and Azure
  rule.
- `docs/specs/07-development-workflow.md` CI example: Node 20 → 24, actions
  v4 → v5; dropped the stale Windows/macOS matrix (`ci.yml` is Linux-only; the
  engine is cross-platform via pure-JS + the WASM parser).
- `CLAUDE.md` orientation: gate is `.github/workflows/ci.yml` (not
  `.gitlab-ci.yml`); reframed the "v0 vertical slice" to shipped v1.9.x.
- `docs/specs/01-product-overview.md` target users reframed as two entry ramps
  (bottom-up dev via the agent loop; top-down architect + platform).

### No spec DSL API changes · no rule changes · 144 rules across 8 presets

Consumers need not change anything. 801 unit + 40 integration, 0 regressions.

## 1.9.32

Feature — **round-13 vocabulary expansion** (dogfood round 12 follow-up).
Collapses the `ungoverned` noise surfaced by the broader 9-repo round, all
names observed-in-the-wild on real module `.tf` (inherently verified — no
provider-source clone needed).

### Added — recognized vocabulary (auto-collapses ungoverned)

- **AWS resources:** `aws_eks_access_entry`, `aws_eks_access_policy_association`,
  `aws_autoscaling_traffic_source_attachment`, `aws_db_option_group`.
- **AWS read-only data sources → `DataResource`:** `aws_eks_addon_version`,
  `aws_eks_cluster_versions`, `aws_ec2_instance_type`, `aws_iam_session_context`.
- **`UTILITY_TYPES`:** `tls_certificate` data source (TLS provider, not cloud IaC).
- **GCP resources:** `google_compute_subnetwork_iam_member`,
  `google_project_default_service_accounts`, `google_resource_manager_lien`,
  `google_tags_tag_binding`, `google_project_service_identity`,
  `google_service_usage_consumer_quota_override`, `google_project_usage_export_bucket`.

**Heads-up for consumers:** repos using these types will see fewer `ungoverned`
entries. On the round-12 modules this drove eks / autoscaling / cloudposse-rds
ungoverned → 0 and terraform-google-project-factory 12 → 7 (the remainder are
deeper-niche types — diminishing returns). No new violations or could-not-evaluate
findings.

### No spec DSL API changes

No new condition kinds or builder methods. 144 rules across 8 presets unchanged;
consumers need not change anything.

### Tests

801 unit + 40 integration, 0 regressions. Dogfood rounds 11 + 12: 18 distinct
real-world module repos across 3 clouds, 0 false positives on v1.9.30–31.

## 1.9.31

Feature — **dogfood-round-11 follow-ups**: a precision fix that converts
honest gaps to definite verdicts on a flagship module, plus the round-12
vocabulary that collapses the last `ungoverned` noise surfaced by the round.

### Changed — bare resource-attr `member` ref now a definite PASS

`denyValue` now returns a definite **PASS** (was could-not-evaluate) for a GCP
IAM `member` set to a bare `google_service_account.<name>[<idx>].member` /
`.email` / `.name` reference. The provider type-system guarantees these resolve
to a service-account identifier, which can never equal a bare public-principal
scalar (`allUsers` / `allAuthenticatedUsers`). New
`denyValueExcludedByResourceAttr` is the bare-ref analog of the v1.7
literal-prefix rule (`denyValueExcludedByLiteral`).

**Heads-up for consumers:** configs using the `member = google_service_account.x[0].member`
pattern (common in GKE / service-account modules) will see fewer
`couldNotEvaluate` findings where they previously degraded honestly — these now
resolve to PASS. No new violations. On the `terraform-google-kubernetes-engine`
module this dropped CNE from 15 → 3. Conservative guard: stays CNE if a denylist
scalar could itself be a service-account identifier (`serviceAccount:` prefix or
an `@`-email), and is scoped to `google_service_account.*` only.

### Added — round-12 recognized vocabulary (dogfood round 11)

Names taken straight from real module `.tf` (observed-in-the-wild, so
inherently verified — no provider-source clone needed). Added to the resource
enums (`KNOWN_TYPES` derives from them → auto-collapses `ungoverned`):

- `aws_vpc_security_group_rules_exclusive`, `aws_vpc_security_group_vpc_association`
- `azurerm_monitor_data_collection_rule(+_association)`
- `google_service_networking_connection`

Plus `kubernetes_config_map_v1_data` (+ non-v1 sibling) → `UTILITY_TYPES`
(kubernetes provider, not cloud IaC — silently skipped, not surfaced).

**Heads-up for consumers:** repos using these types will see fewer `ungoverned`
entries (coverage-telemetry improvement — no new violations).

### No spec DSL API changes

No new condition kinds, no new builder methods. 144 rules across 8 presets
unchanged; consumers need not change anything.

### Tests

800 unit + 40 integration, 0 regressions. Dogfood round 11 (9 repos, 3 clouds)
confirmed 0 false positives on v1.9.30; these follow-ups dropped GKE CNE 15→3
and cleared the round's remaining ungoverned noise.

## 1.9.30

Feature — **org-profile example specs + round-11 vocabulary expansion**.
Adoption-focused: a copy-paste starting point for every org maturity level,
plus the last round of recognized-but-not-governed AWS vocabulary.

### Added — org-profile example specs

Three standalone `.zen/spec.ts` templates under a new top-level `examples/`
directory, so consumers copy the closest fit instead of authoring from scratch:

- **`examples/startup/`** — `coreSecurity` + one ownership tag (warn). Lean
  secure-by-default baseline.
- **`examples/enterprise/`** — multi-cloud CIS (`cisAws` + `cisAzure` +
  `cisGcp`) + ownership tags (block) + a production `prevent_destroy`
  approval gate (`RequireApproval` → security + SRE sign-off on stateful
  prod resources that lack it).
- **`examples/regulated/`** — the full compliance stack (`pciDss` + `soc2` +
  `nist80053` + `dataProtection`) + GDPR-style data residency
  (`denyNonApprovedRegion`).

Each is a **standalone spec** (copy one, don't stack two — duplicate rule IDs
are a load error, so an exported profile const embedding presets would collide
if a consumer also spread the underlying pack). An `examples/README.md`
documents the profiles, the composition pattern, and the customization points
(org tag keys, approved regions, approvers). A loader test
(`src/spec/examples.test.ts`) loads each via the **real jiti spec loader** +
validates every rule, so the templates track the DSL.

### Added — round-11 AWS vocabulary (recognized, not yet rule-bearing)

Ten AWS resource types verified against the provider Go `ResourcesMap`
(`hashicorp/terraform-provider-aws` per-service `service_package_gen.go`
`TypeName` registrations + `@SDKResource`/`@FrameworkResource` annotations —
the v1.x Azure-audit method; web fetch was unusable since the provider docs
went registry-JS-only). Added to `AwsResource`; since `KNOWN_TYPES` is derived
from the enum, they auto-collapse `ungoverned` noise on repos that use them:

- `aws_elasticache_global_replication_group`, `aws_elasticache_serverless_cache`
- `aws_opensearch_package_association`, `aws_opensearch_vpc_endpoint`
- OpenSearch Serverless: `aws_opensearchserverless_collection` /
  `_security_policy` / `_security_config` / `_access_policy` /
  `_lifecycle_policy` / `_vpc_endpoint`

**Heads-up for consumers:** repos using these types will see fewer
`ungoverned` entries (a coverage-telemetry improvement — no new violations or
could-not-evaluate findings).

### No spec DSL API changes

No new condition kinds, no new builder methods. The new resource types are
available as enum values a spec author could target, but no shipped rule uses
them yet. Consumers need not change anything. 144 rules across 8 presets
unchanged.

### Tests

794 unit + 40 integration, 0 regressions.

## 1.9.29

Feature — **graph-layer hardening + the first Azure graph rule**. Closes the
three open graph-layer gaps from ROADMAP (the NAT false positive, the
unresolved-chain false negative, and missing path detail) and ships the
canonical cross-cloud topology control (Azure VM → NIC → public IP).

### Fixed — NAT `subnet_id` false positive (resource-type-aware edges)

`subnet_id` on an `aws_nat_gateway` was classified as `routing` (it IS a
routing attr name), but semantically it's a **deployment ref** — the NAT is
deployed in a public subnet (it needs a public IP), but transit traffic does
not follow the NAT's deployment subnet; it routes TO the NAT via route tables.
This created a false chain: `private_DB → … → NAT → public_subnet → … → IGW`.

`classifyEdge(attr, resourceType)` now consults a `STRUCTURAL_REF_BY_TYPE`
override map (`aws_nat_gateway.subnet_id` → structural). A private DB egressing
via a NAT deployed in a public subnet no longer false-violates.
`aws_db_instance.subnet_id` stays `routing` (the governed case). The override
map is extensible for future per-type refinements.

### Changed — could-not-evaluate for unresolved graph chains

Previously, an unresolved graph edge (`subnet_id = var.x`, no default) produced
**no edge** → `denyIfReachable` returned a definite **pass** (a false negative).
`ReachResult` now carries a `conditional` flag. The graph records opaque
var/local refs on typed attrs (routing/security/encryption); if a definite BFS
misses the target but traversed a node carrying an opaque edge of a type the
query follows, the result is **could-not-evaluate** (never a false pass).

**Heads-up for consumers:** configs with partially-unresolvable routing/security
chains will now surface `couldNotEvaluate` findings where they previously
passed silently. This is the honest outcome (doc 10 §degradation) — the
discipline of "never a guess, never a false verdict" extended to the graph
layer. Fully-resolved chains are unaffected; the conditional flag is
edge-type-scoped (an opaque security edge does not trigger a routing query).

### Added — violation path detail for all graph conditions

`denyIfSharedWith` and `denyIfReachableAttr` violations now include the
reference chain (previously only `denyIfReachable` did). New
`sharedWithPath` (the two-edge SG-bridge `DB → SG ← LB`) and
`reachableAttrPath` render the chain in the finding detail.

### Added — list-valued reference edges

`buildGraph` now scans `res.lists`, not just scalar attributes. Real Terraform
routes multi-value refs through lists (`vpc_security_group_ids = [...]`,
`network_interface_ids = [...]`); these previously created **no graph edge**.
List items now create real edges, and an opaque whole-list (`= var.sgs`)
degrades to could-not-evaluate. This also makes the existing SG-shared rule
(`no-sg-shared-lb-db`) fire on real `.tf` configs — it previously only worked
on hand-modeled scalar refs.

**Heads-up for consumers:** AWS configs that share a security group between a
DB and a load balancer via list-valued refs will now surface the SG-bridging
finding (previously silently missed). This is the rule working as intended.

### Added — more routing attributes

Route-table targets + cross-cloud reachability edges added to `ROUTING_ATTRS`:
`carrier_gateway_id`, `local_gateway_id`, `core_network_id` (AWS route targets),
and `network_interface_ids` + `public_ip_address_id` (the Azure VM→NIC→PublicIP
chain). Deferred `peer_vpc_id` / `customer_gateway_id` / `vpn_gateway_id` —
they are connection/attachment identifiers, not route-table targets (peering
reachability is already covered via the `vpc_peering_connection_id` route
target).

### Added — Azure graph rule

`no-vm-public-ip-reachable` (`cisAzure`, **warn**): a virtual machine that
reaches a public IP through its NIC
(`network_interface_ids → ip_configuration.public_ip_address_id → public_ip`).
Internet-facing VMs are legitimate for bastions/jumpboxes, so this is a WARN
(visibility for review), not a block. This is the Azure analog of "no DB in a
public subnet" and the first cross-cloud demonstration of the graph layer.
**144 rules** across 8 presets.

### No spec DSL API changes

No new condition kinds, no new builder methods, no new exposed enums. The
`conditional` flag is engine-internal; the new graph methods are internal.
Spec authors need not change anything. `cisAzure` consumers gain one warn rule
automatically.

### Tests

789 unit + 40 integration, 0 regressions.

## 1.9.28

Feature — graph-layer UX + multi-cloud improvements.

### Added — violation path detail

`denyIfReachable` violations now include the **exact reference chain** that
makes a resource public, so the finding is immediately actionable:

```
✗ aws_db_instance.public_db  (terraform/main.tf:3)
    DB instances must not be reachable to an Internet Gateway
    ↳ reachable to aws_internet_gateway via:
      aws_db_instance.public_db (subnet_id) → aws_subnet.public
      ←(subnet_id) aws_route_table_association.rta (route_table_id) →
      aws_route_table.public_rt ←(route_table_id) aws_route.public_igw
      (gateway_id) → aws_internet_gateway.igw
```

New `pathTo()` BFS (shortest-path with parent tracking) + `formatPath()`
formatter. Added `detail` field to the `Violation` interface, wired through
`evaluate()` so all conditions' detail reaches the terminal/JSON/SARIF output.

### Added — Azure NSG edge type

`network_security_group_id` added to `SECURITY_ATTRS`. Enables
`denyIfSharedWith` for Azure network security groups (VM → NSG → other VM
type — lateral-movement prevention across Azure trust boundaries).

### No preset or API changes

The 143 rules are unchanged. The path detail is internal (the evaluator
computes it; the user sees it in the output). No condition signatures changed.

### Tests

769 unit + 40 integration, 0 regressions.

## 1.9.27

Fix — **graph edge types**. The v1.9.26 graph layer treated ALL resource
references as edges (untyped), causing false positives on real VPC topologies:
every resource connected through the VPC node via `vpc_id`, making
`denyIfReachable(InternetGateway)` fire on private resources.

### Fixed — edge-type classification + filtering

Each edge is now classified by its referencing attribute's semantic type:

| Type         | Attributes                                                                             | Followed by                     |
| ------------ | -------------------------------------------------------------------------------------- | ------------------------------- |
| `routing`    | `subnet_id`, `route_table_id`, `gateway_id`, `nat_gateway_id`, `transit_gateway_id`, … | `denyIfReachable`               |
| `security`   | `security_groups`, `vpc_security_group_ids`                                            | `denyIfSharedWith`              |
| `encryption` | `kms_master_key_id`, `kms_key_id`                                                      | `denyIfReachableAttr`           |
| `structural` | `vpc_id`, tags, everything else                                                        | **excluded** from typed queries |

The integration fixture now includes realistic `vpc_id` refs. Before the fix:
both DBs false-violated (connected via the VPC node). After: only the
public-subnet DB violates; `vpc_id` edges are `structural` → filtered.

### Known remaining edge case

`subnet_id` on a NAT gateway is classified as `routing` (it IS a routing
attr), but semantically it's a deployment ref. This can create a false chain
through the NAT to the public subnet. Resource-type-aware classification (a
future refinement) will distinguish these. The `vpc_id` fix covers the most
common false-positive vector by far.

### No preset or API changes

The 143 rules are unchanged. The edge-type filtering is internal (evaluators
pass the correct edge types to the graph queries). No condition signatures
changed.

### Tests

769 unit + 40 integration (the graph fixture now exercises realistic `vpc_id`
topology), 0 regressions.

## 1.9.26

Feature — **v2 graph layer**: multi-hop dependency-graph rules. The first
topology-aware governance controls for Terraform — no other static tool
offers these as authorable rules. Three new conditions traverse chains of
resource references to catch controls that per-resource evaluation cannot
express.

### Added — graph-layer conditions

| Condition                                           | Use case                                                                                                    |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `.denyIfReachable(targetType)`                      | "No DB in a public subnet" — traverses `db → subnet → route_table → route → IGW` (5-hop bidirectional BFS). |
| `.denyIfSharedWith(sharedType, otherType)`          | "No shared SG between a public LB and a private DB" — lateral-movement prevention.                          |
| `.denyIfReachableAttr(targetType, attr, ...values)` | "KMS key must be customer-managed" — traverse to a resource + check its attribute.                          |

```ts
rule()
  .resource(AwsResource.DbInstance)
  .denyIfReachable(AwsResource.InternetGateway)
  .message('DB instances must not be in a public subnet')
```

### Added — graph infrastructure

- `buildGraph()` constructs a bidirectional adjacency index over all `resolvedRef` edges (forward + reverse), module-scoped via `assocKey` (same isolation as the v1.9.21 association fix).
- `ResourceGraph.canReach / sharedWith / reachableAttr` — BFS queries with type-matching.
- Wired into `EvalContext` (built alongside the existing association index; additive — no existing condition changes behavior).

### Added — preset rules (3 new, 143 total)

- `cis-aws`: `no-db-in-public-subnet` (block) + `no-sg-shared-lb-db` (warn).
- `data-protection`: `no-aws-managed-kms` (warn).
- New vocabulary: `AwsAttribute.KeyManager`.

### Added — integration + docs

- `.tf` integration fixture (`graph-public-subnet/`) proving the full HCL → normalize → graph → evaluate pipeline.
- DSL reference (`dsl.md`): new "Graph (topology-aware)" section.
- Design spec: `docs/specs/10-graph-layer.md` (369-line architecture doc).

### Known limitation

The current graph treats ALL references as edges (untyped). Structural refs
like `vpc_id` and NAT-gateway `subnet_id` can over-connect resources,
producing false positives on complex VPC topologies. Edge types (Phase 6,
doc 10) will distinguish routing edges from structural ones. The preset
rules are conservative (block on the clearest case, warn on the SG-bridging
case); users can suppress false positives with inline ignore directives.

### Tests

13 new graph tests (8 graph construction + 5 evaluator) + 1 .tf integration
test (40 integration total). Gate: 769 unit + 40 integration, 0 regressions.

## 1.9.25

> **Note on 1.9.24:** version `1.9.24` was skipped on npm. The first attempt
> to publish it via GitHub Actions OIDC hit a workflow bug (Node 20 → npm 10.x,
> too old for trusted publishing — fixed). A manual test-publish of 1.9.24 was
> then unpublished to retry via the workflow, but npm permanently blocks
> republishing a version number once it has been published. `1.9.25` is the
> actual first release published from GitHub via trusted publishing with
> provenance. Same content as the intended 1.9.24.

Meta — the project moved from **GitLab to GitHub** (public; since v2.0.0 `github.com/erkos-hq/pluvian`). No engine, DSL, or rule change for consumers; the package behaves identically. The move unblocks two operational wins and re-homes the CI:

### Changed — repository home + CI

- **Canonical repo** is now on GitHub (was `gitlab.com/governance-tools/dotzen`; since v2.0.0 `github.com/erkos-hq/pluvian`). `package.json` (`repository`/`homepage`/`bugs`), the README Docs links, the CLI's SARIF `informationUri`, and the onboarding/skill docs all point at GitHub. The GitLab repo is archived (read-only) after this release publishes from GitHub.
- **CI** moved from `.gitlab-ci.yml` (GitLab CI) to `.github/workflows/` (GitHub Actions): `ci.yml` (the test/security gate — typecheck, lint, format, test, integration, coverage, check-docs, npm-audit, semgrep, gitleaks) and `release.yml` (publish on `v*` tags). The `.gitlab-ci.yml` file is kept in-tree as a historical reference; the consumer-facing CI templates (`src/templates/ci-templates.ts`) still ship both GitHub Actions + GitLab CI for consumers.
- **npm trusted publishing** reconfigured for GitHub: the publish workflow uses GitHub OIDC (`permissions: id-token: write`) instead of the GitLab OIDC `id_tokens` block. No stored `NPM_TOKEN` either way.

### Added — npm provenance (was blocked on GitLab)

`release.yml` runs `npm publish --provenance`. The repo is now **public**, so sigstore provenance attestations land on the npm page from **v1.9.24 onward**. (On the private GitLab repo, `--provenance` failed with `E422 … private source repository` and was skipped — OIDC publish itself worked, but without the attestation.) Past releases (v1.9.1–v1.9.23) keep their pre-provenance state on npm; provenance is not retroactive.

### Renovate

`renovate.json` swapped the `gitlabci` manager → `github-actions` (now pins/bumps Action SHAs instead of CI image digests). Install the Renovate GitHub App to resume automated dependency + Action bumps.

### No consumer action required

`npx @dotzen/dotzen check` is unchanged. Specs, presets, output formats, and exit codes are identical. The only consumer-visible difference is the npm page now shows provenance attestations on new releases.

## 1.9.23

Fix — correct two SARIF schema-validity bugs in v1.9.22's `--format sarif`
that would have **broken GitHub/GitLab ingestion** on module-followed repos
and project-level rules. Caught by running the published output through the
official `@microsoft/sarif-multitool` validator (an adoption/dogfood round).

### Fixed — module-trace suffix in `artifactLocation.uri` (SARIF1002)

dotzen embeds the `followModules` trace annotation in its `file` field as
`modules/rds/main.tf (db_bad)`. v1.9.22 emitted that string verbatim as the
SARIF `artifactLocation.uri` — but the `(label)` suffix (spaces, parens) is
not a valid RFC 3986 URI reference, and code-scanning dashboards deep-link by
`uri`, so the annotation would 404. Now the `uri` is the clean filesystem
path (`modules/rds/main.tf`) and the full trace round-trips through
`properties.moduleTrace`.

### Fixed — project-level findings emitted `startLine: 0` (SARIF1007)

`requireResource` findings (e.g. the IAM Access Analyzer presence check) carry
the synthetic location `<project>:0`. SARIF requires `region.startLine >= 1`,
so v1.9.22's `startLine: 0` failed validation. These findings now emit zero
`locations` (SARIF §3.27.5 permits it) and carry their context in the message

- `properties` — they appear in the dashboard without a bogus file:line.

### Validation

The fixed output passes `sarif-multitool validate` clean on every shape
exercised: root resources, followed-module resources (trace-suffixed paths),
and project-level findings. 2 new renderer tests pin the trace-stripping and
project-level cases. Gate: 750 unit + 39 integration, 0 regressions.

## 1.9.22

Feature — `--format sarif`. The terminal and JSON formats are joined by
**SARIF 2.1.0** (OASIS-standard JSON for static-analysis findings), making
dotzen a first-class CI security stage: findings land in the GitHub Security
tab / GitLab security artifacts / Azure DevOps / VS Code SARIF viewer with
file:line deep-links, alongside semgrep/gitleaks, instead of a CI log.

```bash
npx @dotzen/dotzen check --format sarif > dotzen.sarif
# GitHub: upload via github/codeql-action/upload-sarif@v3
# GitLab: store dotzen.sarif as a job artifact
```

### Added — `renderSarif`

A new pure renderer maps `CheckReport` → SARIF 2.1.0:

- Each violation → a `results[]` entry with `ruleId`, `level` (Block→`error`,
  Warn/RequireApproval→`warning`), `message`, file:line `locations`, and a
  `properties` bag round-tripping dotzen-specific data (resource, effect,
  rationale, approvers) for filtering/grouping beyond the SARIF baseline.
- Each could-not-evaluate + ungoverned entry → a `note`-level result so the
  engine's "gaps must be visible" discipline carries through (they surface in
  the dashboard but do NOT gate like violations).
- The deduplicated rule set → `tool.driver.rules[]` (id, message, default
  level) so dashboards can group/suppress by rule.

The per-violation output contract is preserved (rule/message/resource/
file:line/severity/rationale). Operational errors (`DotzenError`) stay on the
existing `renderError` + exit-2 path (SARIF is for the success track).

### Changed — `--format` generalized

The binary `--format json` flag is now a `terminal | json | sarif` enum
(`--format sarif` / `--format=sarif`). SARIF + JSON are machine output — no
color, no approval-signal dotenv file (those are for human terminal runs; a
CI sarif upload reads stdout). The exit-code semantics are unchanged
(0 clean / 1 violations / 2 operational error).

### CI templates

`src/templates/ci-templates.ts` ships optional SARIF-upload steps: GitHub
Actions uses `github/codeql-action/upload-sarif@v3` (native); GitLab stores
`dotzen.sarif` as an artifact (the native GitLab security dashboard uses a
different JSON shape — a sarif→gitlab converter is needed for dashboard
ingestion; SARIF remains the cross-tool interchange format).

### Tests

10 new `report.sarif.test.ts` cases (SARIF envelope, tool driver, rule
dedup, effect→level, location+properties, CNE/ungoverned as notes,
require_approval→warning, clean-report) + 1 end-to-end integration test
(real fixture → valid SARIF with file:line). Gate: 748 unit + 39 integration,
0 regressions.

## 1.9.21

Fix — close two **pre-existing false-positive** classes surfaced by a fresh
dogfood round (10 real module repos across AWS/Azure/GCP + cloudposse). The
v1.9.19/v1.9.20 surface (function-eval, list-aware denyValue) was clean —
these were older engine limitations exposed by the complex
`terraform-aws-modules/terraform-aws-eks` repo.

### Fixed — `denyBlockPresence` / `mustHaveBlock` on conditional dynamic blocks

A `dynamic "<name>" { for_each = … }` whose `for_each` could not be statically
resolved (e.g. `for_each = var.remote_access != null ? [var.remote_access] : []`
with a defaultless var) was treated as DEFINITELY present, so `denyBlockPresence`
false-fired (and `mustHaveBlock` would have falsely passed). The block's
presence is genuinely unknown — it may or may not be created at apply time.

New model: `NormalizedResource.conditionalBlocks` records these paths;
`expandDynamicInto` now splits three ways — non-empty `for_each` → `blocks`
(definite), empty `[]` → not recorded (definite absence, was also a false-fire
source), unresolvable → `conditionalBlocks`. `evalDenyBlockPresence` and
`evalMustHaveBlock` degrade to **could-not-evaluate** for conditional blocks.

### Fixed — `denyIfAssociated` / `mustHaveAssociated` cross-module aliasing

The cross-resource association index was keyed by base address (`type.name`).
Resources in different module instances share base addresses — a root
`aws_iam_role.this` and a submodule's `aws_iam_role.this` collide. A
submodule's `aws_iam_role_policy { role = aws_iam_role.this.id }` was
associating onto the root role, false-firing `iam-role-no-inline-policy` on a
role that has only managed-policy attachments.

The index is now scoped by **file-trace** (the module instance): a child's
direct `type.name` ref always points at a parent in its OWN module (cross-
module refs go through `module.x.y` outputs, not bare refs), so the scope key
`${file}\0${addr}` isolates module instances without weakening real catches.

### Dogfood round (validation)

10 fresh repos (terraform-aws-modules/security-group, /rds, /eks, /alb,
/ec2-instance, /s3-bucket; Azure/azurerm-storage, /azurerm-compute;
terraform-google-modules/bigquery, /network). Published v1.9.20 totals:
V=31, CNE=44, UNG=22 — 29 real findings, 2 false positives (both fixed here).
On `terraform-aws-eks`: V=8→6, CNE=23→24 (the two FPs removed, one became a
correct CNE). The other 9 repos: unchanged (no regressions). v1.9.19/v1.9.20
surface produced 0 false positives.

### Tests

4 new block-presence-on-conditional cases + 2 cross-module association-
isolation cases + 1 normalize case for empty-for_each no-record. Gate:
738 unit + 38 integration, 0 regressions.

## 1.9.20

Fix — close the **BigQuery multi-`access{}` block** gap (the last documented
"open" flattener bug). A `google_bigquery_dataset` declaring multiple inline
`access {}` blocks previously had only the FIRST block's fields flattened; a
public grant in a later block was silently invisible to
`bigquery-no-public-access`.

```hcl
resource "google_bigquery_dataset" "ds" {
  access { role = "OWNER"; user_by_email = "owner@example.com" }
  access { special_group = "allAuthenticatedUsers" }  # was MISSED
}
```

### Changed — verdicts (consumers: re-run `dotzen check`)

A multi-block dataset with a public grant in a non-first `access {}` block now
fires `bigquery-no-public-access` (was silently missed). This surfaces real
violations previously hidden by the flattener limitation — expect potentially
new findings on configs using repeated `access {}` blocks.

### Changed — `collect` aggregates repeated nested blocks

`collectNestedBlocks` collects EVERY element of a repeated nested block
(was: `v[0]` only). A key unique to one block stays a scalar attribute
(backward-compatible with single-block rules); a key that recurs across
blocks is aggregated into `NormalizedResource.lists` (order preserved) so no
block's value is lost. General — benefits any future repeated-block
attribute, not just BigQuery `access`.

### Changed — `denyValue` is list-aware

`evalDenyValue` now also inspects `r.lists[attr]`: fires if ANY list item
matches the denylist; degrades to could-not-evaluate if any item is
unresolved (cannot rule out a match); passes only when every item is literal
and none matches. The scalar path (single-block / scalar attribute) is
unchanged — list-awareness activates only when the attr is a list.

### Tests

4 new `normalize.bigquery.test.ts` cases (multi-block capture,
single-block no-regression, recurring-key aggregation, three-block) + 3 new
`evaluate.gcp.test.ts` cases (public-in-later-block, recurring-key list,
unresolved-item CNE). Gate: 731 unit + 38 integration, 0 regressions.

## 1.9.19

Capability — close the **compound caller inputs** gap (the last
"capability, not coverage" item on the roadmap). Statically evaluate the
four list-yielding Terraform built-ins AI-generated Terraform reaches for
most: `toset()` / `tolist()`, `concat()`, and `flatten()`. Previously any
function call in a value position degraded to could-not-evaluate; now a
resolvable list argument yields a definite verdict.

```hcl
# These previously degraded to could-not-evaluate; now they resolve.
for_each    = toset(["dev", "prd"])          # → two real instances (was: 1)
cidr_blocks = concat(var.public, var.private) # → spread into ingress
list_attr   = flatten([var.a, var.b])         # → r.lists for listContains
```

### Changed — verdicts (consumers: re-run `dotzen check`)

This converts some **could-not-evaluate** findings into definite
**violations** or **passes** on existing configs. A rule that previously
stayed silent (could-not-evaluate) on a `for_each = toset([...])` resource
now evaluates that resource per-instance — so a violating config that was
hidden behind the limitation now surfaces real violations. This is the
correct behavior (the old silence was a false sense of compliance), but
expect potentially new findings on configs that used these function calls.

### Added — `tryEvalFunctionCall` + `resolveListExpr`

A new function-call evaluator sits in the `resolveValue` chain and returns
a list-literal `NormalizedValue` for any resolvable list argument
(literal array, sole ref to a list default, or nested function call).
`resolveListExpr` is the single entry point, wired into:

- `expandForEach` / `forEachIsEmpty` — `for_each = toset([...])` expands
  per element; `toset([])` correctly skips (was followed once).
- `collect` — a list-yielding function result routes to
  `NormalizedResource.lists` (never `attributes`, so scalar-attribute
  evaluators never see an array where they expect a scalar).
- ingress cidr extractors — a `concat()` result spreads into one
  `NormalizedValue` per cidr (not a single array-valued literal).

### Added — generalized `resolveMergeMap`

The tag-only `merge()` handling (`tagKeys`) is extracted into a reusable,
value-producing `resolveMergeMap` (returns the merged map + a `complete`
flag). `tagKeys` delegates and projects to keys — no regression to the
partial-key semantic (`merge({ Ou = var.ou }, var.tags)` still proves `Ou`
is present even when its value is unknowable). Produces literal values when
a merged object is fully literal; forward-looking for any future map-valued
condition.

### Changed — `NormalizedValue.literal.value` widened

The literal value type now accepts `readonly Scalar[]` (was scalar-only).
Array literals route exclusively to `NormalizedResource.lists`, so no
scalar-attribute evaluator observes an array; two `String(v.value)` paths
in the engine (`evalMustEqual`, `evalMustBeOneOf`) carry defensive
`!Array.isArray` guards as belt-and-suspenders.

### Fixed — `tryEvalConcat` array-coercion

`tryEvalConcat` (the `prefix${sole_ref}suffix` evaluator) runs before
`tryEvalFunctionCall` in the resolver chain and would match a
single-interpolation function call like `${concat(...)}`, recursively
resolve it to an array, then silently `String(array)`-coerce it to
`"a,b"` — a false value. It now rejects non-scalar inner results and
falls through to `tryEvalFunctionCall`.

### Discipline

Any non-list / unresolvable / unknown-function argument degrades honestly
to unresolved (could-not-evaluate) — never a guess, never a false verdict.
Deeper `flatten()` recursion (Terraform's is recursive; we cover one
level — the common `[var.a, var.b]` shape) and other built-ins
(`keys`/`values`/`length`/`contains`) remain deferred (low ROI).

### Tests

44 new unit tests in `normalize.functions.test.ts` (resolver, routing,
ingress spread, merge generalization). The obsolete `parse.test.ts`
"toset followed once" assertion is rewritten to assert the new (correct)
two-instance expansion. Gate: 723 unit + 38 integration, 0 regressions.

## 1.9.18

Capability — resolve IAM policies re-exported through **nested module
outputs** (passthrough). v1.9.17 resolved a parent consuming a _direct_
child's policy output; this closes the remaining gap where an intermediate
module re-exports a deeper module's policy:

```hcl
# root
resource "aws_iam_policy" "p" { policy = module.outer.policy_json }
# modules/outer — re-exports the inner module's output
output "policy_json" { value = module.inner.policy_json }
# modules/inner — owns the data doc
data "aws_iam_policy_document" "p" { … }
output "policy_json" { value = data.aws_iam_policy_document.p.json }
```

Previously the root's `module.outer.policy_json` degraded to
could-not-evaluate. Now it resolves transitively to the grandchild's parsed
statements (and a child resource's `policy = module.inner.x` resolves too).

### Changed — `followModules` recurses before the child normalizes

The child module's resources are now normalized AFTER its own nested modules
are followed, so the grandchild `moduleOutputPolicies` index is available
when the child normalizes (a child resource can consume a nested module's
output) AND when the child's output index is built (a passthrough re-export
resolves transitively). Works at arbitrary nesting depth. Resource-array
order and trace labels are unchanged; evaluate builds its indexes from all
resources, so verdicts are unaffected. 32 `parse.test.ts` cases (incl. all
prior module-following tests) pass unchanged — no regressions.

### Changed — `buildModuleOutputPolicies` resolves passthrough outputs

Added a `grandchildPolicies` param: an output whose value is a
`module.<label>.<output>` ref (not a data-source ref) now resolves through
the grandchild index — the recursive case complementing the base-case
`data.aws_iam_policy_document.<n>.json` resolution.

### Tests

1 new `parse.test.ts` case (TDD red→green): three-deep passthrough
(root → outer → inner) resolving to `Action "*"`. Gate: 679 unit + 38
integration, 0 regressions.

## 1.9.17

Capability — resolve IAM policies consumed via a **module output**. A common
module pattern exposes a composed policy and the parent wires it in:

```hcl
# child module
data "aws_iam_policy_document" "p" { statement { actions = ["*"] … } }
output "policy_json" { value = data.aws_iam_policy_document.p.json }

# parent
resource "aws_iam_policy" "x" { policy = module.m.policy_json }
```

Previously the parent's `policy = module.<label>.<output>` degraded to
**could-not-evaluate** (module outputs resolved to generic values, not
`PolicyInfo`). Now it resolves to the child's parsed statements, so
`denyIamWildcard` / `denyPublicPrincipal` / `requireSslOnlyPolicy` fire
definitively instead of silently passing.

### Added — module-output policy resolution

- `buildModuleOutputPolicies(roots, childDataPolicies, label)` — indexes a
  followed child's `output`s whose value is a sole
  `data.aws_iam_policy_document.<name>.json`, keyed `<label>.<output>` →
  `PolicyInfo` (the child's own `childDataPolicies` resolves the data ref).
- `policyOf` resolves `${module.<label>.<output>}` refs via the new index,
  parallel to the existing `${data.aws_iam_policy_document.x.json}` path.
- `parseTf` reordered to follow modules **before** normalizing root resources
  (the index must exist when the parent's resources normalize). Returned
  `resources` order is preserved; evaluate builds its indexes from all
  resources, so verdicts are unaffected.

### Scope

Handles **direct-child** outputs (the common case). A child consuming its own
data doc already worked (data sources are module-local). A passthrough output
(`output x = module.inner.y`, a module re-exporting a nested module's policy)
still degrades to unresolved — would need reordering `followModules` to follow
grandchildren before the child's resources normalize. Documented as the
remaining narrow gap.

### Tests

3 new `parse.test.ts` cases (TDD red→green): module-output resolution
(parent `policy = module.m.policy_json` → parsed, with `Action "*"` /
`Principal "*"` assertions), a child-owns-doc regression lock, and a negative
boundary (a non-policy output stays unresolved). Gate: 650 unit + 38
integration, 0 regressions from the `parseTf` reorder.

## 1.9.16

Preset audit complete — the last deferred gap (MSK) is closed. The earlier
round flagged MSK client-broker encryption as risky because its attribute
lives in a **2-level nested block**
(`encryption_info.encryption_in_transit.client_broker`); existing attributes
only used 1-level nesting. Investigation confirmed the flattener (`collect`
in `normalize.ts`) already recurses through nested blocks at arbitrary depth,
so **no normalize change was needed** — verified empirically against a real
3-cluster fixture before release.

### Added — Amazon MSK client-broker encryption (`coreSecurity`)

`aws_msk_cluster` was recognized but ungoverned. Added:

- `MskClientBroker` attribute (`encryption_info.encryption_in_transit.client_broker`) — the flattener resolves the 2-level nesting unchanged
- `MskClientBrokerEncryption` enum (`TLS` / `TLS_PLAINTEXT` / `PLAINTEXT`)
- `msk-no-plaintext-client-broker` rule — **blocking** `denyValue(PLAINTEXT)`

A cluster with `client_broker = "PLAINTEXT"` (TLS disabled) now flags; `TLS`
and the AWS default (block omitted → defaults to TLS) pass. `TLS_PLAINTEXT`
(mixed mode, TLS still available) is intentionally not flagged to avoid noise.

### Net effect

**The preset audit is now 100% complete.** Every DB-cluster type (Aurora /
DocDB / Redshift), every credential surface (RDS/Aurora/DocDB/Redshift/MQ/
Secrets Manager/ElastiCache), OpenSearch, and MSK are governed. No remaining
"everything except …" caveat. Verified: MSK fixture (PLAINTEXT→BLOCKING,
TLS→pass, default→pass, 0 CNE).

## 1.9.15

Preset audit round 2 — close the remaining data-store / credential / exposure
gaps found by a deeper sweep of all eight presets against the vocabulary.
(OpenSearch nested-block flattening verified end-to-end against a real
`encrypt_at_rest {}` fixture before release.)

### Added — OpenSearch domain hardening (`coreSecurity` + `cisAws`)

`aws_opensearch_domain` was recognized but ungoverned. Added three
nested-block attributes and rules:

- `encrypt_at_rest.enabled` → **blocking** at-rest encryption (`coreSecurity`)
- `node_to_node_encryption.enabled` → **warn** inter-node TLS (`coreSecurity`)
- `domain_endpoint_options.enforce_https` → **warn** endpoint HTTPS (`cisAws`)

Verified: a domain missing `encrypt_at_rest` flags BLOCKING; one with all
three set passes; `0` could-not-evaluate (the flattener resolves the nested
blocks to dotted paths).

### Added — Amazon MQ + Secrets Manager credential rules (`coreSecurity`)

- `aws_mq_broker` `admin_password` → **blocking** `denyLiteral`
  (`no-hardcoded-mq-admin-password`)
- `aws_secretsmanager_secret_version` `secret_string` → **warn** `denyLiteral`
  (`no-hardcoded-secret-string`). Secrets Manager is the right _destination_,
  but a literal value still lands in state/VCS — surfaced as a warning rather
  than a hard block.

### Fixed — Aurora/DocDB cluster instances now covered for public exposure

`cisAws`, `pciDss`, and `dataProtection` ran `mustBeFalse(publicly_accessible)`
on `aws_db_instance` only. Aurora/DocDB **instances**
(`aws_rds_cluster_instance`, `aws_docdb_cluster_instance`) carry the same
attribute and could be publicly exposed — now added to all three rules.

### Added — ElastiCache transit encryption (`cisAws`)

`cisAws` governed ElastiCache _at-rest_ encryption only. Added a **warn**
`mustBeTrue(transit_encryption_enabled)` rule for Redis traffic in transit.

### Added — Azure SQL admin password (`cisAzure`)

Cross-cloud parity: `coreSecurity` governs AWS db passwords, `cisGcp` governs
Cloud SQL `root_password`, but `cisAzure` only governed MSSQL TLS. Added a
**blocking** `denyLiteral(administrator_login_password)` rule for Azure SQL.

### Net effect

Cluster-instance public exposure, OpenSearch encryption, MQ/Secrets-manager
credentials, ElastiCache transit, and Azure SQL passwords are now governed.
Presets remain structurally consistent (all eight compile + validate; count
assertions still hold — `coreSecurity` now at ~18 rules). MSK client-broker
encryption intentionally deferred (complex nested structure, needs normalize
work).

## 1.9.14

Preset audit follow-up — close three DB-cluster / credential gaps found by a
systematic cross-reference of all eight presets against the vocabulary (the
same Aurora-style pattern: a sibling cluster resource carries the attribute
but the rule missed it).

### Fixed — `coreSecurity` now governs DocumentDB clusters

`aws_docdb_cluster` carries both `storage_encrypted` and `master_password`
(it is MongoDB-compatible master auth), but was missed by the same blind spot
that previously missed Aurora:

- `rds-cluster-encryption` now targets `aws_rds_cluster` **and** `aws_docdb_cluster`
- `no-hardcoded-cluster-password` now targets `aws_rds_cluster`,
  `aws_redshift_cluster`, **and** `aws_docdb_cluster`

(Redshift still uses a distinct `encrypted` attr for at-rest encryption, kept
in the CIS/PCI/NIST packs.)

### Fixed — Aurora backup retention now governed

`aws_rds_cluster` carries `backup_retention_period`, but the retention rules
targeted only `aws_db_instance`:

- `coreSecurity` baseline (≥7 days) now targets `aws_db_instance` **and** `aws_rds_cluster`
- `pciDss` stricter baseline (≥30 days) now targets both as well

### Fixed — `coreSecurity` now denies plaintext ElastiCache AUTH tokens

Added `no-hardcoded-elasticache-auth-token` governing
`aws_elasticache_replication_group.auth_token` (the Redis AUTH credential).
The CIS pack already governed ElastiCache _at-rest encryption_; the plaintext
AUTH token was a credential surface that previously escaped `coreSecurity`
(the ai-generated example spec already had this rule).

### Net effect

No DB-cluster type now silently escapes storage-encryption, master-password,
or backup-retention governance across the cluster family
(Aurora / DocDB / Redshift). ElastiCache's AUTH credential is now on par with
RDS/Redshift passwords. Presets remain structurally consistent (all eight
compile + validate; the `coreSecurity >= 15` count assertion now holds at 16).

## 1.9.13

Dogfood round 10 follow-up — close the Aurora governance gap across shipped
specs. Round 10 surfaced that the ad-hoc dogfood spec targeted only
`aws_db_instance` for DB encryption/password, so Aurora (`aws_rds_cluster`)
got **no** DB finding. Investigation showed `coreSecurity` already governed
Aurora **encryption** (`rds-cluster-encryption`), but three shipped artifacts
still missed Aurora for either encryption or master-password:

### Fixed — `coreSecurity` now governs Aurora/Redshift master passwords

The `no-hardcoded-db-password` rule targeted only `aws_db_instance.password`.
Added `no-hardcoded-cluster-password` targeting `aws_rds_cluster` and
`aws_redshift_cluster` via the `master_password` attribute (the cluster-level
credential, distinct from `aws_db_instance.password`). Mirrors the pattern
already in the ai-generated example spec. Engine behavior for
`RdsCluster` + `denyLiteral(MasterPassword)` was already covered by
`evaluate.secrets.test.ts`.

### Fixed — scaffold template now Aurora-aware

`dotzen init`'s generated `.zen/spec.ts`:

- Storage-encryption rule now targets `aws_db_instance` **and** `aws_rds_cluster`
- Added an Aurora `master_password` plaintext-secret rule (previously only
  `aws_db_instance.password` was governed)

Users who scaffold a spec (without composing `coreSecurity`) are now protected
against unencrypted / plaintext-password Aurora clusters out of the box.

### Fixed — ai-generated example spec encryption rule

`examples/ai-generated/.zen/spec.ts` storage-encryption rule now targets
`aws_rds_cluster` alongside `aws_db_instance` (its master-password rule
already covered Aurora/Redshift — now encryption matches).

### Net effect

All three shipped spec surfaces (preset, scaffold, example) now govern Aurora
clusters for both storage encryption and master-password plaintext — no
remaining path where an Aurora cluster silently escapes DB governance.

## 1.9.12

Dogfood round 10 — fresh-repo verification follow-up. Ran v1.9.11 against 4
previously-untested module repos (`terraform-aws-rds-aurora`,
`terraform-aws-cloudwatch`, `terraform-aws-route53`,
`terraform-google-cloud-storage`): **zero false positives** (convergence
holds — 0 FPs since round 6). This release closes the 18 vocabulary/utility
gaps surfaced as `ungoverned`.

### Fixed — `data.archive_file` moved to UTILITY_TYPES

`data.archive_file` zips a directory/file at build time (Lambda/ECS
artifacts) — a pure build utility with no security surface. It was surfacing
as ungoverned on `terraform-aws-cloudwatch`. Added to `UTILITY_TYPES` for
silent skipping (matches `local_file` / `cloudinit_config`).

### Added — AWS resource vocabulary (14)

Surfaced on the Aurora, CloudWatch, and Route53 modules:

**Aurora / RDS-cluster / autoscaling / DSQL** (`terraform-aws-rds-aurora`):

- `aws_rds_cluster_activity_stream`, `aws_rds_cluster_parameter_group`, `aws_rds_shard_group`
- `aws_appautoscaling_policy`, `aws_appautoscaling_target` (Aurora auto-scaling)
- `aws_dsql_cluster`, `aws_dsql_cluster_peering` (Aurora DSQL)

**CloudWatch Logs** (`terraform-aws-cloudwatch`):

- `aws_cloudwatch_log_account_policy`, `aws_cloudwatch_log_anomaly_detector`
- `aws_cloudwatch_log_data_protection_policy`, `aws_cloudwatch_log_subscription_filter`

**Route53 DNSSEC / firewall** (`terraform-aws-route53`):

- `aws_route53_hosted_zone_dnssec`, `aws_route53_key_signing_key`, `aws_route53_resolver_firewall_rule`

### Added — Data source vocabulary (3)

- `data.aws_service_principal`, `data.aws_rds_engine_version`, `data.aws_cloudwatch_log_data_protection_policy_document`

### Note — Aurora encryption is already governed

The round-10 dogfood spec (an ad-hoc AWS spec copied from round 9) targeted
only `aws_db_instance` for storage encryption, so Aurora
(`aws_rds_cluster`) showed **no** encryption finding. This is a spec-authoring
choice, **not** an engine gap: the shipped `coreSecurity` preset already
governs Aurora via the `rds-cluster-encryption` rule
(`aws_rds_cluster` → `storage_encrypted`, `core-security.ts:261`). Real
consumers using `[...coreSecurity]` are protected.

### Dogfood round 10 summary

| Repo              | Blocking V | Warn | Passed | CNE | FP  |
| ----------------- | ---------- | ---- | ------ | --- | --- |
| aws-rds-aurora    | 13         | 1    | 1874   | 25  | 0   |
| aws-cloudwatch    | 0          | 5    | 685    | 10  | 0   |
| aws-route53       | 3          | 0    | 287    | 11  | 0   |
| gcp-cloud-storage | 0          | 0    | 60     | 2   | 0   |

All 19 findings real (15 tag-policy, 1 provisioner, 3+ inline-policy warns);
CNE = remote-module-following + var-driven SG ports. With v1.9.12 all four
repos should report **zero ungoverned**.

## 1.9.11

Dogfood round 9 follow-up — close the remaining ungoverned vocabulary gaps
surfaced by the v1.9.10 verification run. All 19 additions are
recognized-but-not-yet-rule-bearing (pure enum-add, no engine work), per
the established ROADMAP item-1 pattern: surfacing them removes `ungoverned`
noise on real module repos, and adding rules later is enum-add only.

### Added — AWS resource vocabulary (10)

**Modern EC2 decomposition** (surfaced on `terraform-aws-ec2`):

- `aws_ec2_tag` — per-tag resource, successor to inline `tags`
- `aws_volume_attachment` — EBS↔instance link
- `aws_network_interface` — ENI
- `aws_ec2_capacity_reservation`

**EventBridge modern families** (surfaced on `terraform-aws-eventbridge`):

- `aws_pipes_pipe` — EventBridge Pipes
- `aws_scheduler_schedule` / `aws_scheduler_schedule_group` — EventBridge Scheduler
- `aws_cloudwatch_log_delivery` / `_destination` / `_source` — account-level log-delivery triplet

### Added — GCP resource vocabulary (5)

Surfaced on `terraform-google-vpc-service-controls`:

- `google_project` — the bare project resource (only `google_project_iam_*` were present)
- `google_project_service` — API enablement
- `google_compute_router_interface` / `_peer` — Cloud Router BGP sub-resources (`google_compute_router` was already present)
- `google_organization_policy` — legacy org-level constraint policy (successor is `google_org_policy_policy`, already present)

### Added — Data source vocabulary (4)

Read-only, no security surface — recognized so they don't surface as ungoverned:

- `data.aws_cloudwatch_event_bus`
- `data.aws_organizations_organization`
- `data.google_project`
- `data.google_projects`

### Dogfood verification (v1.9.11 target)

All three round-9 repos should now report **zero ungoverned** (only
violations/CNE/remote-module-following remain):

| Repo            | Ungov (v1.9.10)  | Ungov (v1.9.11 target) |
| --------------- | ---------------- | ---------------------- |
| AWS EC2         | 4 types          | 0                      |
| AWS EventBridge | 6 types + 2 data | 0                      |
| GCP VPC-SC      | 5 types + 2 data | 0                      |

## 1.9.10

Dogfood round 9 — precision suffix + ungoverned-coverage fixes. Running
v1.9.9 against 3 fresh repos (AWS EC2, AWS EventBridge, GCP VPC-SC)
surfaced a `credentials_path` identifier FP and two large ungoverned-noise
categories on the EventBridge repo.

### Fixed — `_path` identifier + config-flag suffix

`denyInsensitiveVariable` and `denyPlaintextLocalSecret` now skip names
ending in `_path` (e.g. `credentials_path`, `file_path`, `key_path`). A
path is a structural identifier / filesystem location, not a hardcoded
secret or sensitive value. Added to both `CONFIG_FLAG_SUFFIX` and
`IDENTIFIER_SUFFIX`. (Eliminates the `credentials_path` FP on GCP VPC-SC.)

### Added — `aws_iam_policy_attachment` + EventBridge vocabulary

The AWS EventBridge repo surfaced 403 ungoverned resources, 224 of which
were `aws_iam_policy_attachment` — the generic policy attachment (can
attach to roles/users/groups via list attrs). Only the three specific
variants (`aws_iam_role_policy_attachment`, `aws_iam_group_policy_attachment`,
`aws_iam_user_policy_attachment`) were previously in the vocabulary.

Also added the four core EventBridge (formerly CloudWatch Events) resource
types that were missing while their less-common siblings (bus, archive,
permission, bus_policy) were already present:

- `aws_cloudwatch_event_rule`
- `aws_cloudwatch_event_target`
- `aws_cloudwatch_event_connection`
- `aws_cloudwatch_event_api_destination`

These are recognized-but-not-yet-rule-bearing — surfacing them removes
ungoverned noise; adding rules later is enum-add only.

### Dogfood round 9 summary

| Repo            | V   | P   | CNE | Ungov    |
| --------------- | --- | --- | --- | -------- |
| AWS EC2         | 16  | —   | 16  | —        |
| AWS EventBridge | 0   | —   | —   | 403 → ~0 |
| GCP VPC-SC      | 6   | —   | —   | —        |

EC2: 16 violations are resource tags (expected); 16 CNE are variable-driven
SG ports (expected — can't evaluate `var.port` without caller input).
EventBridge: 0 violations; 403 ungoverned → ~0 after the vocabulary
expansion (`aws_iam_policy_attachment` ×224 + EventBridge types).
VPC-SC: 6 violations — `credentials_path` FP (fixed by `_path` suffix),
`vpn_shared_secret` real (legitimate hardcoded secret).

## 1.9.9

Dogfood round 8 — precision + coverage fixes. Running v1.9.8 against 4 fresh
repos (CloudFront, GCP KMS, EKS Blueprints, Auto Scaling Groups) surfaced
local-secret identifier FPs + Kubernetes-provider coverage noise.

### Fixed — local-secret identifier-suffix skip

`denyPlaintextLocalSecret` now skips locals whose name ends in an identifier
suffix (`_name`/`_arn`/`_sa`/`_suffix`/etc.) — a local like
`secretstore_name = "my-store"` is a resource identifier, not a hardcoded
secret, even though the name contains "secret" (inside "secretstore"). The
config-flag suffixes (`_enabled`/`_disabled`/etc.) do NOT apply to locals —
a hardcoded value in a config-flag-named local is still suspicious. (4 FPs
eliminated on the EKS Blueprints.)

### Fixed — `denyInsensitiveVariable` identifier suffixes

Added `_name` and `_suffix` to the config-flag suffix list (e.g.
`aws_secret_manager_git_private_ssh_key_name` — an identifier, not a secret
value; `argocd_secret_manager_name_suffix` — a name suffix). (9 FPs
eliminated.)

### Added — Kubernetes provider + data source coverage

The EKS Blueprints repo uses Kubernetes-provider resources (`helm_release`,
`kubectl_manifest`, `kubernetes_*`) extensively — these are not cloud IaC
(dotzen governs cloud infrastructure, not K8s manifests). Added 40+
Kubernetes provider types to `UTILITY_TYPES` for silent skipping, plus 5
common data sources to `DataResource` (`data.aws_secretsmanager_secret`,
`data.aws_subnets`, `data.aws_route53_zone`, etc.). EKS Blueprints:
111 → 45 ungoverned.

### Dogfood round 8 summary

| Repo               | V   | P    | CNE | Ungov |
| ------------------ | --- | ---- | --- | ----- |
| AWS CloudFront     | 0   | 189  | 11  | 28    |
| GCP KMS            | 0   | 98   | 14  | 6     |
| AWS EKS Blueprints | 6   | 644  | 146 | 45    |
| AWS Auto Scaling   | 1   | 1398 | 5   | 13    |

CloudFront + KMS **fully clean** (0 V). EKS Blueprints: 5 tags + 1 real
(`kubecost_token` not sensitive). Auto Scaling: 1 real (provisioner use).
0 FPs after the fixes.

## 1.9.8

Re-publish of v1.9.7 (the v1.9.7 tag pipeline failed on a CHANGELOG.md
format:check — the format step ran from the wrong cwd in the release chain).
Identical engine code to v1.9.7; the only change is the formatted CHANGELOG.

## 1.9.7

Dogfood round 7 — one config-flag suffix fix. Running v1.9.6 against 3 fresh
module repos (BigQuery, ElastiCache, GCP Memorystore) surfaced 0 false
positives except one config-flag name.

### Fixed — `denyInsensitiveVariable` `_strategy` suffix

Added `_strategy` to the config-flag suffix list (e.g.
`auth_token_update_strategy` — a config method string "ROTATE"/"SET"/"DELETE",
not a secret value). 13 FPs eliminated on the ElastiCache module. The module's
`auth_token` variable (a REAL Redis AUTH password, `string`-typed) is still
correctly flagged.

### Dogfood round 7 summary

| Repo            | V   | P    | CNE | Ungov |
| --------------- | --- | ---- | --- | ----- |
| GCP BigQuery    | 0   | 80   | 17  | 1     |
| AWS ElastiCache | 26  | 1338 | 23  | 15    |
| GCP Memorystore | 0   | 58   | 19  | 8     |

BigQuery + Memorystore **fully clean** (0 violations). ElastiCache: 13 real
(`auth_token` not sensitive) + 13 tags. 0 FPs after the fix. 13 CNE = variable-
driven SG ports (honest). The v1.9 BigQuery public-access rule passes correctly
on the BigQuery module.

## 1.9.6

Dogfood round 5 precision + coverage fixes. Running v1.9.5 against 3 fresh
module repos (ECS, S3, Azure VM) surfaced 0 false positives on governed
resources + one complex-type secret-variable precision gap.

### Fixed — `denyInsensitiveVariable` complex-type skip

Extended the type-based skip from `bool`/`number` only to ALL collection
types (`list`/`set`/`map`/`object`/`tuple`). A collection-typed variable named
`secrets` or `repositoryCredentials` holds a collection of REFERENCES (ARNs,
secret-name mappings, ECS secret configs), not scalar secret values. A secret
is always a `string`; a `list(object({...}))` or `list(string)` named `secrets`
is a config/reference container. The ECS module had 30 FPs (`secrets` =
`list(object(...))`, `repositoryCredentials` = `object(...)`, `credentialSpecs`
= `list(string)`); the Azure VM module had 8 FPs (`secrets` =
`list(object(...))`). All eliminated. A bare `string`-typed variable
(`db_password`) is still evaluated exactly as before.

### Added — vocabulary (S3 companion + data source coverage)

The S3 bucket module surfaced 133 ungoverned on companion resources. Added:

- `AwsResource.S3DirectoryBucket`, `S3BucketAccelerateConfiguration`,
  `S3BucketAnalyticsConfiguration`, `S3BucketMetadataConfiguration`,
  `S3BucketObjectLockConfiguration` — S3 companion resources (no security
  rules yet, but recognized so they don't surface as coverage noise).
- `DataResource.AwsCanonicalUserId` (`data.aws_canonical_user_id`) — common
  read-only data source for S3 ACL configurations.
- S3 module: 147 → 14 ungoverned.

### Dogfood round 5 summary

| Repo     | V   | P    | CNE | Ungov |
| -------- | --- | ---- | --- | ----- |
| AWS ECS  | 11  | 3358 | 36  | 35    |
| AWS S3   | 22  | 2962 | 28  | 14    |
| Azure VM | 0   | 675  | 5   | 19    |

All violations legitimate (tags on example resources). Azure VM: **0
violations** (fully clean). 0 false positives on any repo.

### Migration notes

Backward-compatible. Consumers will see fewer `denyInsensitiveVariable`
violations — complex-typed variables (lists/objects/maps) named `secrets` etc.
are now skipped. A `string`-typed secret variable is still flagged.

## 1.9.5

Dogfood round 4 precision + coverage fixes. Running v1.9.4 against 4 fresh
module repos (RDS, Lambda, GCP network, Azure Key Vault) surfaced 0 false
positives on governed resources + one secret-variable precision gap.

### Fixed — `denyInsensitiveVariable` identifier-suffix precision

Extended the config-flag suffix list with identifier/config suffixes that
caused 216 false positives on the RDS module (4 unique variable names repeated
across 54 module instances): `_arn` (`domain_auth_secret_arn` — an ARN is a
reference, not a secret value), `_duration` (`master_user_password_rotation_
duration`), `_expression` (`..._rotation_schedule_expression`), `_key_id`
(`master_user_secret_kms_key_id` — a KMS key ID is not a secret). All are
metadata ABOUT secrets (rotation config, KMS key, ARN pointer), not the
secret values themselves.

### Added — vocabulary (coverage noise reduction)

Dogfood round 4 surfaced 402 ungoverned on the Lambda module (mostly data
sources + docker provider types). Added to reduce noise:

- `DataResource.AwsIamPolicy` (`data.aws_iam_policy`) + `AwsCloudwatchLogGroup`
  (`data.aws_cloudwatch_log_group`) — common read-only data sources.
- `AwsResource.LambdaFunctionRecursionConfig` (`aws_lambda_function_recursion
_config`) — Lambda config resource.
- `UTILITY_TYPES`: `aws_arn`, `external`, `docker_image`,
  `docker_registry_image` — utility types with no security surface (ARN
  parsing, external-provider queries, container builds). Lambda module:
  402 → 18 ungoverned.

### Dogfood round 4 summary

| Repo            | V   | P     | CNE | Ungov |
| --------------- | --- | ----- | --- | ----- |
| AWS RDS         | 32  | 7533  | 32  | 58    |
| AWS Lambda      | 63  | 12301 | 12  | 18    |
| GCP network     | 0   | 787   | 64  | 29    |
| Azure Key Vault | 0   | 44    | 5   | 6     |

All violations legitimate (tags, RDS encryption, inline-policy, provisioner).
GCP network + Azure Key Vault: **0 violations** (both clean). 0 false positives
on any repo.

### Migration notes

Backward-compatible. Consumers will see fewer `denyInsensitiveVariable`
violations (identifier-named variables) and less ungoverned noise (data
sources + utility types now covered).

## 1.9.4

Dogfood round 3 coverage fixes. Running v1.9.3 against 4 fresh module repos
(terraform-aws-modules/alb, terraform-aws-modules/eks,
Azure/terraform-azurerm-storage, terraform-google-modules/sql-db) surfaced
two coverage gaps. Zero false positives on any repo.

### Added — `aws_vpc_security_group_egress_rule` governance

The modern decomposed egress-rule resource (the egress counterpart of the
already-governed `aws_vpc_security_group_ingress_rule`) was ungoverned —
26x on the EKS module. It is now in `AwsResource` and mapped to the
cloud-neutral `egress` field (same field shape as the ingress rule:
`cidr_ipv4`/`cidr_ipv6`/`from_port`/`to_port`). The existing `denyEgress`
condition governs it unchanged, and the `inScope` special-case lets a
`denyEgress` rule on `aws_security_group` cover it.

### Fixed — utility-type noise on `data.cloudinit_config` + `local_file`

`data.cloudinit_config` (112x) and `local_file` (33x) were surfaced as
ungoverned on the EKS module. Both are utility types with no security surface
(cloud-init config generation; local file writing). Added to `UTILITY_TYPES`
for silent skipping (neither governed nor surfaced as a coverage gap). The
EKS module dropped from 318 → 147 ungoverned.

### Dogfood round 3 summary

| Repo          | V   | P    | CNE | Ungov |
| ------------- | --- | ---- | --- | ----- |
| AWS ALB       | 5   | 408  | 20  | 14    |
| AWS EKS       | 85  | 8053 | 107 | 147   |
| Azure storage | 0   | 54   | 5   | 1     |
| GCP Cloud SQL | 2   | 232  | 31  | 11    |

All violations legitimate (tags, inline-policy, secret-variables). All CNE
legitimate (module-following + unresolved variable-driven values). Zero false
positives. The Azure storage module — exercising the v1.8 niche rules
(infra-encryption, TLS, public access) — passed cleanly (0 violations).

### Added — vocabulary

- `AwsResource.VpcSecurityGroupEgressRule` (`aws_vpc_security_group_egress_rule`)

### Migration notes

Backward-compatible. The egress-rule resource is now governed (was a coverage
gap). Two utility types are silently skipped (were noise). No new violations.

## 1.9.3

### Fixed — `denyInsensitiveVariable` config-flag precision (dogfood round 2, Finding #3)

The rule over-fired on config-flag variables whose names contain a secret-like
word (PASSWORD/SECRET/KEY/TOKEN) but are actually configuration parameters —
not secret values. The AWS IAM module dogfood produced 129 false positives on
names like `max_password_age`, `create_access_key`, `password_reuse_prevention`.

**Three-pronged precision fix** (all skip only `denyInsensitiveVariable`, not
`denyPlaintextLocalSecret` — a hardcoded value in a secret-named local IS
suspicious regardless):

- **Type-based skip** (most principled): a variable whose `type` constraint is
  `bool` or `number` is definitionally not a secret (a secret is always a
  string). The variable's `type` is now threaded through `NormalizedBinding`.
  `string` / `list` / `map` / object-typed variables are still evaluated; a
  variable with no type declared is still flagged (conservative).
- **Verb-prefix skip**: `allow_*`, `create_*`, `attach_*`, `enable_*`,
  `disable_*` describe action/permission toggles, not secret values.
- **Extended config-flag suffix list**: added `_status`, `_policy`, `_arns`,
  `_permission`, `_age`, `_length`, `_required`, `_prevention` to the existing
  `_enabled`/`_disabled`/`_interval`/etc.

**Result:** the AWS IAM module dogfood dropped from 159 → 30 violations (0
secret-variable false positives remain; all 30 are legitimate inline-policy
findings — the module's core purpose is to create IAM roles with inline
policies).

### Added — vocabulary

- `NormalizedBinding.type` (the raw variable `type` constraint, for the
  type-based skip above).

### Migration notes

Backward-compatible. Consumers will see FEWER `denyInsensitiveVariable`
violations — specifically, bool/number-typed variables and verb-prefixed /
extended-suffix config flags are no longer flagged. A `string`-typed secret
variable (e.g. `db_password`) is still flagged exactly as before.

## 1.9.2

Dogfood round 2 fixes. Two issues surfaced running v1.9.1 against real module
repos (terraform-aws-modules/vpc, terraform-google-modules/kubernetes-engine,
Azure/terraform-azurerm-aks, terraform-aws-modules/iam).

### Fixed — `requireEncryptedBackend` false-positive storm on module repos

The rule previously fired a violation on EVERY `.tf` file with no `backend`
block — but module repos intentionally declare no backend (the backend is the
env/layer consumer's concern). This produced 40–63 false "State backend must
be encrypted" violations per module repo (the #1 noise source, an adoption
blocker).

**Changed:** `requireEncryptedBackend` now PASSES when no backend is declared
(absence = pass). It fires only when a backend IS declared but unencrypted
(including `local`, which has no encrypt concept). The "must declare a
backend" concern is `denyLocalBackend`'s job (opt-in, not in `coreSecurity`).
The two rules are now cleanly complementary.

### Added — `aws_security_group_rule` (legacy standalone SG rule) governance

The legacy `aws_security_group_rule` resource (which handles both ingress and
egress via `type = "ingress" | "egress"`) was ungoverned — surfaced as a
coverage gap on the AWS VPC module dogfood. It is now in `AwsResource` and
mapped to the cloud-neutral `ingress` field (filtering on `type = "ingress"`;
egress rules are skipped). The existing `denyIngress` condition governs it
unchanged, and the `inScope` special-case lets a `denyIngress` rule on
`aws_security_group` cover it (same as the modern `aws_vpc_security_group_
ingress_rule`).

### Migration notes

**Behavior change:** consumers composing `coreSecurity` will see FEWER
`requireEncryptedBackend` violations — specifically, the "no backend declared"
violations on module repos are gone (absence is now pass). Users who relied on
`requireEncryptedBackend` to enforce "must declare a backend" should compose
`denyLocalBackend` (which still flags absence/local). Declared-but-unencrypted
backends are still flagged exactly as before.

## 1.9.1

Two module-following resolver improvements (ROADMAP #8 + #9) that convert
could-not-evaluate findings to definite verdicts. Engine internals — no new
spec DSL vocabulary.

### Changed — engine resolution

- **`count = N` per-index expansion** — a resource with a literal `count = N`
  (N > 0) now expands into N instances (was: followed once). Each instance
  gets `count.index` threaded into its scope (resolves to the instance
  number) and `instanceKey = "<i>"`. A `count = var.n` that resolves to a
  literal expands too; an unresolvable count is still followed once honestly
  (`count.index` refs degrade to could-not-evaluate — never a false verdict).
  `count = 0` skip and `count = 1` single-instance behavior are unchanged.
- **`each.value.<field>` field access** — a `for_each` over a MAP of objects
  now resolves dotted field access on the element (`each.value.port`,
  `each.value.cidr`). A for_each over SCALARS has a non-object element, so
  field access degrades to unresolved (honest — a scalar has no fields).
  Compound interpolations like `name-${each.value.env}` resolve too (the
  `tryEvalConcat` helper was generalized to delegate inner resolution to
  `resolveValue`, which handles sole refs, `each.value.<field>`, and
  conservative ternaries).
- `SOLE_REF` now matches `count.index` (so `resolveRaw` handles it for
  association linking too, not just `resolveValue`).

### Migration notes

Backward-compatible. Resources using `count = N` (N > 1) or
`each.value.<field>` that previously produced could-not-evaluate findings
will now produce definite verdicts (pass or violation) where the indexed/
field value is statically resolvable. No new false positives — the
expansion only fires on resolvable literal counts, and unresolved counts/
fields degrade honestly as before.

## 1.9.0

Closes the optional GCP niche remainder (ROADMAP #6): three `cisGcp` rules +
new vocabulary. Reuses existing conditions (including the v1.7
`requireResource` for the audit-config presence check) — no engine change.

### Added — `cisGcp` preset rules (GCP niche, ROADMAP #6)

- **Cloud Audit Logs config presence** (`require-audit-config`) — a
  `google_project_iam_audit_config` must be declared so admin/data access is
  logged. Uses the v1.7 `requireResource` condition (project-level presence).
  `warn`.
- **GKE Shielded Nodes** (`gke-shielded-nodes`) — `google_container_cluster`
  must enable `shielded_nodes.enabled` (integrity verification at the node
  level, complementing per-instance shielded VMs). `mustBeTrue`, `warn`.
- **BigQuery dataset public access** (`bigquery-no-public-access`) — flags a
  `special_group = "allAuthenticatedUsers"` grant on the standalone
  `google_bigquery_dataset_access` resource OR the dataset's inline
  `access {}` block. Two `denyValue` conditions on one rule (each resource
  type trips only its own — the other attr is absent → pass). `block`.
  NOTE: the inline form catches the FIRST `access {}` block only (the
  flattener recurses into `v[0]`); a multi-block dataset where a later block
  is public is a known gap (needs the multi-block `collect` change).

### Added — vocabulary

- `GcpResource.ProjectIamAuditConfig` (`google_project_iam_audit_config`)
- `GcpAttribute.ShieldedNodesEnabled` (`shielded_nodes.enabled`)
- `GcpAttribute.SpecialGroup` (`special_group`) — standalone BigQuery access
- `GcpAttribute.AccessSpecialGroup` (`access.special_group`) — inline access

### Migration notes

Backward-compatible. Consumers composing `[...coreSecurity, ...cisGcp]` will
see new findings: a `warn` for projects with no audit config, a `warn` for GKE
clusters without shielded nodes, and a `block` for BigQuery datasets granting
`allAuthenticatedUsers`. The `cis-gcp-smoke` fixture's compliant GKE cluster
was updated to set `shielded_nodes { enabled = true }` and a compliant
`google_project_iam_audit_config` was added.

## 1.8.0

Closes the optional Azure niche remainder (ROADMAP #5): three `warn`-effect
`cisAzure` rules + two new `AzureAttribute` members. Reuses existing
conditions — no engine change.

### Added — `cisAzure` preset rules (Azure niche, ROADMAP #5)

- **Cosmos DB local auth** (`cosmos-no-local-auth`) — `azurerm_cosmosdb_account`
  must set `local_authentication_disabled = true` (Entra ID/AAD identity-based
  auth; local keys are a long-lived credential surface). `mustBeTrue`, `warn`.
- **App Service min-TLS** (`app-service-min-tls`) — `azurerm_linux_web_app` /
  `windows_web_app` / `linux_function_app` / `windows_function_app` must enforce
  `site_config.minimum_tls_version = "1.2"`. `mustBeOneOf`, `warn`. (Client-cert
  was deliberately skipped — it is not a universal control and would
  false-violate apps that do not use mTLS.)
- **Storage infrastructure encryption** (`storage-infrastructure-encryption`) —
  `azurerm_storage_account` must enable `infrastructure_encryption_enabled` (a
  second platform-managed encryption layer at rest). `mustBeTrue`, `warn`.

### Added — vocabulary

- `AzureAttribute.LocalAuthenticationDisabled` (`local_authentication_disabled`)
- `AzureAttribute.InfrastructureEncryptionEnabled` (`infrastructure_encryption_enabled`)

### Migration notes

Backward-compatible. Consumers composing `[...coreSecurity, ...cisAzure]` will
see new `warn`-effect findings on Cosmos accounts using key auth, App Services
on a weak TLS floor, and storage accounts without infrastructure encryption.
The `cis-azure-smoke` integration fixture's compliant storage account was
updated to set `infrastructure_encryption_enabled = true`.

## 1.7.0

A feature release: a new project-level condition, two engine resolution
improvements that convert could-not-evaluate findings to definite verdicts,
NACL ingress governance, and two C6 association/policy coverage gaps closed.

### Added — new condition

- **`requireResource(type)`** — the first condition that is NOT per-resource.
  It asserts that at least one resource of `type` exists anywhere in the
  scanned project (a project-level presence check). Canonical case: CIS AWS
  §2.4 "ensure IAM Access Analyzer is enabled" (`aws_accessanalyzer_analyzer`
  must be declared). Evaluated once in a PROJECT pass; violations carry a
  synthetic `<project>:0` location. Pair with `.allResources()`; the rule's
  `.environment()`/`.providerAlias()`/`.region()` filters are ignored for
  this condition. Combines freely with per-resource conditions on the same
  rule. The `cisAws` preset ships `require-access-analyzer` (`warn`).

### Added — engine: `data.aws_iam_policy_document` policy resolution

- The idiomatic Terraform pattern for composing an IAM policy — author
  `statement {}` blocks on a `data "aws_iam_policy_document" "x" {}` and
  wire it via `policy = data.aws_iam_policy_document.x.json` — is now
  resolved end-to-end. `policyFromStatements` parses the data-source form
  (`effect`/`actions`/`not_actions`/`principals { type, identifiers }`/
  `condition { test, variable, values }`) into the same `PolicyInfo` a
  literal-JSON/`jsonencode(...)` policy produces. A cross-file index
  (`buildDataPolicies`, scoped per directory — data sources are
  module-local) lets a consuming resource's data-source ref resolve at
  normalize time. `denyIamWildcard`, `denyPublicPrincipal`, and
  `requireSslOnlyPolicy` now fire on data-source-composed policies instead
  of degrading to could-not-evaluate.

### Added — engine: GCP interpolated IAM member resolution (ROADMAP #5)

- Two conservative changes eliminate the
  `member = "serviceAccount:${google_service_account.default.email}"`
  could-not-evaluate pattern (12 of 14 CNE on the GKE module dogfood):
  - **Resolver** (`tryEvalConcat`): `prefix${sole_ref}suffix` where the
    sole var/local/each ref resolves to a literal → concatenated literal.
    Multi-interpolation, compound inner exprs, and resource-attribute refs
    stay unresolved honestly.
  - **`denyValue` literal-prefix rule** (`denyValueExcludedByLiteral`): the
    change that actually eliminates the GKE CNE. A resource-attribute ref
    is not statically resolvable, but the resolved value always starts with
    `serviceAccount:` and so can never equal a bare denylist scalar like
    `allUsers`. `denyValue` now returns a definite PASS (not CNE) when an
    unresolved expr's single `${...}` block has literal prefix/suffix text
    that rules out every denylist scalar.

### Added — Network ACL (NACL) ingress governance

- The stateless subnet-level firewall is now governed by the EXISTING
  `denyIngress` condition — no new condition kind. The normalize layer
  maps three AWS NACL shapes into the cloud-neutral `ingress` field:
  standalone `aws_network_acl_rule`, inline `aws_network_acl` `ingress {}`
  blocks, and `aws_default_network_acl`. Only INGRESS + ALLOW rules are
  openings (literal `egress=true` and `rule_action`/`action="deny"` are
  skipped; absent/unresolved includes honestly). The `cisAws` preset ships
  `nacl-no-public-ssh-rdp` (`warn`) targeting both the standalone and
  inline forms.

### Added — `cisAws` preset rules

- **`require-access-analyzer`** — project-level presence (`requireResource`,
  `warn`). CIS AWS §2.4.
- **`nacl-no-public-ssh-rdp`** — NACL ingress (`denyIngress`, `warn`).
- **`no-public-secret-policy`** — `aws_secretsmanager_secret_policy` must
  not grant `Principal: "*"` (`denyPublicPrincipal`, `block`). The
  secret-store analog of the IAM-policy `Principal: "*"` rule.

### Changed — C6 literal-name association (gap closed)

- `mustHaveAssociated`/`denyIfAssociated` now link a child that references
  its parent by a LITERAL string matching the parent's Terraform label
  (e.g. `bucket = "data"` for `aws_s3_bucket.data`). `buildAssociations`
  indexes literal-string attrs into a `literalLinks` map; the evaluators
  query it as `literalLinks.get(parent.name)?.has(childType|viaAttr)`. The
  `childType|viaAttr` key prevents unrelated attrs/types from cross-linking.
  The status quo was a false violation on the parent; this was a
  documented C6 gap ("rare; documented in the evaluator").

### Migration notes

Backward-compatible at the DSL level (no existing condition/resource/enum
removed or renamed). Consumers composing `[...coreSecurity, ...cisAws]`
will see **new findings** on this version — expected for a feature release:

- **New `warn`/`block` findings** from the three new `cisAws` rules
  (Access Analyzer absence, NACL public SSH/RDP, public secret policy).
- **could-not-evaluate → definite verdict conversions** that may surface
  new violations on existing configs:
  - `data.aws_iam_policy_document`-composed policies now resolve — a
    wildcard/principal-`*` policy that previously CNE'd now violates.
  - `denyValue` compound interpolations with a literal prefix that rules
    out every denylist scalar now PASS (fewer CNE; no new violations).
- **Fewer false violations** from C6 literal-name linking (children
  referencing parents by literal label no longer false-violate
  `mustHaveAssociated`).

## 1.6.3

### Added — ECS container insights + tfRootDirs fix

**`coreSecurity` (1 new rule):**

- **ECS cluster container insights** — `aws_ecs_cluster` must have
  `setting { value = "enabled" }` for containerInsights (warn). Uses the
  existing `mustEqual` condition on the flattened `setting.value`
  attribute — no new engine condition needed.

**Fixed — `tfRootDirs` in `scaffold.ts`:**

- `dotzen init` no longer detects `modules/` subdirectories as separate
  Terraform roots. Same class of bug as the `findTfFiles` recursive scan
  fixed in v1.4.0. The `ignored()` filter now skips `modules` path
  segments. `env/` subdirectories still detected correctly.

### Added — vocabulary

- `AwsAttribute.EcsSettingName` (`setting.name`)
- `AwsAttribute.EcsSettingValue` (`setting.value`)

### Migration notes

Backward-compatible. Users composing `[...coreSecurity, ...cisAws]` will
see new `warn`-effect findings on ECS clusters without container insights
enabled. `dotzen init` on projects with `modules/` subdirectories no
longer creates spurious root entries in `dotzen.json`.

## 1.6.2

### Added — remaining ungoverned VPC types + WAFv2 on ALB (ROADMAP #5)

- **6 VPC-specific resource types** added to `AwsResource` (verified
  against provider docs): `aws_vpc_block_public_access_exclusion`,
  `aws_vpc_block_public_access_options`, `aws_vpc_dhcp_options`,
  `aws_vpc_dhcp_options_association`, `aws_vpn_gateway_attachment`,
  `aws_vpn_gateway_route_propagation`. Eliminates the remaining 6
  ungoverned entries from the AWS VPC module dogfood.

- **WAFv2 Web ACL on ALB** — new `cisAws` rule using
  `mustHaveAssociated(AwsResource.Wafv2WebAclAssociation,
AwsAttribute.ResourceArn)`. No new engine condition needed — the
  existing `resolvedRef` mechanism already handles ARN-based resource
  attribute references (`resource_arn = aws_lb.web.arn` resolves to
  `{type: 'aws_lb', name: 'web'}` via `refAtBottom`).

- New vocabulary: `AwsAttribute.ResourceArn` (`resource_arn`).

### Migration notes

Backward-compatible. Users composing `[...coreSecurity, ...cisAws]` will
see new `warn`-effect findings on ALBs without a WAFv2 Web ACL
association. The VPC types are recognized (not ungoverned) but not
governed by any rule — no new violations from them.

## 1.6.1

### Fixed — blind spots found in AI-generated code testing

Tested dotzen against 3 AI-style Terraform fixtures (deliberately including
common AI mistakes: missing encryption, hardcoded secrets, public resources,
inline IAM policies, missing tags, absent state encryption). Found and fixed
7 blind spots:

**`coreSecurity` (3 new rules + 2 broadened):**

- **`requireEncryptedBackend`** now in `coreSecurity` (was only in
  framework packs). Catches AI configs with no `terraform {}` block.
- **`denyLiteral` on RDS password** — `aws_db_instance.password` must be a
  reference, not a literal. Catches `password = "SuperSecret123!"`.
- **`denyIamWildcard` + `denyPublicPrincipal`** broadened to also target
  `aws_iam_role_policy` and `aws_iam_user_policy` (was only on
  `aws_iam_policy`). Catches wildcard inline policies that previously
  escaped the `denyIamWildcard` rule.

**`cisAzure` (1 new rule):**

- **NSG `denyIngress`** on `azurerm_network_security_group` — Azure NSG
  public SSH/RDP now caught by `cisAzure` (was only in `coreSecurity`
  for AWS `SecurityGroup`).

**`cisGcp` (1 new rule):**

- **Compute instance `denyBlockPresence`** on `access_config` — GCP
  compute instances with public IPs now caught by `cisGcp` (was only in
  the realistic-gcp fixture's local spec).

### AI-style test fixtures

3 new integration test fixtures created:

- `tests/integration/fixtures/ai-style-aws/` — 15 deliberate AI mistakes
- `tests/integration/fixtures/ai-style-azure/` — 15 deliberate AI mistakes
- `tests/integration/fixtures/ai-style-gcp/` — 15 deliberate AI mistakes

### Migration notes

Backward-compatible. Users composing `[...coreSecurity, ...cisAws/Azure/Gcp]`
will now see **new violations** on configs that previously passed silently:
unencrypted state backends, hardcoded RDS passwords, wildcard inline IAM
policies, Azure NSGs with public SSH, and GCP compute instances with public
IPs. Review these — they were real blind spots.

## 1.6.0

### Added — `denyIfAssociated` condition (new engine capability)

New cross-resource condition: `denyIfAssociated(childType, via)` — the
inverse of `mustHaveAssociated`. Flags a resource if a separate
`childType` resource references it via the `via` attribute.

```ts
rule()
  .resource(AwsResource.IamUser)
  .denyIfAssociated(AwsResource.IamUserPolicy, AwsAttribute.User)
  .onViolation(Effect.Warn)
  .message('IAM users must not have inline policies')
```

Reuses the existing association index built by `buildAssociations` — zero
performance cost. Degrades to `couldNotEvaluate` when the `via` attribute
is an unresolvable var/local ref (same honest-degrade behavior as
`mustHaveAssociated`).

### Added — IAM inline policy rules (coreSecurity)

2 new `coreSecurity` rules using `denyIfAssociated`:

- **IAM user no inline policies** — `aws_iam_user` must not have an
  associated `aws_iam_user_policy` (warn). Managed policies are the
  preferred pattern — they're auditable, reusable, and version-controlled.
- **IAM role no inline policies** — `aws_iam_role` must not have an
  associated `aws_iam_role_policy` (warn). Same rationale.

### Added — vocabulary

- `AwsResource.EcrLifecyclePolicy` (`aws_ecr_lifecycle_policy` — from v1.5.3)
- `AwsAttribute.Repository` (`repository` — ECR lifecycle policy links to
  the repository by name)
- `AwsAttribute.User` (`user` — IAM user policy links to the user by name)
- `AwsAttribute.Role` (`role` — IAM role policy links to the role by name)
- `AwsAttribute.Group` (`group` — IAM group policy links to the group by
  name, reserved for future use)

### Migration notes

Backward-compatible — no existing `.zen/spec.ts` needs changes.
`denyIfAssociated` is a new condition type, additive to the DSL. Users
composing `[...coreSecurity, ...cisAws]` will see new `warn`-effect
findings on IAM users and roles with inline policies. Review the findings
— inline policies are a legitimate but discouraged pattern; migrate to
managed policies where possible.

## 1.5.3

### Added — batch 3 rules for expanded vocabulary (ROADMAP #6)

3 new preset rules:

**`coreSecurity` (1 new rule):**

- **RDS cluster encryption** — `aws_rds_cluster` must have
  `storage_encrypted = true` (block). Complements the existing RDS
  instance encryption rule — Aurora clusters use `aws_rds_cluster`, not
  `aws_db_instance`.

**`cisAws` (2 new rules):**

- **S3 bucket versioning** — `aws_s3_bucket` must have an associated
  `aws_s3_bucket_versioning` resource (warn). Protects against accidental
  deletes and ransomware.
- **ECR lifecycle policy** — `aws_ecr_repository` must have an associated
  `aws_ecr_lifecycle_policy` resource (warn). Prevents stale vulnerable
  images from accumulating.

### Added — vocabulary

- `AwsResource.EcrLifecyclePolicy` (`aws_ecr_lifecycle_policy`)
- `AwsAttribute.Repository` (`repository` — ECR lifecycle policy links to
  the repository by name)

### Migration notes

Backward-compatible — no existing `.zen/spec.ts` needs changes. The new
rules are additive to the preset packs. Users composing
`[...coreSecurity, ...cisAws]` will see new `warn`-effect findings on S3
buckets without versioning and ECR repos without lifecycle policies, plus
`block` findings on unencrypted RDS clusters.

**Item 6 status:** all feasible rules shipped. Remaining items (IAM user
no inline policies, WAFv2 Web ACL on ALB, ECS container insights) need
new engine condition types — future work.

## 1.5.2

### Fixed — Azure deprecated-resource verification against Go source

Verified all 52 "deprecated but real" Azure enum values against the actual
azurerm provider Go `ResourcesMap` registration files:

- **16 exact match** — confirmed real, kept as-is.
- **10 renamed** — generic type replaced by specific subtypes. Removed the
  generic entry and added the real subtypes:
  - `azurerm_metric_alert` → `azurerm_monitor_metric_alert`
  - `azurerm_policy_assignment` → 4 scoped variants
  - `azurerm_policy_exemption` → 4 scoped variants
  - `azurerm_automation_variable` → `azurerm_automation_variable_string` +
    `azurerm_automation_variable_int` + `azurerm_automation_variable_bool`
  - `azurerm_traffic_manager_endpoint` → 4 endpoint types
  - `azurerm_sentinel_data_connector` → 2 specific data connector types
  - `azurerm_stream_analytics_function` → kept as specific subtypes exist
  - `azurerm_stream_analytics_output` → kept as specific subtypes exist
  - `azurerm_data_factory_*` → kept as specific subtypes exist
- **26 completely removed from provider** — dead enum values that can
  never match real HCL. Removed: `azurerm_mariadb_*` (Azure retired MariaDB),
  `azurerm_mysql_server` (deprecated single-server, replaced by
  `azurerm_mysql_flexible_server`), `azurerm_monitor_log_profile` (API
  changed), `azurerm_key_vault_managed_hsm` + roles (removed from
  provider), `azurerm_hdinsight_ml_services/rserver/storm` (unmaintained
  HDInsight variants), and others.

Net: Azure enum 318 → 302 members, 100% verified against Go source.

**Preset fix:** `cis-azure.ts` `MysqlServer` → `MysqlFlexibleServer`
(the deprecated `azurerm_mysql_server` was removed from the provider;
`azurerm_mysql_flexible_server` is the current resource).

### Migration notes

Backward-compatible — no existing `.zen/spec.ts` needs changes. If a spec
referenced `AzureResource.MysqlServer`, it would have been a compile error
(the enum member was removed). The preset packs have been updated to
reference `MysqlFlexibleServer` instead. Users who had custom rules on
`azurerm_mysql_server` should update to `azurerm_mysql_flexible_server`.

## 1.5.1

### Added — batch 2 rules for expanded vocabulary (ROADMAP #6)

4 new preset rules governing previously-ungoverned resource types:

**`coreSecurity` (2 new rules):**

- **DynamoDB encryption at rest** — `aws_dynamodb_table` must have
  `server_side_encryption { enabled = true }` (block). Uses existing
  `AwsAttribute.ServerSideEncryptionEnabled`.
- **DynamoDB point-in-time recovery** — `aws_dynamodb_table` must have
  `point_in_time_recovery { enabled = true }` (warn). Uses existing
  `AwsAttribute.PointInTimeRecoveryEnabled`.

**`cisAws` (2 new rules):**

- **S3 access logging** — `aws_s3_bucket` must have an associated
  `aws_s3_bucket_logging` resource (warn). Uses `mustHaveAssociated`
  via the `bucket` attribute.
- **ALB access logging** — `aws_lb` must have `access_logs.enabled = true`
  (warn). Uses existing `AwsAttribute.AccessLogsEnabled`.

### Migration notes

Backward-compatible — no existing `.zen/spec.ts` needs changes. The new
rules are additive to the preset packs. Users composing
`[...coreSecurity, ...cisAws]` will see new `warn`-effect findings on S3
buckets without logging, ALBs without access logs, and DynamoDB tables
without encryption/PITR. Review the new findings — they were silent passes
before.

## 1.5.0

### Fixed — dogfood-driven improvements from real-world Terraform modules

Ran dotzen v1.4.3 against three popular HashiCorp/community Terraform
modules (terraform-aws-vpc, Azure/terraform-azurerm-aks,
terraform-google-kubernetes-engine). Findings drove four fixes:

**False positives eliminated — config-flag variables (breaking for
`denyInsensitiveVariable`):**

Variables whose name contains a secret-like word (PASSWORD, SECRET, KEY,
TOKEN) but ends with a config-flag suffix (`_enabled`, `_disabled`,
`_interval`, `_timeout`, `_count`, `_mode`, `_provider`, `_addon`,
`_via_dns`, `_max_length`, `_min_length`) are now skipped by
`denyInsensitiveVariable`. These are feature flags, not secrets — e.g.
`secret_rotation_enabled`, `enable_secret_manager_addon`,
`dns_enable_k8s_tokens_via_dns`. This eliminates 6 false-positive
violations across the Azure AKS and GCP GKE modules.

`denyPlaintextLocalSecret` is NOT affected — a local named
`secret_rotation_enabled = "my-password"` is still suspicious.

**`UTILITY_TYPES` expanded — `null_resource`, `time_sleep`, `tls_*`:**

Added `null_resource`, `time_sleep`, `tls_private_key`,
`tls_self_signed_cert`, `tls_locally_signed_cert` to `UTILITY_TYPES`.
These are Terraform utility/provider resources with no security surface.
Previously surfaced as ungoverned noise (7 entries on the Azure AKS
module alone). Now silently skipped.

**Data source vocabulary expanded:**

Added 18 new `DataResource` enum members for commonly-used data sources
that previously surfaced as ungoverned:

- AWS: `aws_caller_identity`, `aws_partition`, `aws_region`,
  `aws_availability_zones`, `aws_iam_policy_document`, `aws_eks_cluster`,
  `aws_ssm_parameter`, `aws_sns_topic`, `aws_subnet`, `aws_vpc`,
  `aws_security_group`.
- Azure: `azurerm_client_config`, `azurerm_resource_group`,
  `azurerm_virtual_network`, `azurerm_subnet`,
  `azurerm_log_analytics_workspace`, `azurerm_user_assigned_identity`.
- GCP: `google_compute_zones`, `google_container_engine_versions`,
  `google_compute_subnetwork`, `google_client_config`,
  `google_client_openid_userinfo`.

**Azure vocabulary — `azapi_update_resource`:**

Added `azapi_update_resource` to `AzureResource`. This is a real Azure
provider resource used by AKS modules for imperative post-create API
updates (node pool version, DNS config, proxy config). Previously
surfaced as ungoverned (5 instances on the Azure AKS module).

### Dogfood results (before → after)

| Module    | Violations | CNE         | Ungoverned  |
| --------- | ---------- | ----------- | ----------- |
| AWS VPC   | 0 → 0      | 2 → 2       | 13 → 8      |
| Azure AKS | 5 → 2      | 1 → 1       | 25 → 2      |
| GCP GKE   | 4 → 2      | 14 → 14     | 8 → 4       |
| **Total** | **9 → 4**  | **17 → 17** | **46 → 14** |

- 5 false-positive violations eliminated (config-flag variables).
- 32 ungoverned entries eliminated (utility types + data sources + azapi).
- Remaining CNE: 2 AWS (data-source-based IAM policies — legitimately
  unresolvable), 1 Azure (compound ternary), 14 GCP (interpolated IAM
  members + complex firewall expressions — future improvement).
- Remaining ungoverned: 8 AWS (VPC-specific types like
  `aws_vpc_dhcp_options`, `aws_vpn_gateway_route_propagation`), 2 Azure
  (`azurerm_monitor_data_collection_rule`), 4 GCP (`kubernetes_config_map`
  — Kubernetes provider, not cloud provider).

### Migration notes

Backward-compatible — no existing `.zen/spec.ts` needs changes. The
config-flag suffix skip in `denyInsensitiveVariable` may cause
previously-flagged violations on variables like `secret_rotation_enabled`
to disappear. These were false positives — review to confirm the variable
is indeed a config flag, not a secret value.

## 1.4.3

### Fixed — CHANGELOG formatting

Prettier compliance fix for `CHANGELOG.md` (missing blank line after
list-intro paragraph in the 1.4.2 entry). No code changes.

## 1.4.2

### Fixed — ref-branch ternary resolution (ROADMAP next-steps #2)

The conservative ternary evaluator now resolves sole-ref branches through
scope. Previously, a ternary like `${local.is_prod ? 30 : var.retention}`
where the false branch is a reference (not a scalar literal) degraded to
`couldNotEvaluate` — even when `var.retention` had a default value.

The chosen branch is now resolved via `resolveValue`, which handles:

- Sole `var.*` / `local.*` refs → follows through scope chains
- Nested ternaries → evaluates them
- Comparison locals → resolves via `tryEvalComparison`

Compound branch expressions (`var.x * 2`, `coalesce(...)`, function calls)
stay unresolved — conservative, never a guess.

This eliminates the #1 `couldNotEvaluate` source across all 3 cloud
fixtures. The realistic-rds and realistic-aws fixtures now report
`couldNotEvaluate: 0` (was 1 each).

5 new unit tests pin the behavior: ref branch with default, ref branch
true-path, local chain (var→local→literal), no-default (still unresolved),
compound expression (still unresolved).

### Migration notes

Backward-compatible — no existing `.zen/spec.ts` needs changes. Configs
that previously produced `couldNotEvaluate` on ternary-with-ref-branch
patterns will now produce **definite verdicts** (passes or violations)
where the ref resolves to a literal. Review newly-surfaced violations —
they reflect values that were always there but previously unresolvable.

## 1.4.1

### Added — first batch of rules for the expanded vocabulary (ROADMAP #1)

7 new preset rules governing previously-ungoverned resource types:

**`coreSecurity` (4 new rules):**

- **CloudWatch log retention** — `aws_cloudwatch_log_group` must set
  `retention_in_days` (warn). AI-generated configs often omit retention,
  leaving logs to accumulate forever.
- **SQS queue KMS encryption** — `aws_sqs_queue` must set
  `kms_master_key_id` (warn). Queue messages should be encrypted at rest.
- **SNS topic KMS encryption** — `aws_sns_topic` must set
  `kms_master_key_id` (warn). Topic messages should be encrypted at rest.
- **EFS encryption** — `aws_efs_file_system` must have `encrypted = true`
  (block). Aligns with the existing EBS/EC2 encryption controls.

**`cisAws` (1 new rule):**

- **EKS node group no direct SSH** — `aws_eks_node_group` must not have a
  `remote_access {}` block (block). SSM Session Manager provides audited
  access without opening SSH to nodes.

**`cisGcp` (1 new rule):**

- **GKE Workload Identity** — `google_container_cluster` must have a
  `workload_identity_config {}` block (block). Pods authenticate as
  their own identity, not the node service account.

### Added — vocabulary

- `AwsAttribute.RetentionInDays` (`retention_in_days`)
- `AwsAttribute.KmsMasterKeyId` (`kms_master_key_id`)
- `Block.RemoteAccess` (`remote_access` — EKS node group SSH block)
- `Block.WorkloadIdentityConfig` (`workload_identity_config` — GKE)

### Migration notes

Backward-compatible — no existing `.zen/spec.ts` needs changes. The new
rules are additive to the preset packs. Users composing
`[...coreSecurity, ...cisAws]` will see new `warn`-effect findings on
CloudWatch/SQS/SNS resources without retention/encryption, and `block`
findings on EKS node groups with SSH or GKE clusters without Workload
Identity. Review the new findings — they were silent passes before.

## 1.4.0

### Added — conservative ternary: bare-ref boolean conditions (ROADMAP #3)

The conservative ternary evaluator now resolves the common AI-generated
pattern `local.is_prod = var.env == "prd"` followed by
`${local.is_prod ? true : false}`. Previously, a bare-ref ternary
condition (no inline `==`/`!=`) degraded to `could-not-evaluate` even
when the local stored a comparison result.

- New `tryEvalComparison()` helper evaluates `${ref (==|!=) scalar}`
  (no ternary) — used when a local's scope entry IS a comparison
  interpolation.
- `tryEvalTernary()` extended: when the inline-compare regex fails, a
  bare-ref condition `^(var|local)\.\w+$` is tried. The ref resolves
  via three fallbacks: (a) scope entry is a comparison interpolation →
  `tryEvalComparison`; (b) scope entry is a boolean literal → use
  truthiness; (c) `resolveRaw` → boolean literal. Non-boolean literals
  (strings/numbers) stay unresolved — Terraform forbids them as
  conditions, so dotzen refuses to guess.
- 5 new unit tests + 3 integration tests pin the behavior.

### Added — `UTILITY_TYPES` silently-skipped set (ROADMAP #4)

Terraform built-in utility resources (`random_password`, `random_string`,
`random_id`, `random_uuid`, `random_shuffle`, `random_pet`,
`random_integer`, `random_bytes`, `terraform_data`) are now silently
skipped in `collectUngoverned` — neither governed nor surfaced as a
coverage gap. These resources have no security surface; reporting them
as ungoverned was noise. 3 unit tests prove: real gaps still surface,
utilities don't, `data.random_*` also skipped.

### Added — vocabulary expansion + aws.ts split (ROADMAP #1/#2)

- **AWS enums extracted to `src/vocabulary/aws.ts`** — mirrors the
  existing `azure.ts`/`gcp.ts`/`data.ts` pattern. `index.ts` halved
  from 325 → 166 lines. Barrel re-exports preserve the public API.
- **`AwsResource` grew from 57 → 484 members** (verified 100% against
  the HashiCorp AWS provider docs — 1678 resources). Covers VPC/network,
  IAM, storage, compute, monitoring, Route53/ACM, EKS/ECS, RDS variants,
  EFS/FSx, KMS/Secrets/SSM, CloudTrail/Config, SQS/SNS/Kinesis,
  EventBridge, ALB/NLB, Lambda, Elastic Beanstalk/AppRunner/Lightsail,
  Glue/Athena/EMR/Step Functions, CloudFront/WAF/Shield/GAX, DynamoDB/
  ElastiCache/MQ/MSK, VPC Lattice/Verified Access/Network Firewall,
  SES/Pinpoint/Connect, Backup/DR, RAM/Macie/GuardDuty/Detective/
  SecurityHub/Inspector, Organizations/SSO/Transfer, AppConfig/Amplify.
- **`AzureResource` grew from 19 → 318 members** (266 verified against
  Azure provider docs, 52 deprecated-but-real kept intentionally).
  Covers networking, compute, storage, databases, containers, IAM,
  key vault, security, backup/recovery, event-grid/service-bus/event-hub,
  API management, app service, resource groups/policy.
- **`GcpResource` grew from 7 → 201 members** (verified 100% against
  GCP provider docs — 1465 resources with IAM expansion). Covers compute,
  networking, storage, IAM, SQL, GKE, KMS, cloud-run, pub-sub/eventarc/
  tasks, bigquery/dataflow/dataproc/composer, spanner/firestore/
  memorystore, cloudbuild/clouddeploy, secret-manager, network-security,
  VPC-SC, apigateway/apigee, logging/monitoring, vertex-AI, binary-
  authorization/artifact-registry.
- **Total recognized types: 1003** (was 83). Ungoverned noise on real
  module repos drops from ~50% to <5%. All enum values verified against
  actual provider documentation.

### Fixed — `findTfFiles` recursive scan causing duplicate violations

`findTfFiles` in `parse.ts` was using `fs.readdirSync(dir, { recursive:
true })` — the recursive scan discovered `.tf` files in `modules/`
subdirectories directly AND `followModules` re-normalized them via
`module {}` calls, producing duplicate violations on governed resources
inside local modules. Fixed: non-recursive scan (top-level `.tf` files
only), matching Terraform's own root-module loading behavior.

### Added — realistic AI-style integration test fixtures (ROADMAP #5/#6)

Four comprehensive AI-generated Terraform fixtures wired as permanent
integration tests in `check.test.ts`:

- **`realistic-rds/`** — RDS + SG + KMS + IAM + CloudWatch + SSM +
  `random_password`, with `local.is_production = var.environment == "prd"`
  ternary pattern, `merge()` tags, and a ref-branch ternary
  `couldNotEvaluate` case.
- **`realistic-aws/`** — VPC + subnet + IGW + SG + RDS + KMS + IAM +
  S3 + CloudWatch + Lambda + `random_password` + local module call +
  `aws_prometheus_workspace` (deliberately ungoverned).
- **`realistic-azure/`** — Resource group + VNet + NSG + storage +
  MSSQL + Key Vault + AKS + web app + Log Analytics + IAM + local
  module + `azurerm_iot_security_solution` (deliberately ungoverned).
- **`realistic-gcp/`** — VPC + subnetwork + firewall + GCS + Cloud SQL +
  GKE + KMS + service account + Cloud Run + Pub/Sub + `random_id` +
  local module + `google_workflows_workflow` (deliberately ungoverned).

Each fixture exercises: ternary evaluation, `UTILITY_TYPES` silent skip,
module-following, tag/label resolution, ungoverned surface, and
`couldNotEvaluate` honest degrade. Pinned assertions per cloud.

### Migration notes

Backward-compatible — no existing `.zen/spec.ts` needs changes. The
ternary extension may cause **previously-`couldNotEvaluate` findings to
become definite verdicts** where `local.is_prod = var.env == "prd"`
patterns now resolve (intended — they were false negatives before). The
vocabulary expansion causes previously-ungoverned resources to be
recognized (not surfaced as coverage gaps) — no new violations unless
a rule targets them. The `findTfFiles` fix eliminates duplicate
violations on resources inside local `modules/` subdirectories.

To adopt:

- Upgrade `version` in `dotzen.json` to `"1.4.0"`.
- Pin CI to `npx @dotzen/dotzen@1.4.0 check`.

## 1.3.0

### Added — stable author-chosen rule IDs

Rules can now have a stable, human-readable ID for use in ignore directives
and JSON output — safe across reorders, unlike the auto-generated positional
`rule-N`:

```ts
rule()
  .id('no-public-ssh')
  .resource(AwsResource.SecurityGroup)
  .denyIngress(Port.SSH)
  .message('SSH must not be open')
```

Then in Terraform:

```hcl
# dotzen:ignore no-public-ssh: bastion host — SSH is intentional
resource "aws_security_group" "bastion" { ... }
```

- `.id()` is **optional** — if not set, dotzen auto-generates `rule-N` (backward compatible).
- Must match `[a-z][a-z0-9-]*` and be unique within the spec (validated at load time).
- The ignore directive regex now accepts any stable ID, not just `rule-\d+`.
- **Why:** positional `rule-N` IDs are fragile — reordering rules shifts IDs,
  silently suppressing the wrong rule. A stable ID makes per-rule ignores safe.

## 1.2.0

### Added — ungoverned-resource telemetry

Resources whose type is not in dotzen's closed vocabulary (`KNOWN_TYPES`)
were previously silently skipped. They are now collected and surfaced as a
**`NOT GOVERNED (vocabulary gap)`** section in terminal output, and as an
`ungoverned` array in JSON output. Each entry shows `{type, name, file, line}`.

A silent skip is worse than an honest gap — users now see exactly which
resources dotzen can and cannot govern. The `CheckReport` interface gains
a `ungoverned` field (additive — existing JSON consumers that ignore
unknown fields are unaffected; the frozen-schema test now includes it).

### Added — per-rule ignore directives

`# dotzen:ignore` now supports an optional ruleId to suppress ONLY that
rule on the block, while keeping other rules' findings:

```hcl
# dotzen:ignore rule-5: bastion host — SSH is intentionally public
resource "aws_security_group" "bastion" {
  ingress { ... }
}
```

- `# dotzen:ignore rule-5: <reason>` — suppresses only `rule-5` on this block.
- `# dotzen:ignore: <reason>` — suppresses ALL rules on this block (unchanged).
- `# dotzen:ignore` — suppresses ALL rules, no reason (unchanged).

The `IgnoreDirective` interface gains an optional `ruleId` field. The
filter in `check.ts` checks all-block ignores first (fast `Set` lookup),
then per-rule ignores by `(file, line, ruleId)` match.

### Migration notes

Backward-compatible — no existing `.zen/spec.ts` needs changes. The new
`ungoverned` field in `CheckReport` is additive. The per-rule ignore syntax
is a superset of the existing syntax (no ruleId = suppress all, as before).

To see ungoverned resources:

```bash
npx @dotzen/dotzen@1.2.0 check
# The output now includes a "NOT GOVERNED (vocabulary gap)" section if any
# resources have types not in dotzen's vocabulary.
```

To suppress a single rule on a block:

```hcl
# dotzen:ignore rule-3: known exception — this bucket hosts a public CDN
resource "aws_s3_bucket" "cdn" { ... }
```

## 1.1.0

### Changed — CIS presets are now composable additions to coreSecurity

**Breaking for CIS preset users.** The three CIS packs (`cisAws`,
`cisAzure`, `cisGcp`) previously contained standalone rules that
duplicated `coreSecurity` (network, encryption, IAM, secrets, tags,
provisioners). Composing `[...cisAws, ...pciDss]` produced **duplicate
violations** — the same resource flagged twice under different ruleIds.

All 8 preset packs now compose on top of `coreSecurity`:

```ts
// Before (v1.0.x) — standalone, duplicating coreSecurity:
import { cisAws } from '@dotzen/dotzen'
export const spec = [...cisAws]

// After (v1.1.0) — composable, no duplicates:
import { coreSecurity, cisAws } from '@dotzen/dotzen'
export const spec = [...coreSecurity, ...cisAws]

// Mix CIS + framework packs without duplicate violations:
import { coreSecurity, cisAws, pciDss } from '@dotzen/dotzen'
export const spec = [...coreSecurity, ...cisAws, ...pciDss]
```

Rule count changes:

- `cisAws`: 23 → 6 (stripped 17 shared with coreSecurity)
- `cisAzure`: 17 → 15 (stripped 2 shared: secrets/provisioners)
- `cisGcp`: 21 → 18 (stripped 3 shared: secrets/provisioners)

New test: `no duplicate messages between coreSecurity and CIS packs` —
guards against regression.

### Migration

If you used a CIS pack standalone in v1.0.x:

```ts
// v1.0.x:
export const spec = [...cisAws]

// v1.1.0 — add coreSecurity to keep the same coverage:
import { coreSecurity, cisAws } from '@dotzen/dotzen'
export const spec = [...coreSecurity, ...cisAws]
```

If you used a framework pack (`pciDss`, `soc2`, etc.) with `coreSecurity`,
no change needed — those were already composable.

## 1.0.1

### Added — composable framework presets + GDPR/LGPD data residency

- **Composable framework preset packs** — five new `Rule[]` exports alongside
  the per-cloud CIS starters, designed to be spread as `coreSecurity` + a
  framework layer:
  - `coreSecurity` (18 rules) — the 80% shared across all frameworks.
  - `pciDss` (14 rules) — PCI DSS v4.0: encrypt ALL stores, S3 block flags,
    backup ≥30d, encrypted state, no drift hiding, DynamoDB PITR.
  - `soc2` (8 rules) — SOC 2 TSC: change mgmt, encrypted state, ECR scan,
    CloudTrail log validation.
  - `nist80053` (15 rules) — NIST 800-53: IAM password policy, additional
    encryption, no drift hiding, version pinning, state encryption.
  - `dataProtection` (12 rules) — GDPR/LGPD: encrypt ALL stores, S3 block,
    RDS not-public, data-class tagging, encrypted state, no drift hiding.
- **`denyNonApprovedRegion(...regions)` condition** — flags a resource whose
  provider region is not in the approved list. Closes the GDPR/LGPD
  data-residency gap. `providerRegions()` extracts `region` from `provider {}`
  blocks; `NormalizedResource.providerRegion` resolves per-alias (incl. module
  `providers` map remapping). Unknown region → could-not-evaluate (never a
  false pass). The `dataProtection` preset includes commented-out examples
  for both GDPR (EU) and LGPD (Brazil).
- **`.region(...approved)` scoping** on `RuleBuilder` — fail-open filter
  (mirror `.environment` / `.providerAlias`).

### Changed — dependency security

- **Upgraded eslint 9 → 10.** `brace-expansion` DoS
  (GHSA-mh99-v99m-4gvg) had no patched 1.x version; the fix required
  `minimatch@10+` → `eslint@10`. `eslint-plugin-security` is incompatible
  with eslint 10 and only produced pre-existing warnings — dropped it.
  `semgrep` + `gitleaks` (the real security gates) remain in CI.
- **npm audit: 0 vulnerabilities.**

### Migration notes

Backward-compatible — no existing `.zen/spec.ts` needs changes. The new
presets + `denyNonApprovedRegion` are additive. To adopt:

```ts
import { coreSecurity, pciDss } from '@dotzen/dotzen'
export const spec = [...coreSecurity, ...pciDss]
```

## 1.0.0

The first stable release. The engine is feature-complete for static Terraform
governance across AWS, Azure, and GCP, with 492 unit + 34 integration tests.
The JSON output schema is frozen (`schemaVersion: 1`); inline ignore
directives suppress known-acceptable findings; curated CIS preset packs drop
into any spec; and CI integration templates ship for GitHub Actions + GitLab CI.

### Added — new rule conditions (20+)

**Resource-surface conditions:**

- `denyProvisioner(...names)` — flags `provisioner "local-exec"` /
  `"remote-exec"` / `"file"` (arbitrary command execution on apply/destroy).
  `Provisioner` enum added (`LocalExec`, `RemoteExec`, `File`).
- `denyIgnoreChanges(...attrs)` — flags `lifecycle { ignore_changes = [...] }`
  hiding drift on security-critical attributes. `LifecycleAttribute` enum
  added (`PreventDestroy`, `CreateBeforeDestroy`, `IgnoreChanges`).
- `denyPlaintextConnectionSecret()` — flags a `connection {}` block with a
  plaintext secret (`private_key` / `password` / `token`). Reuses the
  engine's secret-name pattern.
- `providerAlias(X)` scoping — a rule can target resources pinned to a
  provider alias (`provider = aws.dr` → `.providerAlias('dr')`). Extracted
  on the resource AND threaded through module `providers = { aws = aws.dr }`
  maps (#13, closes #9 across module boundaries).

**Output-surface conditions:**

- `denyInsensitiveSecretOutput(...secretAttrs)` — flags an `output` whose
  `value` references a secret-bearing attribute (e.g.
  `aws_db_instance.master_password`) without `sensitive = true`. Supports
  multi-segment data-source attrs (`data.aws_ssm_parameter.value`).

**Binding-surface conditions (variables + locals):**

- `denyInsensitiveVariable()` — flags a secret-looking `variable` (name
  matches PASSWORD/SECRET/KEY/TOKEN/CREDENTIAL) without `sensitive = true`.
- `denyPlaintextLocalSecret()` — flags a `locals` entry with a secret-shaped
  name and a plaintext literal value.

**Settings-surface conditions (terraform block):**

- `requireExactTerraformVersion()` — `required_version` must be an exact pin
  (`= X.Y.Z`), not floating.
- `denyFloatingProviderVersion(...names)` — each named provider's
  `required_providers` version constraint must be pinned (`=` or `~>`).
- `requireEncryptedBackend()` — the state backend must be declared and
  encrypted (`encrypt = true`).
- `denyLocalBackend()` — forbids `backend "local"` (or absent = local
  default).

**Module-call-surface conditions:**

- `denyFloatingModuleVersion()` — a registry module's `version` must be
  pinned (`=` or `~>`); local modules (`./`/`../`) are never flagged.

### Added — parser & normalization

- **Provider `default_tags` / `default_labels` inheritance.** A provider's
  `default_tags { tags = { … } }` (AWS/Azure) or `default_labels { labels }`
  (GCP) merges into every resource's tag set. Threaded through
  `followModules` so child modules inherit the root's defaults (Terraform
  provider inheritance). Fixes a false-violation on tagless resources whose
  tags come from the provider.
- **Resource `count = 0` / `for_each`-empty skip.** A resource with
  `count = 0` or a `for_each` resolving to an empty collection is skipped
  silently (no false violation on a disabled resource). Unresolvable
  `count`/`for_each` followed once (honest).
- **Resource `for_each` per-element expansion.** A resource with a resolvable
  `for_each` is expanded into one `NormalizedResource` per element, with
  `each.key`/`each.value` threaded into a per-instance scope. Violations
  show `type.name[key]` to distinguish instances. Association logic uses
  the base address (honest — can't statically name an instance).
- **`dynamic` blocks beyond ingress/egress.** A `dynamic "settings" { … }`
  on an App Service / GCP resource is expanded into `settings.*` attributes
  (for any block name except ingress/egress/tags, which have dedicated
  extractors). `mustHaveBlock`/`denyBlockPresence` see the block.
- **Data sources as governed resources.** `data "aws_ami" "x" {}` is
  normalized as a `NormalizedResource` with type `data.aws_ami`. The full
  condition set applies (e.g. `listMustInclude` on `owners`). `DataResource`
  - `DataAttribute` enums added. A `data` block is a READ query — governance
    is over the query (filters/args), not the fetched object.
- **Conservative ternary evaluation.** `resolveValue` now evaluates the safe
  form `${<ref> (==|!=) <scalar> ? <scalar> : <scalar>}` — a strict-equality
  ternary whose ref resolves to a literal and whose branches are both scalar
  literals. Anything compound stays unresolved (could-not-evaluate, never a
  guess). Unblocks definite verdicts on `var.env == "prod" ? true : false`.
- **Meta-arg filtering.** `count`/`for_each`/`depends_on`/`provider` are
  excluded from attribute harvesting (no longer leak as pseudo-attributes).
  `lifecycle` is kept (a nested block → `lifecycle.*` attributes for rules).

### Added — product surface (1.0 blockers)

- **Inline ignore directives (`# dotzen:ignore`).** A `# dotzen:ignore` or
  `// dotzen:ignore` (optionally `: <reason>`) comment suppresses ALL findings
  on the block it precedes (or trails on the same line). Matched by
  `(physicalFile, blockLine)`. Threaded through module files (an ignore in
  a module file suppresses findings from every instantiation).
- **Frozen JSON output schema.** `renderJson` emits `schemaVersion: 1` at the
  top. The top-level fields (`schemaVersion`, `violations`, `passed`,
  `couldNotEvaluate`, `requiresApproval`) and per-entry fields are pinned by a
  schema-stability test. Additive fields are OK; a removal/rename is a bump.
- **Performance verified.** A synthetic benchmark (100 root files, 1000
  direct resources + 100 module calls = 1202 resources) completes in ~195ms.
  No parse cache needed.

### Added — curated preset packs

**Per-cloud CIS starters** (`Rule[]` exports):

- `cisAws` (23 rules) — network exposure, encryption at rest (RDS/EBS/EC2/
  Redshift/ElastiCache), KMS rotation, S3 public access, IAM least privilege,
  CloudTrail audit logging, RDS backup retention + not-public, ECR scan,
  tags, secrets hygiene, provisioners.
- `cisAzure` (17 rules) — storage TLS/public-access/network-default-deny,
  SQL TLS/SSL, Key Vault purge protection, AKS private cluster + local
  accounts, App Service HTTPS, ACR admin, RBAC Owner/Contributor, secrets
  hygiene, provisioners.
- `cisGcp` (21 rules) — storage public-access-prevention/UBLA/versioning,
  Cloud SQL SSL/IPv4/root-password, GKE private nodes + legacy ABAC, KMS
  rotation, compute secure boot + IP forwarding, IAM allUsers/primitive
  roles, Cloud Run Functions ingress + service account, firewall SSH, secrets
  hygiene, provisioners.

**Composable framework packs** — spread a shared base + a framework layer:

- `coreSecurity` (18 rules) — the 80% shared across all frameworks: network
  exposure, encryption at rest (key resources), IAM least privilege, audit
  logging, no hardcoded secrets, required tags, provisioner denial, backup
  retention.
- `pciDss` (14 rules) — PCI DSS v4.0: encrypt ALL data stores, all four S3
  public-access-block flags, backup retention ≥30 days, encrypted + non-local
  state, no drift hiding, DynamoDB PITR.
- `soc2` (8 rules) — SOC 2 TSC: change management (version pinning), encrypted
  - non-local state, ECR scan-on-push, CloudTrail log validation.
- `nist80053` (15 rules) — NIST SP 800-53: IAM password policy
  (length/complexity/reuse/age), additional encryption, no drift hiding,
  version pinning, state encryption.
- `dataProtection` (12 rules) — GDPR/LGPD: encrypt ALL data stores, S3
  public-access block, RDS not-public, data-classification tagging, encrypted
  state, no drift hiding. Data-residency is a documented gap.

Usage:

```ts
import { cisAws } from '@dotzen/dotzen'
export const spec = [...cisAws /* your custom rules */]

// Or compose a framework spec:
import { coreSecurity, pciDss } from '@dotzen/dotzen'
export const spec = [...coreSecurity, ...pciDss]
```

All CIS presets are proven end-to-end against real Terraform fixtures
(violations flagged, compliant resources pass).

### Added — CI integration templates

- **GitHub Actions** — `.github/workflows/dotzen.yml` template: checkout +
  setup-node + `npx @dotzen/dotzen@1 check` + approval-signal export.
- **GitLab CI** — a `dotzen:check` job with `artifacts:reports:dotenv` +
  an optional manual-approval gate on `DOTZEN_REQUIRES_APPROVAL`.
- `dotzen init` prints a pointer to both templates.

### Added — vocabulary

- `Provisioner { LocalExec, RemoteExec, File }`
- `LifecycleAttribute { PreventDestroy, CreateBeforeDestroy, IgnoreChanges }`
- `DataResource { AwsAmi }`, `DataAttribute { AmiOwners }`
- `AwsAttribute.AtRestEncryptionEnabled`, `TransitEncryptionEnabled`

### Migration notes

This release is **backward-compatible** — no existing `.zen/spec.ts` needs
changes. All new conditions are additive (the `evaluate` signature gains
optional params that default to empty). The new parser features (provider
default_tags, resource count=0/for_each, dynamic blocks, ternary eval) may
cause **previously-could-not-evaluate findings to become definite verdicts**
(intended — they were false negatives before). Review newly-surfaced
violations.

To adopt the new surface:

- Upgrade `version` in `dotzen.json` to `"1.0.0"`.
- Optionally import a CIS preset (`import { cisAws } from '@dotzen/dotzen'`).
- Optionally add `# dotzen:ignore: <reason>` to suppress known-acceptable findings.
- Pin CI to `npx @dotzen/dotzen@1 check`.

## 0.3.0

### Added — module-following: nested modules, `for_each`, trace labels, `count`, and DoD surfacing (doc 08)

This release completes `doc 08 — Module-following` beyond the v0.1.0
single-level local-source case. No spec DSL vocabulary changes — the
rule-authoring surface is unchanged. The engine and HCL/parse layer now
follow and evaluate more of the module-based Terraform that real orgs
write, and surface (rather than silently skip) what they cannot.

**New module-following behavior:**

- **Nested modules (module → module).** `followModules` is recursive: a
  followed module's own `module {}` calls are followed too, bounded by a
  path-stack of resolved absolute dirs. A self/mutual cycle is recorded
  as a `could-not-evaluate` skip (ruleId `dotzen.module-following`),
  not infinite recursion. Independent diamond paths (two modules calling
  the same module with different inputs) are still evaluated per-path —
  the cycle guard is a current-path test, not a global visited set.
- **Module `for_each`.** A `for_each` over a resolvable literal map or a
  var-resolved list/set is expanded per element — one module instance
  per key, with `each.value` / `each.key` threaded into the module
  scope. The trace carries a per-key suffix `(module-label[key])`. An
  unresolvable `for_each` (`toset(...)` compound, `var.x` with no
  default) is followed once honestly — refs to `each.*` inside the
  module degrade to `could-not-evaluate` rather than false expansion.
  An empty resolved collection (`toset([])`) skips silently.
- **Per-instantiation trace labels.** Each followed call's findings carry
  `(module-label)` — e.g. `env/prd › modules/rds/main.tf (db_bad)` — so
  two calls of one module are distinguishable. Nested findings name
  every hop: `env/prd › modules/outer/main.tf (db) ›
modules/inner/main.tf (inner_db)`.
- **`count = 0` honored.** A literal `0`, or a `count` that resolves to
  `0` via a sole `var`/`local` ref, disables the module — it is skipped
  silently (correct, no resources to evaluate). An unresolvable `count`
  is followed once (honest; no per-index expansion).

### Changed — non-followed modules now surface (doc 08 DoD), never a silent `0 checks`

Previously, a `module {}` call dotzen could not follow (remote/registry/git
source, a source that escapes the scanned project, or a missing module
dir) was silently skipped — an env layer of only such calls reported
`0 checks` with no explanation. These are now recorded and surfaced as
`couldNotEvaluate` under the stable ruleId `dotzen.module-following`,
with the caller file + line and the source that was not followed.

**Behavioral note for consumers (surfaces NEW findings on existing
configs):** configs that previously reported `0 checks` on a module-based
env layer, or `could-not-evaluate` on a module's `var.*`-dependent
resources, may now produce **definite verdicts** (passes or violations)
where module-following now resolves the caller-supplied values —
including nested-module and `for_each` expansions. Review the new
violations; they reflect values that were always there but previously
unresolvable. Non-followed modules surface as `couldNotEvaluate`
(ruleId `dotzen.module-following`) — filter on that ruleId to see only
the gaps dotzen could not close.

### Internal — `SOLE_REF` resolver accepts `each.value` / `each.key`

The sole-reference resolver in `src/hcl/normalize.ts` (used by
`resolveValue` / `resolveRaw`) now follows `each.value` and `each.key`
in addition to `var.*` / `local.*`, so `each.*` references inside a
module expanded by `for_each` resolve to the threaded element value.
Scopes without `each.*` set are unaffected.

## 0.2.0

### Added — serverless function coverage (AWS Lambda, Azure Functions, GCP Cloud Run Functions)

- **New resource types** (enum members):
  - `AwsResource.LambdaFunction` (`aws_lambda_function`)
  - `AzureResource.LinuxFunctionApp` / `WindowsFunctionApp` / `FunctionApp`
    (`azurerm_linux_function_app`, `azurerm_windows_function_app`,
    `azurerm_function_app`)
  - `GcpResource.Cloudfunctions2Function`
    (`google_cloudfunctions2_function`)
- **New attributes**: `AwsAttribute.TracingMode` /
  `LambdaKmsKeyArn`; `AzureAttribute.SiteConfigMinTlsVersion`;
  `GcpAttribute.IngressSettings` / `ServiceAccountEmail`.
- **New value enums**: `XrayMode` (`Active` / `PassThrough`);
  `IngressSetting` (`AllowAll` / `AllowInternalAndGclb` /
  `AllowInternalOnly`).
- **New nested-block enum**: `Block.Identity` — Azure Functions managed
  identity block (present = use AAD, not a shared/local credential).
- **Governance rules added** to the example spec (`examples/ai-generated/.zen/spec.ts`):
  - AWS Lambda: X-Ray active tracing (`mustEqual`), env-var KMS encryption
    (`mustBeSet`), plaintext env-var secrets (`denyPlaintextEnvSecrets`).
  - Azure Functions: HTTPS-only (`mustBeTrue`), TLS 1.2 floor
    (`mustEqual` on `site_config.minimum_tls_version`), public network
    access (`denyWhenTrue`), managed identity (`mustHaveBlock(Identity)`),
    plaintext `app_settings` secrets (`denyPlaintextEnvSecrets`),
    diagnostic logging (`mustHaveAssociated` on
    `azurerm_monitor_diagnostic_setting`).
  - GCP Cloud Run Functions: unrestricted ingress (`denyValue` on
    `ALLOW_ALL`), runtime service account (`mustBeSet`), plaintext env-var
    secrets (`denyPlaintextEnvSecrets`).
  - Shared ownership tags across all serverless resource types
    (`mustHaveTags`).

### Changed — engine

- **`denyPlaintextEnvSecrets` now scans serverless env-var maps**, not just
  ECS `container_definitions`. The extractor (`envVarsOf` in `normalize.ts`)
  reads `aws_lambda_function.environment.variables`, Azure Functions
  `app_settings`, and `google_cloudfunctions2_function.service_config.
environment_variables`. A whole-map reference (`= var.x`) degrades to
  could-not-evaluate; a mixed literal/reference map yields definite verdicts
  for the literal secrets (same lenient-parse behavior as ECS). The
  `EnvVarsInfo` type (`hcl/model.ts`) mirrors `ContainerInfo`.
- **GCP `labels` tag extraction.** `tagsOf` and `environmentOf` now read
  `labels` (not `tags`) for `google_*` resources, so `mustHaveTags` and
  environment-scoped rules work on GCP resources that use the provider's
  `labels` map. Previously GCP resources with `labels` but no `tags` map
  degraded to unresolved tags (a false could-not-evaluate).

### Migration notes for spec authors

This release is **backward-compatible** — no existing `.zen/spec.ts` needs
changes. The new vocabulary and the `denyPlaintextEnvSecrets` extension are
additive. To use the serverless rules, import the new enums and reference the
new resource types:

```ts
rule()
  .resource(AwsResource.LambdaFunction)
  .mustEqual(AwsAttribute.TracingMode, XrayMode.Active)
  .message('Lambda functions must enable X-Ray active tracing')

rule()
  .resource(AzureResource.LinuxFunctionApp)
  .mustHaveBlock(Block.Identity)
  .message('Azure Functions must use a managed identity')

rule()
  .resource(GcpResource.Cloudfunctions2Function)
  .denyValue(GcpAttribute.IngressSettings, IngressSetting.AllowAll)
  .message('Cloud Run Functions must not allow unrestricted ingress')
```

The `denyPlaintextEnvSecrets` extension may surface **previously-hidden
plaintext secrets** in Lambda / Azure Functions / Cloud Run Functions env-var
maps — these were silent could-not-evaluate findings before. Review any
newly-surfaced findings against your actual configs.

The GCP `labels` fix may cause **previously-could-not-evaluate `mustHaveTags`
findings to become definite violations** on GCP resources that use `labels`
instead of `tags`. This is intended (it was a false negative before).

## 0.1.3

### Added — new rule conditions

- **`denyPlaintextEnvSecrets`** — flags ECS task-definition environment
  variables with secret-like names (`PASSWORD`, `SECRET`, `KEY`, `TOKEN`,
  `CREDENTIAL`) whose value is a plaintext literal, not a reference. Catches
  the common AI-generated anti-pattern of hardcoding secrets in ECS env vars
  instead of using Secrets Manager / SSM Parameter Store references.
- **`requireSslOnlyPolicy`** — requires a `Deny` with
  `Condition Bool aws:SecureTransport=false` in the resource's policy.
  Implements CIS AWS S3 SSL-only bucket-policy control. Passes when no
  policy exists (no false positive on buckets without a policy).
- **`denyPublicPrincipal`** — flags `Principal: "*"` in an Allow statement
  (public access; CIS AWS). A `Deny` with `Principal: "*"` is fine.
- **AWS Config recorder settings** (CIS AWS §3.1 / §3.2) —
  `mustBeOneOf` on `aws_config_configuration_recorder.recording_mode.mode`
  and `mustHaveAssociated` on `aws_config_configuration_recorder` requiring
  a matching `aws_config_configuration_recorder_status` resource.

### Changed — engine

- **Lenient-mode `jsonencode(...)` parsing.** `parseHclString` and
  `parseHclValue` now accept a `lenient` parameter that keeps interpolated
  strings (`${var.x}`) as-is instead of returning `UNRESOLVED`. This lets
  `containersOf` partially evaluate mixed literal/reference ECS
  `container_definitions` — a config with both plaintext secrets and
  referenced secrets now yields definite verdicts for the plaintext ones,
  instead of degrading the whole document to could-not-evaluate.
- **`evalDenyPrivilegedContainers` improved.** A definite
  `privileged = true` violation is now flagged even in a mixed
  `container_definitions` config (previously, any interpolation suppressed
  the violation). An interpolated `privileged = "${var.x}"` is tracked via
  `privilegedUnresolved` and degrades to could-not-evaluate for that
  container, as before.
- **`denyIamWildcard` / `denyPublicPrincipal` / `requireSslOnlyPolicy`**
  now parse IAM / S3 bucket policies written as
  `jsonencode(...)` (not just literal-JSON heredocs). `Condition` blocks
  are parsed too. `jsonencode(var.x)` / variable policies still degrade to
  could-not-evaluate (no false violation).

### Migration notes for spec authors

This release is **backward-compatible** — no existing `.zen/spec.ts` needs
changes. The new conditions are additive. To use them:

```ts
rule().resource(AwsResource.EcsTaskDefinition).denyPlaintextEnvSecrets()
rule().resource(AwsResource.S3Bucket).requireSslOnlyPolicy()
rule().resource(AwsResource.S3BucketPolicy).denyPublicPrincipal()
```

The lenient-parser change may cause **previously-could-not-evaluate
findings to become definite violations** on configs that mix literal and
referenced ECS env vars. This is intended (it was a false negative before)
— review any newly-surfaced `denyPrivilegedContainers` or
`denyPlaintextEnvSecrets` findings against your actual configs.
