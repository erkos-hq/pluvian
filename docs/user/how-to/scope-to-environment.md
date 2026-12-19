# How to scope rules to environment / region / provider

> **Audience:** spec authors. Most rules apply everywhere, but some controls are environment-specific ("prod requires MFA delete on buckets"), region-bound ("EU data must stay in approved regions"), or account-scoped ("the DR account enforces stricter encryption"). pluvian has three independent scope filters.

## The three scope knobs

Each is optional and independent — a rule with no scope applies to every matching resource.

| Knob               | Method                                 | Scopes by                                                                               |
| ------------------ | -------------------------------------- | --------------------------------------------------------------------------------------- |
| **Environment**    | `.environment(Environment.Production)` | The resource's environment (from an `environment` tag/label OR the root-folder mapping) |
| **Provider alias** | `.providerAlias('dr')`                 | The resource's `provider = aws.dr` alias                                                |
| **Region**         | `.region('eu-west-1', 'europe-west1')` | The provider block's region (data-residency rules)                                      |

## Environment scoping

A rule scoped to `Production` fires **only** on resources whose environment resolves to `production`. Environments come from two places:

1. **An `environment` tag/label** on the resource (`environment = "production"` / GCP `environment` label). pluvian reads it directly, also where the tags are a local, a variable with a value, or a `merge(...)` of such maps. The `default_tags` of an AWS provider block are tags of the resource too, read the same way: a tag that the resource writes replaces the same key of the provider.
2. **A root-folder mapping** in `pluvian.json`, for a repo laid out as `env/prod`, `env/dev`. It sets the environment for every resource of that root, also over a tag, so no tag is needed:

   ```json
   "terraform": [
     { "path": "./env/prod", "environment": "production" },
     { "path": "./env/dev", "environment": "development" }
   ]
   ```

   `init` writes it if it knows the names of the folders. At a check, pluvian goes by this mapping only, and not by the name of a folder.

### The names of an environment

pluvian has three environments, and reads these names for them, in any letter case:

| Environment   | Names                           |
| ------------- | ------------------------------- |
| `Development` | `development`, `dev`, `sandbox` |
| `Staging`     | `staging`, `stg`, `stage`       |
| `Production`  | `production`, `prod`, `prd`     |

So `Environment = "Prod"` is production. The key of the tag is `environment`, in any letter case; pluvian reads no other key, such as `env` or `stage`. Where a resource has `environment` and also the key in another letter case, `environment` counts. Where it has two keys in another letter case and not `environment` itself, the environment is not known. Both hold also where one of the keys is in the `default_tags` of the provider: with `environment = "production"` there and `Environment = "dev"` on the resource, the resource has both tags, and it is production.

The mapping in `pluvian.json` takes the same names. Another text there, such as `"qa"`, is refused with exit code 2: no rule would be for that root. Up to 2.8.2 only the three full names in small letters counted, in a tag and in the mapping, and any other was read as no environment that a rule names.

```ts
import { Environment } from "@erkos/pluvian";

// Stricter retention only in production.
rule()
  .resource(AwsResource.RdsCluster)
  .mustBeAtLeast(AwsAttribute.BackupRetentionPeriod, 30)
  .environment(Environment.Production)
  .message("Prod RDS clusters must retain backups ≥ 30 days");
```

The `Environment` enum (`Development`, `Staging`, `Production`, …) gives you typo-proof scoping.

### When the environment is not known

pluvian does not know the environment of a resource outside a mapped root when:

