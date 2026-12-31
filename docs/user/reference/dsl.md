# DSL reference — `.pluvian/spec.ts`

> **Audience:** spec authors. The authoritative reference for the rule-building language. For _what the shipped rules check_, see the [rule catalog](./rules/all-rules.md); this page documents the _language itself_.

## The spec file

`.pluvian/spec.ts` exports a `spec` array of rules (builders). The engine resolves the `@erkos/pluvian` import itself — no local install required to run. Install the types locally (`npm i -D @erkos/pluvian`) for editor autocomplete + a `tsc --noEmit` typo check.

```ts
import { rule, AwsResource, Port, Effect } from "@erkos/pluvian";

export const spec = [
  rule()
    .id("no-public-ssh")
    .resource(AwsResource.SecurityGroup)
    .denyIngress(Port.SSH, Port.RDP)
    .onViolation(Effect.Block)
    .message("SSH and RDP must not be open to the internet")
    .rationale("CIS AWS Foundations Benchmark, control 5.2"),
];
```

The rules can be in several files. Since 2.6.2, each `./` or `../` import has to name one file and no other, or the check stops with exit code 2: see [protect the rules](../how-to/protect-the-rules.md#rules-in-several-files).

## The builder chain

| Method                                     | Purpose                                                                     | Required                     |
| ------------------------------------------ | --------------------------------------------------------------------------- | ---------------------------- |
| `rule()`                                   | Start a rule. Returns the builder.                                          | yes                          |
| `.id('…')`                                 | Stable id (defaults to `rule-N`). Used in ignore directives + SARIF.        | recommended                  |
| `.resource(T1, T2, …)`                     | Target resource type(s).                                                    | one of resource/allResources |
| `.allResources()`                          | Target every resource (for project-wide conditions like `requireResource`). |                              |
| `.denyIngress(…)` / `.mustHaveTags(…)` / … | One or more conditions (see below).                                         | at least one                 |
| `.message('…')`                            | The finding text.                                                           | yes                          |
| `.rationale('…')`                          | The why. Surfaces in terminal + SARIF.                                      | recommended                  |
| `.onViolation(Effect)`                     | Severity: `Block` (default), `Warn`, `RequireApproval`.                     | optional                     |
| `.onCouldNotEvaluate(Effect)`              | If the rule cannot be evaluated: `Block` or `RequireApproval` (2.8.0).      | optional                     |
| `.environment(Environment)`                | Scope to an environment.                                                    | optional                     |
| `.providerAlias('…')`                      | Scope to a provider alias.                                                  | optional                     |
| `.region(r1, r2, …)`                       | Scope to provider regions.                                                  | optional                     |
| `.unlessTrue(attribute)`                   | Leave out resources where the attribute is `true` (2.12.0).                 | optional                     |
| `.approvers(a1, a2, …)`                    | Who signs off (for `require_approval`).                                     | optional                     |

A rule can have several conditions. Each one is judged on its own, and **one that fires is enough** for a violation: `.mustBeTrue(A).denyWhenTrue(B)` reports a resource that fails either of them, and one that fails both is reported twice. The conditions of a rule cannot say "only if both". To leave out the resources where an attribute is `true`, use [`.unlessTrue()`](#scoping).

### What the builder refuses

`npx` runs a spec without checking its types, so an error in your editor does not stop it. The builder checks what each method is given instead. If something is wrong, pluvian judges nothing and ends with exit code 2, and the output says what is wrong in each rule:

```text
✗ spec has invalid rules:
  rule 2 (no-secrets): .denyLiteral(): argument 1 is undefined. Is an enum member misspelled, or no longer there?
```

It refuses:

- **`undefined` and `null`.** An enum member that is misspelled, or that a release removed, is `undefined`. Only the direction of `.denyIfReachable(…)` may be `undefined`, which is the same as leaving it out.
- **A value of another type:** a number where the method takes text, text where it takes a number, or a list as one argument. Write `.resource(A, B)`, not `.resource([A, B])`.
- **No value where the method takes a list**, as in `.denyIngress()` or `.region()`. Only `.approvers()` may be empty, which is the same as leaving it out.
- **More arguments than the method has.**
- **An effect or a direction that does not exist,** and `.onCouldNotEvaluate(Effect.Warn)`, which would change nothing.
- **A port that does not exist.** A port is a whole number from 0 to 65535. There is no number for "all traffic", and none is needed: a security group rule for all traffic opens every port, so `.denyIngress(Port.SSH)` finds it too.
- **A name that cannot be one:** empty text, or text with the word `undefined` anywhere in it, which is what a misspelled member leaves in `` `aws_db_instance.${…}` ``. This goes for types, attributes, tags, regions and the like. An id may have the word in it, but may not be empty. The same goes for a message and for the reason of `.couldNotEvaluateWhenLeftOut(…)`. The text of `.rationale(…)` may be any text.
- **A value to compare that has the word `undefined` next to other text**, as in `undefined@example.com`. Any other text is taken as it is, also empty text and the word alone.
- **The same setting twice,** as in `.resource(A).resource(B)`, because only the last one would count. A rule has one target (`.resource(…)` or `.allResources()`), and one of each of these: `.id()`, `.environment()`, `.providerAlias()`, `.region()`, `.unlessTrue()`, `.onViolation()`, `.onCouldNotEvaluate()`, `.approvers()`, `.message()` and `.rationale()`. Give all types, regions or approvers in one call: `.resource(A, B)`. Conditions can be repeated.
- **An entry of `spec` that is not a rule:** a list without its `...` (`cisAws` where `...cisAws` is meant), a misspelled name, or a comma too many.
- **A `spec` with no rules.** It would pass everything.

There is one exception to "the same setting twice". You can give a rule of a shipped preset its `.id()`, `.message()`, `.rationale()`, `.onViolation()` or `.onCouldNotEvaluate()` once more, to report it in your own way. To make a whole preset a warning, write `...cisAws.map((r) => r.onViolation(Effect.Warn))` in the list in place of `...cisAws`.

It does **not** refuse a name that pluvian does not know, as a provider may have a type that the vocabulary does not have yet. So a typo in plain text (`.resource("aws_secuirty_groop")`) matches nothing, and nothing says so. Use the enums.

## Conditions

Grouped by what they check. The first argument is often a typed enum (`Port`, `AwsAttribute`, `Block`, …) — autocomplete + typo-proof.

### Network exposure (ingress/egress)

| Method                              | Fires when                                                                                                                    |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `.denyIngress(Port…)`               | An ingress rule (SG / NACL / GCP firewall / Azure NSG) opens one of the ports to the internet: a wide source (see below).     |
| `.denyEgress(Port…)`                | The same for egress, only in AWS security groups: an `egress` block or list, or `aws_vpc_security_group_egress_rule`.         |

`denyIngress` reads the cloud-neutral `ingress` field — one rule covers AWS SGs, AWS NACLs, GCP firewalls, and Azure NSGs.

A rule in a `dynamic` block that is switched off opens nothing: see [same-resource blocks](#same-resource-blocks).

#### What counts as the internet

A source that holds more public addresses than a `/8` of IPv4, or than a `/16` of IPv6. So `0.0.0.0/0` and `::/0` count, and so do `0.0.0.0/1`, `8.0.0.0/5` and `2000::/3`: such a range does not even fix the first number of the address, and hardly any organisation has that many addresses. Up to 2.8.1, only `0.0.0.0/0` and `::/0` counted.

- **A `/8` of IPv4, a `/16` of IPv6, or anything narrower does not count,** nor does a range that is not public: `10.0.0.0/8`, or `10.0.0.0/7`, of which only `11.0.0.0/8` is public.
- **Not public** are `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.168.0.0/16` and `224.0.0.0/3`. In IPv6, only `2000::/3` is public.
- **Each source is judged by itself.** Many sources, none of them wide, pass, however much they cover together.
- **A range is read as a number.** `1.2.3.4/0` and `0.0.0.0/00` are every address, as `0.0.0.0/0` is. In Azure, `*`, `Internet`, `any`, `/0` and `0.0.0.0` are every address too.
- **In a network ACL, the `deny` entries that come first are taken off.** An entry that allows `0.0.0.0/0` is closed when they leave nothing wide of it, and open when they leave one half of it. Up to 2.8.1, only a `deny` with the same text as the source closed it, so an ACL that denied each half and then allowed `0.0.0.0/0` was reported. When pluvian does not know whether a `deny` entry counts (its number, its ports, its protocol or its source is not known) and that entry could close the port, the rule could not be evaluated.
- **The finding says why,** when the source is not every address: `port 22 open to 0.0.0.0/1 (a public range wider than /8)`.

Since 2.8.1, a list of rules given as one value counts too, as in `ingress = var.rules` or, on Azure, `security_rule = var.rules`: what pluvian knows is read as the rules it holds, and what it does not know could not be evaluated. The `route` of a route table counts the same way, for `.denyIfReachable()`. If an element of a list of rules leaves out a field that pluvian reads, or gives it as `null`, that field is not known, as the type of a variable can give it a default: the rule could not be evaluated, unless the rest of the element already opens the port.

With `.denyIngress(…)`, a rule on a security group also judges the group's rules written as resources of their own: `aws_security_group_rule` and `aws_vpc_security_group_ingress_rule` for `AwsResource.SecurityGroup`, and `azurerm_network_security_rule` for `AzureResource.NetworkSecurityGroup`.

An AWS rule for all traffic (a `protocol` or `ip_protocol` of `"-1"` or `"all"`) opens every port, whatever its `from_port` and `to_port` say. The entries of an `aws_network_acl` count in the order of their numbers: one that allows a port opens nothing if an earlier one denies it. If that earlier one is an `aws_network_acl_rule`, the result is "could not evaluate".

A rule for a protocol without ports opens none, in all three clouds: ICMP (ping), ESP, AH, GRE and IPIP. A rule for any other protocol is read by its ports, also one for UDP.

If the protocol is not known, an Azure or GCP rule for every port is "could not evaluate". So is an AWS rule for other ports than the denied one, as it may be for all traffic.

### Attributes — boolean / presence / value

| Method                          | Fires when                                                                                  |
| ------------------------------- | ------------------------------------------------------------------------------------------- |
| `.mustBeTrue(attr…)`            | attr is not `true` (absent violates — for attrs whose safe value is `true`).                |
| `.mustBeFalse(attr…)`           | attr is not `false` (absent violates — for attrs that default to `true`).                   |
| `.mustBeSet(attr…)`             | attr is absent / null, or an empty list. A reference counts as a value. Do not use the method on a map. |
| `.denyWhenTrue(attr…)`          | attr is `true`.                                                                             |
| `.mustEqual(attr, value)`       | attr ≠ `value` (absent violates).                                                           |
| `.mustBeAtLeast(attr, min)`     | numeric attr < `min` (absent violates).                                                     |
| `.mustBeAtMost(attr, max)`      | numeric attr > `max` (absent violates).                                                     |
| `.mustBeOneOf(attr, v1, v2, …)` | attr not in the allowlist (absent violates).                                                |
| `.denyValue(attr, v1, v2, …)`   | attr in the denylist.                                                                       |
| `.denyAcl(acl…)`                | S3 ACL is one of the denied values.                                                         |
| `.denyLiteral(attr…)`           | attr is a literal value (a reference is the safe pattern — for hardcoded-secret detection). |

`.denyLiteral` and `.denyPlaintextConnectionSecret` go by the `.tf` files: a secret in
a `.tfvars` file is never a violation
([more](../how-to/understand-could-not-evaluate.md#where-the-value-of-a-variable-comes-from)).

`.mustBeTrue`, `.mustBeFalse`, `.denyWhenTrue`, `.mustBeAtLeast` and
`.mustBeAtMost` also accept a value in quotes, as Terraform does: `"true"` is
`true`, and `"30"` is `30`. `.mustEqual`, `.mustBeOneOf` and `.denyValue` compare the text: for
them `"1"` is not `true`.

With `.mustBeFalse(GcpAttribute.Ipv4Enabled)`, a Cloud SQL instance made with a `clone` or a
`point_in_time_restore_context` block is could-not-evaluate if it has no `ip_configuration` block: it
can take the setting from its source, which pluvian does not look up. To get a verdict, set
`ipv4_enabled` on the copy.

With `.denyValue(…)` on `GcpAttribute.Member` or `GcpAttribute.Role`, a rule on `GcpResource.StorageBucketIamMember` or `GcpResource.ProjectIamMember` also judges the same grant written as a binding (`…_iam_binding`) or a policy (`…_iam_policy`). On the member of a bucket, it judges the access control lists too: `google_storage_bucket_access_control`, `google_storage_bucket_acl` and `google_storage_default_object_acl`.

These lists spell a member in their own way. Deny the form IAM has, and the rule finds that one in IAM and the list's in a list:

| Denied | Found in a list as |
|---|---|
| `allUsers` | `allUsers`, and the canned lists `publicRead` and `publicReadWrite` |
| `allAuthenticatedUsers` | `allAuthenticatedUsers`, and the canned list `authenticatedRead` |
| `user:ana@example.com` | `user-ana@example.com` |
| `serviceAccount:app@my-project.iam.gserviceaccount.com` | `user-app@my-project.iam.gserviceaccount.com` |
| `group:all@example.com` | `group-all@example.com` |
| `domain:example.com` | `domain-example.com` |
| `projectOwner:my-project` | `project-owners-my-project` |
| `projectEditor:my-project` | `project-editors-my-project` |
| `projectViewer:my-project` | `project-viewers-my-project` |

A list can also name someone without saying who:

- **A project by its number** (`project-owners-123456`). IAM has the project's ID, and nothing in the files links the two, so a rule that denies `projectOwner:my-project` is could-not-evaluate there.
- **A user or a group by an ID** (`user-` or `group-`, and a text with no `@`). A rule that denies a `user:` or a `serviceAccount:` is could-not-evaluate on the ID of a user, and one that denies a `group:` on that of a group. So is one that denies a `projectOwner:`, `projectEditor:` or `projectViewer:`, as the teams of a project are groups with an ID too.

A rule can deny the list's own form instead (`group-all@example.com`). It finds that text in the lists only: it passes `group:all@example.com` in IAM, and a number or an ID in a list.

Of a canned list, only the two public members are read. One that lets in the teams of the project, as `projectPrivate` does, passes a rule that denies them.

`.couldNotEvaluateWhenLeftOut('reason')` applies to the last condition
before it, which must be `.mustEqual`, `.mustBeOneOf`, `.mustBeAtLeast` or
`.mustBeAtMost`: a left-out (or `null`) attribute is then could-not-evaluate,
with `reason`, instead of a violation:
for an attribute whose provider default changed across provider versions,
where neither verdict is honest. A value that is set is judged as before.

```ts
rule()
  .resource(AzureResource.MssqlServer)
  .mustBeOneOf(AzureAttribute.MinimumTlsVersion, SqlTlsVersion.V12)
  .couldNotEvaluateWhenLeftOut('azurerm 3.0+ defaults to 1.2; 2.x allows TLS 1.0')
  .message('MSSQL servers must enforce TLS 1.2 minimum')
```

### Tags

| Method                     | Fires when                                                        |
| -------------------------- | ----------------------------------------------------------------- |
| `.mustHaveTags(t1, t2, …)` | The resource's tag/label map is missing any of the required keys. |

Accepts your own enum (a closed org taxonomy). `merge()` tag maps resolve; an unresolvable `var.tags` degrades to could-not-evaluate. So does a missing tag where a key of the map is an expression that can be it (`(var.key) = "x"`), since 2.13.0. A tag that the `object({…})` type of a variable does not name is not there, as in Terraform. Tags that are `null` by default are none, as `{}` is.

The `default_tags` of the resource's AWS provider block are tags of the resource too, and so are the `default_labels` of a `google` or `google-beta` block (since 2.13.0). Many Google resources have no `labels`, such as networks, firewall rules and `google_sql_database_instance`, and get none from the provider. pluvian does not know which, so a label that the provider block has counts there too. Name the resource types that have labels in such a rule.

An Auto Scaling group (`aws_autoscaling_group`) is the exception among the AWS types: the provider gives it none of the `default_tags`. Since 2.13.0 its tags are those of its `tag` blocks, also of a `dynamic "tag"` block, as in `for_each = local.common_tags` with `key = tag.key`. A tag that only the provider block has is missing on the group. A group can take those tags with `for_each = data.aws_default_tags.current.tags` in a `dynamic "tag"` block. pluvian does not read that data source, so a tag that no other block writes is could-not-evaluate then. Before 2.13.0 the default tags counted for each group, and the `tag` blocks were not read.

### Lists

| Method                              | Fires when                                               |
| ----------------------------------- | -------------------------------------------------------- |
| `.listContains(attr, v1, v2, …)`    | The list-valued attr contains any of the values.         |
| `.listMustInclude(attr, v1, v2, …)` | The list-valued attr does not include all of the values. |

### Cross-resource (association)

| Method                                | Fires when                                                                                                          |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `.mustHaveAssociated(childType, via)` | No separate `childType` resource references this one via `via` (e.g. a bucket with no encryption-config companion). |
| `.denyIfAssociated(childType, via)`   | A separate `childType` resource references this one via `via` (e.g. a role with an inline policy).                  |

An association is a reference in the `via` attribute, also through a `local` or a `var`, or a text that is the name of the resource in the Terraform files (`role = "app"` for `aws_iam_role.app`). A list counts for each resource in it. A reference is of its own module, so a policy in a module can't be taken for one of a role with the same name in the root.

Since 2.10.0, the reference can also be inside something larger:

| The value of `via` | What it is for `aws_iam_role.a` |
|---|---|
| `aws_iam_role.a.name`, `one(aws_iam_role.a[*].name)`, `try(aws_iam_role.a.name, null)` | An association. |
| `var.on ? aws_iam_role.a.name : aws_iam_role.b.name` | Could-not-evaluate, for `a` and for `b`. Other roles are not concerned. |
| `var.role`, given by a module call as `aws_iam_role.a.name` | Could-not-evaluate, for the role `a` of the caller. |
| `var.roles[0]`, `local.names.app`, `each.value.role`, `module.app.role_name`, `data.aws_iam_role.x.name`, `"${var.env}-app"` | Could-not-evaluate, for each role that has no certain association: the value can be any of them. |

An attribute that is there to name another resource is could-not-evaluate too: `aws_s3_bucket.a.logging[0].target_bucket` is not the bucket `a`. So are `replicate_source_db`, `parent_id`, a tag and the like. And the `id` of a part of a bucket, such as `aws_s3_bucket_policy.a.id`, can be the name of any bucket, as can that of a resource that makes names (`random_pet.a.id`).

The last row is for all roles of the project. So one `aws_s3_bucket_versioning` with `bucket = data.aws_s3_bucket.x.id` makes `.mustHaveAssociated()` could-not-evaluate for each bucket without a versioning of its own. The finding names that value. To fail such buckets as well, use `.onCouldNotEvaluate(Effect.Block)`.

A role's own `inline_policy` block makes the same inline policy as an `aws_iam_role_policy` that names it, so it counts as one for `(AwsResource.IamRolePolicy, AwsAttribute.Role)`. An `inline_policy {}`, which says the role has none, does not, nor does a block without a `name` or a `policy`, or with `""` or `null` for one: the provider makes no inline policy of it. When every such block may make none, the association is "could not evaluate": a `dynamic` block whose `for_each` is not known makes it, or its name or policy may be `null` or `""` (a variable or a local that is `null`, an element, a branch of a conditional, or a function that may give one, such as `try`, `lookup` or `one`).

### Graph (topology-aware)

The v2 graph layer (doc 10) adds **multi-hop dependency-graph** conditions — the only static Terraform rules that traverse chains of references. These catch controls no per-resource tool can express.

| Method | Fires when |
|---|---|
| `.denyIfReachable(targetType, direction?)` | This resource can reach a `targetType` through any chain of references (bidirectional BFS). The "no DB in a public subnet" rule = `.denyIfReachable(AwsResource.InternetGateway)` — traverses `db → subnet group → subnet → route_table → route → IGW`. A chain that goes on through what a route leads to (a NAT machine, a firewall, a peering), or through another machine in the same subnet, is could-not-evaluate: the files do not say what comes in by it. `aws_subnet.all["a"]` and `aws_subnet.all["b"]` are two subnets. |
| `.denyIfSharedWith(sharedType, otherType)` | This resource shares a `sharedType` (e.g. a security group) with a resource of `otherType` (e.g. a public load balancer). Lateral-movement prevention. |
| `.denyIfReachableAttr(targetType, attr, ...values)` | This resource can reach a `targetType` whose `attr` is in `values`. Combines traversal + attribute check. E.g. `.denyIfReachableAttr(AwsResource.KmsKey, AwsAttribute.EnableKeyRotation, 'false')` = "must not use a KMS key with `enable_key_rotation = false`." A key that leaves the attribute out passes. |

`direction` defaults to `'both'` (forward + reverse traversal). Forward follows edges from this resource outward; reverse finds resources that reference this one. The "no DB in public subnet" chain alternates both.

> **Edge classification is resource-type-aware.** Edges are classified by attribute name (`subnet_id` → routing, `vpc_id` → structural), with per-resource-type overrides for attributes that read like routing but are deployment refs — `subnet_id` on a NAT gateway is treated as `structural`, so a private DB egressing via a NAT deployed in a public subnet does not false-violate. An unresolvable edge in a chain (e.g. `subnet_id = var.x` with no default) degrades the query to could-not-evaluate — never a false pass.

Since 2.10.0, a reference counts too when it is inside something larger:

| The value | The verdict |
|---|---|
| `one([aws_subnet.a.id])`, `element(aws_subnet.a[*].id, 0)`, `try(aws_subnet.a.id, null)`, or `each.value.id` with `for_each = aws_subnet.a` | As for `aws_subnet.a.id`. |
| `var.on ? aws_subnet.a.id : aws_subnet.b.id` | Could-not-evaluate if one of the two leads to what the rule looks for, and a pass if none does. |
| `module.net.subnet_id`, `data.aws_subnet.a.id`, or a function that pluvian does not work out | Could-not-evaluate. |

A value on another resource can matter as well. A route table association with `subnet_id = var.id` can be that of any subnet in the same folder. So a resource in a subnet that has no association of its own is could-not-evaluate, if the route table leads to what the rule looks for. The finding names the value that is missing.

### Same-resource blocks

| Method                      | Fires when                   |
| --------------------------- | ---------------------------- |
| `.mustHaveBlock(block)`     | The nested block is absent.  |
| `.denyBlockPresence(block)` | The nested block is present. |

A `dynamic` block counts if its `for_each` gives something. pluvian works out a list or a map, and a condition such as `var.access_logs ? [1] : []` where it knows the variable ([where it looks](../how-to/understand-could-not-evaluate.md#where-the-value-of-a-variable-comes-from)). If it cannot tell whether the block is there, both methods are could-not-evaluate.

A block that is switched off is not there for a rule on an attribute in it either. With `default = false` for `var.access_logs`, a load balancer has no access logs, whatever the block says. So `.mustBeTrue(AwsAttribute.AccessLogsEnabled)` is a violation, and the finding says why: `no access_logs block: var.access_logs is false`. If you always switch it on, set the variable in a `terraform.tfvars` file.

It is the same for a port in an `ingress`, `egress` or similar block, for a `statement` of an IAM policy document (a `binding` in a Google one), and for an `inline_policy` of a role. With `for_each = var.open ? [1] : []` and `default = false`, the block opens nothing, so the rule passes. pluvian does not see a value that a command sets (`-var`, `-var-file`, `TF_VAR_…`). If you switch such a block on that way, put the value in a `terraform.tfvars` file, so that the rule reads the block.

A hardcoded secret is different. For `.denyLiteral()`, `.denyPlaintextConnectionSecret()` and `.denyPlaintextEnvSecrets()`, one that is written in a block that is switched off is still a violation: it is in the file. The same goes for a block that may not be there. For `.denyPlaintextEnvSecrets()`, `DB_PASSWORD = var.db_password` is a reference, also where the call of a module gives it in a map to a `dynamic` block, and also if the variable has a default. An empty text that such a map or an object gives to the block (`password = ""`) is not reported either.

### Blocks that are there more than once

A block can be there more than once: written twice, or made by a `dynamic` block, once for each element. Since 2.11.0, a rule on an attribute in a block asks each of them:

- `.mustBeTrue()`, `.mustBeFalse()`, `.mustBeSet()`, `.mustEqual()`, `.mustBeOneOf()`, `.mustBeAtLeast()` and `.mustBeAtMost()` hold if they hold for every block. A block that leaves the attribute out counts as one without it.
- `.denyValue()` and `.denyWhenTrue()` fire if one block has the value.
- An HTTP listener passes `.denyPlaintextListener()` only if every `default_action` is a redirect.
- `.listContains()` and `.listMustInclude()` take the lists of all blocks together. One value that is no list (`value = "enabled"`) counts as a list of one.

The finding says which block it is:

```
setting.value must equal "enabled" (left out in the 2nd of 2 setting blocks)
```

If a resource has written blocks and `dynamic` ones, it counts them apart: `in the 1st of 2 dynamic setting blocks`, or `in the written setting block`.

If pluvian cannot tell whether a block is there, it judges the resource with the block and without it. If both give the same answer, that is the answer. If they don't, the rule is could-not-evaluate. Take `.mustBeTrue(AwsAttribute.AccessLogsEnabled)` and a block with `for_each = var.bucket != null ? [1] : []`, where nothing says what `var.bucket` is:

| In the block | Result |
|---|---|
| `enabled = true` | Could-not-evaluate: it passes with the block, and not without it. |
| `enabled = false` | A violation: it does not pass either way. |

It is the same for the other rules:

- For `.listContains()` and `.listMustInclude()`, a value in such a block is one that may be there.
- For the rules that follow references, such as `.denyIfReachable()` and `.mustHaveAssociated()`, a reference in such a block is a link that may be there. If the answer depends on it, the rule is could-not-evaluate.
- For `.mustHaveBlock()` and `.denyBlockPresence()`, a block inside one that may not be there may not be there either.

### IAM policies

| Method                    | Fires when                                                                  |
| ------------------------- | --------------------------------------------------------------------------- |
| `.denyIamWildcard()`      | An Allow statement has the action `*` or `*:*`, or a `NotAction`.           |
| `.denyPublicPrincipal()`  | An Allow statement has `Principal "*"`, or a `NotPrincipal` without `*`.    |
| `.requireSslOnlyPolicy()` | The policy does not deny non-SSL transport (`aws:SecureTransport = false`). |

These read the `policy` of a resource: literal JSON, `jsonencode(...)`, or a `data "aws_iam_policy_document"`, also one that a module puts out. Some resources have their IAM policy under another name, read the same way: `access_policies` of `aws_opensearch_domain` and `aws_opensearch_domain_policy`, `access_policy` of `aws_cloudwatch_log_destination_policy`, and `policy_document` of `aws_cloudwatch_log_resource_policy`, `aws_codeartifact_domain_permissions_policy` and `aws_codeartifact_repository_permissions_policy`. `denyPublicPrincipal` does not read a statement's `Condition`, nor what else limits who can reach a resource: an Allow to `Principal "*"` from some addresses only (`aws:SourceIp`) fires it, and so does the open policy of an OpenSearch domain in a VPC or with fine-grained access control. They can also be about the document itself (`DataResource.AwsIamPolicyDocument`). Of an `aws_iam_role`, they read its trust policy (`assume_role_policy`) and each of its `inline_policy` blocks, as one policy: not a block of which the provider makes no policy, without a `name` or a `policy`.

A document is read as Terraform does it. A statement without an `effect` allows. Variables, `dynamic` blocks and the documents that it is made of count. If the part that decides the rule is not known, the result is could-not-evaluate.

### Secrets (structural — defense-in-depth)

| Method                             | Fires when                                                                                         |
| ---------------------------------- | -------------------------------------------------------------------------------------------------- |
| `.denyPlaintextEnvSecrets()`       | An env-var name (PASSWORD/SECRET/KEY/TOKEN/CREDENTIAL) has a literal value in ECS/Lambda env vars. |
| `.denyPlaintextConnectionSecret()` | A `connection {}` block has a plaintext private_key/password/token.                                |

pluvian is **not** a general secret scanner (use gitleaks) — these are structural checks on known secret-bearing attributes.

### Lifecycle / supply-chain

| Method                                | Fires when                                                                                |
| ------------------------------------- | ----------------------------------------------------------------------------------------- |
| `.denyProvisioner(name…)`             | The resource declares any of the provisioner types (`local-exec`, `remote-exec`, `file`). |
| `.denyIgnoreChanges(attr…)`           | `lifecycle.ignore_changes` lists any of the attribute paths.                              |
| `.requireExactTerraformVersion()`     | `terraform.required_version` is not an exact `= X.Y.Z` pin.                               |
| `.denyFloatingProviderVersion(name…)` | A named provider's version constraint floats (bare / `>=` / `>`), or is missing while the provider is in use. |
| `.denyFloatingModuleVersion()`        | A registry module's version constraint floats or is absent.                               |
| `.requireEncryptedBackend()`          | A declared backend's `encrypt` is not `true`. `gcs`, `azurerm` and `remote` always encrypt state at rest and pass; no backend passes (see `.denyLocalBackend()`). |
| `.denyLocalBackend()`                 | The backend is `local` (or absent — Terraform treats absence as local).                   |

The rules on `terraform` settings (version, providers, backend) read all `terraform` blocks of a directory together, as Terraform does. A version, backend or provider list that no file has is reported in each file with such a block; a provider missing from the list, on the list. An override file (`override.tf`, `*_override.tf`, or the same with `.tf.json`) is judged by what it sets, and does not give the other files what they lack. Files whose name starts with a dot are not read, as in Terraform.

A root and the local modules it calls are one configuration. Only the root's backend counts, as Terraform ignores one in a module; a root without a `terraform` block has none. A version that the root pins is pinned for its modules too (a provider only if the `source` is the same). Where the root does not pin one, each module with a `terraform` block that does not pin it either is reported too. A root without a `terraform` block is not asked for versions when a module it calls has such a block, except for a provider that no such module uses. A directory in which you run Terraform must be listed in `terraform` in `pluvian.json`, also when another root calls it as a module.

A rule can name the providers of several clouds: those not in use need no version. A provider is in use where the directory has something of it (a resource, a data source, a `provider` block, an import and the like) or hands it to a module in `providers = { … }`. A root needs a version for the providers of its local modules too, unless the module pins them, and also where the module is off (`count = 0`, or an empty `for_each`). A module from a registry or Git is not read and counts by its address: `terraform-aws-modules/vpc/aws` and `github.com/acme/terraform-aws-vpc` use `aws`. pluvian does not see what else such a module uses, nor a provider used only in a local module it cannot read or in a test file.

Write the names as Terraform has them: `azurerm`, not `azure`; `google`, not `gcp`. A rule with a name that no project uses never fires. An entry with another name for one of HashiCorp's providers counts by its `source`: `amazon = { source = "hashicorp/aws", … }` is an entry for `aws`.

### Bindings / outputs

| Method                                | Fires when                                                            |
| ------------------------------------- | --------------------------------------------------------------------- |
| `.denyInsensitiveVariable()`          | A secret-named `variable` lacks `sensitive = true` (one marked `ephemeral = true` passes). |
| `.denyPlaintextLocalSecret()`         | A secret-named `local` holds a literal (not a reference).             |
| `.denyInsensitiveSecretOutput(attr…)` | An output shows a secret-bearing attr (also of each instance, `[*]`, or in `nonsensitive()`) and lacks `sensitive = true`. Could-not-evaluate where a larger value has the attr, or the whole of its resource. |

### Data residency

| Method                              | Fires when                                                  |
| ----------------------------------- | ----------------------------------------------------------- |
| `.denyNonApprovedRegion(r1, r2, …)` | The resource's provider region is not in the approved list. |

Unknown region → could-not-evaluate. The region is the one of the resource's provider block; a reference there is worked out from a local, the default of a variable or a `.tfvars` file, and one with no value in the project is not known ([where the region comes from](../how-to/scope-to-environment.md#where-the-region-comes-from)).

### Project-level presence

| Method                   | Fires when                                                                                         |
| ------------------------ | -------------------------------------------------------------------------------------------------- |
| `.requireResource(type)` | No resource of `type` exists anywhere in the scanned project (the one non-per-resource condition). |

Pair with `.allResources()`. The finding carries a synthetic `<project>:0` location.

## Scoping

A rule with no scope applies to every matching resource. The four filters (independent, AND-combined):

- `.environment(Environment.Production)` — the resource's environment (tag/label OR root-folder mapping). The key of the tag is `environment` in any letter case, and the value is read by [name](../how-to/scope-to-environment.md#the-names-of-an-environment): `Production`, `prod` and `prd` are production.
- `.providerAlias('dr')` — the resource's `provider = aws.dr` alias (module `providers =` maps followed).
- `.region('eu-west-1', …)` — the region of the resource's provider block, also where a local or a variable gives it.
- `.unlessTrue(GcpAttribute.EnableAutopilot)` (since 2.12.0) — every resource but those where the attribute is `true`. It takes one attribute. See [where a setting makes the rule pointless](../how-to/scope-to-environment.md#leave-out-resources-where-an-attribute-is-true).

A resource that a filter leaves out is not evaluated for that rule, which is not the same as a pass: nothing is reported, and no check is counted. That is one on another provider alias, one whose environment or region is known to be another, and one where the attribute of `.unlessTrue()` is known to be `true`.

A resource whose environment, region or attribute is **not known** may be one that the rule is for. Since 2.9.0 (2.12.0 for the attribute of `.unlessTrue()`) the rule is evaluated on it:

| The rule on that resource  | In the report                                                                                                                                                |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| holds                      | A pass: it holds whatever the environment, region or attribute is.                                                                                           |
| would be a violation       | Could-not-evaluate. The reason names what is not known: `environment is not known`, `environment and region are not known`, `enable_autopilot is not known`. |
| cannot be evaluated anyway | Could-not-evaluate, with the reason of the condition.                                                                                                        |

The line below the finding says why it is not known, and what the rule would report: `no environment tag, and pluvian.json gives this root no environment. If it is production: must be true: storage_encrypted`. `.onCouldNotEvaluate()` and an ignore comment work on it as on any could-not-evaluate finding. Up to 2.8.2 such a resource was left out, and the report did not mention it.

The filters count for the conditions on resources. A rule on outputs, variables, locals, `terraform` blocks or module calls, and one with `.requireResource()`, does not look at them.

See [how to scope](../how-to/scope-to-environment.md).

## Effects

| Effect            | Behavior                                                                  | Exit code impact |
| ----------------- | ------------------------------------------------------------------------- | ---------------- |
| `Block` (default) | Fails the build                                                           | exit 1           |
| `Warn`            | Visible, non-blocking                                                     | exit 0           |
| `RequireApproval` | Non-blocking; emits `PLUVIAN_REQUIRES_APPROVAL=true` for a downstream gate | exit 0           |

`.onViolation(Effect)` says what a violation does. `.onCouldNotEvaluate(Effect)` (since 2.8.0) says what it does if pluvian cannot evaluate the rule on a resource, and takes `Block` or `RequireApproval`, with the same exit code and signal. Without it, that is only reported:

```ts
rule()
  .id("no-public-ssh")
  .resource(AwsResource.SecurityGroup)
  .denyIngress(Port.SSH)
  .onViolation(Effect.Block)
  .onCouldNotEvaluate(Effect.RequireApproval)
  .approvers(Approver.SecurityArchitect)
  .message("SSH must not be open to the internet");
```

It does not count a module that pluvian cannot read: see [make a gap stop the check](../how-to/understand-could-not-evaluate.md#make-a-gap-stop-the-check).

## Inline ignore directive

Suppress findings on a specific block, with a reason (it is in the diff, and the report lists each waived finding with it):

```hcl
# pluvian:ignore: bastion — SSH is intentional behind a corp-VPN CIDR
# pluvian:ignore <ruleId>: specific rule + reason
```

No global bypass (no `.pluvianignore`, no `--no-check`). See [handle exceptions](../how-to/handle-exceptions.md).

## Vocabulary

Resource types, attributes, ports, tags, blocks live in typed enums under `@erkos/pluvian`:

- `AwsResource`, `AzureResource`, `GcpResource`, `DataResource` — the resource types (the generated [resource index](./rules/resource-index.md) has the recognized-type count).
- `AwsAttribute`, `AzureAttribute`, `GcpAttribute`, `DataAttribute` — the flattened attribute paths.
- `Port`, `Cidr`, `Tag`, `Acl`, `Block`, `Provisioner`, `LifecycleAttribute`, `Environment`, `Effect`, `Approver`.

A member that its enum does not have is `undefined` when the spec runs, and a method that is given it refuses it: see [What the builder refuses](#what-the-builder-refuses). Adding a resource type is an enum member in one place.

## See also

- [Rule catalog](./rules/all-rules.md) — the shipped rules using this DSL.
- [Add a custom rule](../how-to/add-a-custom-rule.md) — copy-paste patterns by control family.
- [What pluvian does / doesn't](../what-it-does.md) — the could-not-evaluate / ungoverned discipline behind every condition.