- it has no `environment` tag;
- the value of the tag cannot be worked out, as in `environment = var.env` where nothing sets `var.env`;
- the tags are a `merge(...)` in which a later part is not known and could give another value, as in `merge({ environment = "production" }, var.extra_tags)`. A part that is not known and comes before the tag does not matter: `merge(var.extra_tags, { environment = "production" })` is production. That holds for the key `environment` itself;
- the tag is written in another letter case (`Environment`) and a part of the tags is not known, before it or after it, as in `merge(var.extra_tags, { Environment = "production" })`. That part can hold `environment` itself, which would count. So it is where the `default_tags` of the provider are not known and the resource writes `Environment`. Write the key as `environment`, or give the variable a value;
- the `default_tags` of the resource's provider block are such a `merge(...)`, with the tag before a part that is not known, and the resource does not write `environment` itself;
- those `default_tags` are not known at all, as in `tags = var.default_tags` where nothing sets the variable, or a `dynamic "default_tags"` block makes them, and the resource does not write `environment` itself;
- two blocks of the resource's provider configuration have `default_tags`, and pluvian does not know those of one of them as a whole (a `merge(...)`, a variable that nothing sets, or a `dynamic` block). Here too a resource that writes `environment` itself is known;
- the tags of the resource are not known, as in `tags = var.tags` where nothing sets `var.tags`. This holds also where the `default_tags` of the provider name an environment: a tag of the resource replaces the one of the provider, so tags that are not known can name another environment;
- a key of the tags is not known and can be `environment`, as in `(var.key) = "production"`. A key that starts with other text is not the tag: `"kubernetes.io/${var.name}" = "owned"`;
- the call of a module gives the tags as an expression, as in `tags = merge(local.common, { Name = "db" })` in a `module` block. pluvian reads the tag if that expression writes `environment` itself after the names in it, and does not follow the names. A map that the call gives whole is read: `tags = local.common`. In a map that the call writes, a value that is an expression is read where pluvian works it out, and is not known where it does not: `tags = { environment = var.live ? "production" : "development" }`, where nothing sets `var.live`. Where the module passes the tags on to a module that it calls, a map that the call gives whole or writes is read there in the same way, and the tag that such a `merge(...)` writes is not known there;
- the value of the tag is such an expression, given by itself: `environment = var.env` in the module, with `env = lower(var.stage)` in the `module` block and no value for `var.stage`. The names in the expression are the caller's, so pluvian does not work it out in the module, also where the module has a variable `stage` of its own. A value that the call works out is read: `env = local.env`, where the local has a value;
- the tag says a name that pluvian has none for, such as `qa`.

Such a resource may be in the environment of the rule. Since 2.9.0 the rule is evaluated on it all the same:

- **Where the rule holds, it passes.** It holds whatever the environment is, and the check is counted.
- **Where the rule would not hold, the finding is could-not-evaluate.** It says why the environment is not known, and what the rule would report:

  ```
  ── COULD NOT EVALUATE ──
  ? aws_db_instance.orders  (terraform/main.tf:12): environment is not known (prod-db-encrypted)
      no environment tag, and pluvian.json gives this root no environment. If it is production: must be true: storage_encrypted
  ```

A resource whose environment is known to be another one is left out, as before: nothing is reported, and no check is counted.

Up to 2.8.2 a resource whose environment was not known was left out too, and the report did not mention it.

What you can do with such a finding:

- **Say which environment it is.** The safe way is the mapping above: then every resource of that root has one. Or write the tag in the resource, or give the variable a default.
- **Make it stop the check.** Add [`.onCouldNotEvaluate(Effect.Block)`](./understand-could-not-evaluate.md#make-a-gap-stop-the-check) to the rule: then a resource that may be in production and would break the rule gives exit code 1.
- **Let one through.** Put an [ignore comment](./handle-exceptions.md) with the reason above the resource.

## Provider-alias scoping

If you run multiple AWS accounts/regions via aliases (`provider "aws" { alias = "dr" }`, then `provider = aws.dr`), scope a rule to one alias:

```ts
// Only the DR account enforces cross-region replication.
rule()
  .resource(AwsResource.S3Bucket)
  .mustHaveAssociated(
    AwsResource.S3BucketReplicationConfiguration,
    AwsAttribute.Bucket,
  )
  .providerAlias("dr")
  .message("DR-account buckets must have cross-region replication");
```

`.providerAlias('dr')` matches resources whose provider alias is `dr`. A module call's `providers = { aws = aws.dr }` map is followed, so a child module's default provider resolves to the parent alias correctly. The alias is written on the resource, so it is always known: a resource on another provider is left out. Since 2.9.1 it does not matter how the name is spelled: `aws . dr` and `"aws.dr"` are `aws.dr`, as they are for Terraform.

## Region scoping (data residency — GDPR / LGPD)

Data-residency rules: data must **stay in** an approved region list, OR must **not be in** a denied list. pluvian resolves a resource's region from its `provider {}` block.

```ts
// EU data must stay in approved EU regions.
rule()
  .allResources()
  .denyNonApprovedRegion(
    "eu-west-1",
    "eu-west-2",
    "eu-central-1",
    "europe-west1",
    "europe-west3",
  )
  .message("Resources must run in an approved EU region (GDPR residency)");
```

`denyNonApprovedRegion` fires when the resource's region is **not** in the list. A resource whose region is unknown (provider block declares no region) degrades to could-not-evaluate — never a false pass. Pair with `.region(...)` if you want the rule itself scoped to a region set rather than denying based on it.

### Where the region comes from

The region of a resource is the `region` of its provider block: the block of its own provider (an `aws_…` resource never takes the region of a `google` block), with the alias that the resource names. In a module, a configuration that the call gives it (`providers = { aws = aws.eu }`) is that one of the caller, also in a module that this module calls. Since 2.9.0 a region given by a reference is worked out as any other value is, from a local, the default of a variable or a `.tfvars` file that Terraform loads by itself:

```hcl
variable "region" {
  default = "eu-west-1"
}

provider "aws" {
  region = var.region # eu-west-1
}
```

Up to 2.8.2 such a region was not known to `.region(...)`, and `denyNonApprovedRegion` reported it by its text (`"${var.region}"`).

### When the region is not known

pluvian does not know the region of a resource when:

- no provider block of its provider is in the root, or the block has no `region`. An `azurerm` block never has one, so this goes for every Azure resource;
- the `region` is a reference with no value in the project, as in `region = var.region` where nothing sets `var.region`;
- the provider block is in a module, and its `region` reads an expression that the call of the module gives and pluvian does not work out there, as in `region = "${var.continent}-west-1"` in the `module` block with no value for `var.continent`.

A rule with `.region(...)` treats it as a rule with `.environment()` treats an environment that is not known: where the rule holds, it passes, and where it would not hold, the finding is could-not-evaluate.

```
── COULD NOT EVALUATE ──
? aws_db_instance.orders  (terraform/main.tf:12): region is not known (eu-db-encrypted)
    the region of the provider is not known: var.region has no value in the project. If it is in eu-west-1 or eu-central-1: must be true: storage_encrypted
```

Up to 2.8.2 such a resource was left out, and the report did not mention it.

## Combining scopes

The three filters AND together. A rule with `.environment(Production).providerAlias('dr')` fires only on production resources in the DR account. Use this to express matrix policies cleanly rather than scattering ignore directives.

A resource that one filter leaves out is left out, whatever the others say. So a resource in `us-east-1` whose environment is not known gives no finding under a rule for production in the EU. Where both are not known, one finding says so: `environment and region are not known`.

## When NOT to scope

Don't reach for a scope filter when:

- The rule is a genuine universal control (encryption, no public SSH). Apply everywhere.
- The difference is one resource, not a class. [Suppress that one](./handle-exceptions.md) instead of complicating the rule.

Scoping is for _classes_ of resources (prod vs dev, DR vs primary, EU vs global), not individual exceptions.

## See also

- [Handle exceptions](./handle-exceptions.md) — per-resource suppression (the complement of broad scoping).
- [DSL reference](../reference/dsl.md) — full scope-filter detail.
- `tests/integration/fixtures/env-layer/`, `env-mapping/`, `provider-alias/`, `scope-not-known/` — worked scope examples.
