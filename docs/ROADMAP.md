# Roadmap — resource/check backlog

> *Historical note: the tool was renamed dotzen → **pluvian** (v2.0.0, 2026-09-01,
> under the erkos umbrella — see `docs/REBRAND.md`). "dotzen" below refers to the
> pre-rebrand tool; the log is kept as history.*

## Status at a glance

*(refreshed 2026-12-28 — 2.12.0)*

*Some open items below are marked **2.6.0**: that was the plan for the version that
evaluates `count` and `for_each`. It did not ship as 2.6.0 and has no number yet.*

**144 rules across 8 presets** (`coreSecurity`, `cisAws`, `cisAzure`,
`cisGcp`, `pciDss`, `soc2`, `nist80053`, `dataProtection`) · **~1,100
resource/data types** (1,106 measured 2026-12-04; the "~3,200" printed here
until then was wrong — the README and resource index now generate it)
recognized across AWS, Azure, and GCP · **6,885 unit + 1,036 integration
tests** · **dogfood, measured 2026-12-28 on 2.12.0** (`coreSecurity` + the
cloud's CIS preset): 453 violations on 26 public Terraform repos pinned to a
commit (344 roots), the same ones as on 2.5.0 (classified 2026-12-08) but for
two — 256 real, 192 on resources the root never creates, 3 debatable, 2 false
positives; 2,364 could-not-evaluate (the same as on 2.10.0 and 2.11.0; 2,866 on 2.5.0)
(the "0 false positives across 35+ repos" printed here until then was not
reproducible: DECISIONS 2026-12-03 and 2026-12-08) · 3 output formats
(terminal, JSON, SARIF 2.1.0) · a working **graph layer** for multi-hop
topology rules (e.g. "no DB in a public subnet") — the one class of control
static per-resource tools don't cover · since **v2.1.0** the engine is also
a **public library** (`check` + report types from the package index) and
ships an in-editor **VS Code extension** (`packages/vscode`, spec 11 —
**published on the VS Code Marketplace AND Open VSX since v2.4.0/v2.4.1**:
same staged-closure VSIX on both stores, covers Cursor/Windsurf/VSCodium;
ignore Quick Fix shipped v2.4.0).

**Brand layer (2026-11/12):** the erkos identity is applied end-to-end —
extension icon `/p` in real Red Hat Display glyph paths at 64% of canvas
(v2.4.2/v2.4.3), brand-led READMEs with the `/pluvian` wordmark on GitHub
and npm (v2.4.4), GitHub org avatar `.e` + repo social preview, and the
**erkos.dev site live on its own domain** (Cloudflare Pages, CI/CD on
push, SSL) — landing + `/pluvian` product page + `/engyos` placeholder.
Asset generators are deterministic glyph-path pipelines:
`packages/vscode/scripts/icon.mjs` (icon) and erkos-dev
`brand/{generate,wordmark}.mjs` (avatar/social/OG/wordmarks). Brandbook:
`erkos-dev/docs/DESIGN.md`.

The engine is feature-complete for static Terraform governance. What
follows is the detailed dogfood log that got it there — useful for
understanding *why* a given precision fix exists, not required reading to
evaluate the tool. Skip to "Future directions" at the bottom for what's
still open.

---

Prospective governance checks for dotzen's AWS vocabulary, from the
EKS / ECS / Route 53 / ALB-NLB / ACM / Secrets Manager review. This is a
**backlog to pull from**, not committed design (that lives in
`docs/specs/*`). Each item is tagged:

- **Priority**: High / Med / Low (AI-gen frequency × security impact).
- **Fit**: _fits today_ (enum-add reusing an existing condition) or
  _needs Cn_ (a cross-cutting capability below).

Definition of Done for any item (per `docs/specs/07-development-workflow.md`):
written test-first, violating **and** passing fixtures, all gate subagents
green.

---

## Post-publish dogfooding findings (real module repos)

Running v0.0.x on real AWS module repos surfaced these, in priority order:

- ✅ **DONE (v0.0.2)** `npx`-scaffolded specs couldn't resolve the
  `@dotzen/dotzen` import — engine now aliases it to itself (spec loader).
- ✅ **DONE (v0.0.3)** Tag resolution through `var`/`local` refs and
  `merge(<literal>, var.tags)` — the ubiquitous module tag pattern. Reads
  the literal keys as a *partial* set (pass when required ⊆ literal;
  could-not-evaluate otherwise; never a false violation).
- ✅ **DONE (v0.1.2)** Full `merge()` tag resolution — parses `merge()`'s
  top-level args, so a caller-threaded **concrete** `var.tags` map makes the
  set *complete* and a genuinely-missing required tag becomes a real
  **violation** (not could-not-evaluate). Refs inside object *values* are no
  longer mistaken for map args; opaque/unresolvable args still degrade
  honestly. Surfaced by an env-layer simulation of the real module pattern.
- ✅ **DONE (v0.1.0, Tranche 1) — Module-following** (doc 08). Local
  `module {}` calls are followed: each call's inputs thread into the
  module's `var.*`, so caller-supplied cidrs/tags become concrete verdicts,
  traced as `env/prd › modules/rds/main.tf`. Also fixed: `cidr_blocks =
  var.list` (whole-list ref) now resolves (and honestly degrades instead of
  a silent pass).
- ✅ **DONE (v0.3.0, Tranche 2) — Module-following hardening** (doc 08). (a) Per-instantiation trace labels: each
  followed call's findings carry `(module-label)` — `env/prd ›
  modules/rds/main.tf (db_bad)` — so two calls of one module are
  distinguishable. (b) `count = 0` (literal, or a var that resolves to it)
  disables the module and it is skipped silently (correct, no resources to
  evaluate); an unresolvable `count` is followed once (honest, no key
  expansion). (c) Doc 08 DoD: non-followed modules (remote/registry/git
  source, source that escapes the scanned project, missing module dir) are
  recorded and surfaced as `couldNotEvaluate` under the stable ruleId
  `dotzen.module-following` — never a silent `0 checks`.
- ✅ **DONE (v0.3.0, Tranche 5) — Nested modules + module `for_each`** (doc 08).
  (a) `followModules` is now recursive: a followed module's own `module {}`
  calls are followed too, bounded by a path-stack of resolved absolute dirs
  — a cycle (module → module → itself, mutually or self-referential) is
  recorded as a `could-not-evaluate` skip rather than recursing forever.
  The trace accumulates the full call chain: `env/prd › modules/outer/main.tf
  (db) › modules/inner/main.tf (inner_db)` so a finding on a deep module
  names every hop. (b) Module `for_each` over a resolvable literal map or
  var-resolved list is expanded per element: one module instance per key,
  `each.value`/`each.key` threaded into the module scope (the `SOLE_REF`
  regex in `normalize.ts` now accepts `each.value`/`each.key`, so
  `resolveValue` follows them). The trace carries the per-key suffix
  `(db[bad])` / `(db[good])`. An unresolvable `for_each` (`toset(...)`,
  `var.x` no default) is followed once honestly — `each.*` inside degrades
  to `could-not-evaluate` via the engine, no false expansion. An empty
  resolved collection (`toset([])`) skips silently (like `count = 0`).
  Per-instance isolation preserved at every depth: each call's scope and
  trace label are independent.
  **Remaining (harder, lower-frequency):** caller inputs that are
  themselves unresolved compound expressions beyond sole refs — would
  require modeling Terraform built-in functions (`concat()`, `flatten()`,
  `toset()` for non-empty collections) across all attrs. Only `merge()`
  is partially handled (for tags). Deferred (broad effort, diminishing
  returns — the common case is sole-ref caller inputs, which already work).
  ✅ **DONE (v1.9.1):** `count` per-index expansion and `each.value.field`
  on objects — see below.
- ✅ **DONE (v0.1.3)** `mustHaveAssociated` through `local`/`var` indirection.
  Real modules route the parent ref through a local
  (`bucket = local.bucket_id`, where `local.bucket_id = aws_s3_bucket.main.id`).
  `resolveValue` already follows the chain — the bottom expr IS the resource
  ref — so the resolvable case already linked correctly. The actual gap was
  the **unresolvable** chain (`bucket = var.bucket_id` with no default and no
  module-caller input): the index keyed on `var.bucket_id` and never matched,
  producing a false violation on well-built modules. Fix: normalize now
  surfaces an explicit `resolvedRef` on the `unresolved` NormalizedValue
  (structured data, so the engine does not inspect var/local prefix
  conventions), and `buildAssociations` recorded unresolvable sole
  `${var.x}`/`${local.y}` exprs in a second index so
  `evalMustHaveAssociated` degrades to **couldNotEvaluate** instead of a
  false violation — the formal "omitted" outcome, matching `evalMustHaveTags`
  / `evalMustEqual`. Direct refs and resolvable chains still link via the
  same `resolvedRef` signal. The "companion resource that points at its
  parent by a literal name" gap is closed in v1.7 via the `literalLinks`
  index (a literal `via` value matching the parent's Terraform label links
  them, keyed by `childType|viaAttr` so unrelated attrs/types don't
  cross-link).
- ✅ **DONE** Open tag taxonomy — `mustHaveTags` accepts `(Tag | (string &
  {}))[]`, so org-specific tag keys work via a consumer's own enum (e.g.
  `enum OrgTag { ApmId = 'apm_id', CmdbAppId = 'cmdb_app_id' }`), keeping
  typo-safety without forcing a closed taxonomy. The `env-layer` integration
  fixture exercises a custom `OrgTag` enum with a missing-tag violation.
- ✅ **DONE (v0.1.3)** `jsonencode(...)` policy parsing — the top remaining IAM
  could-not-evaluate. Most real Terraform uses `jsonencode`, not literal JSON,
  for IAM policies and ECS `container_definitions`. The parser now extracts
  the HCL object/array literal inside `jsonencode(...)`: a recursive-descent
  parser (`parseHclValue`) handles nested objects, arrays, quoted strings
  (with escapes), booleans, numbers, and `null`; any interpolated value
  (`${var.x}` inside a string) or non-literal inner (`jsonencode(var.policy)`)
  degrades to `unresolved` → could-not-evaluate (consistent with the
  literal-JSON path). `Condition` blocks are now parsed too (keyed by
  operator then key, with string-list values), unblocking the [Low] S3
  SSL-only `aws:SecureTransport` check as a future condition. ECS
  `container_definitions = jsonencode([...])` is also parsed. Reuses
  `kind: 'parsed'` — zero engine changes except updated couldNotEvaluate
  reason strings.

---

## Cross-cutting capabilities (build these — they unlock multiple checks)

- ✅ **C1 — `denyValue(attr, values)`** (value-in-set) — DONE. (Kept
  `denyAcl` as-is rather than refactoring it onto `denyValue`; a
  `mustBeOneOf` allowlist variant remains a future option.)
- ✅ **C2 — `denyLiteral(attr)`** (literal-vs-reference) — DONE. A literal
  value is the violation; an unresolved `var`/`data` reference passes.
- ✅ **C3 — list-valued attributes + `listContains` / `listMustInclude`**
  — DONE. `normalize` now extracts arrays-of-scalars (nested → dotted key)
  into a `lists` map.
- ✅ **C4 — embedded-JSON inspection** — DONE for ECS `container_definitions`
  (reuses the IAM literal-JSON parser). Parsing the object argument of
  `jsonencode(...)` is still open (both IAM and ECS degrade to
  could-not-evaluate on it).
- ✅ **C5 — nested `default_action` inspection** — DONE (captured as the
  dotted attribute `default_action.type`; used by `denyPlaintextListener`).
- ✅ **C6 — cross-resource + same-resource presence** — DONE. Two
  conditions: `mustHaveAssociated(childType, via)` (a separate resource of
  `childType` must reference this one via `via` — association is by
  resource reference, built into an index once per run) and
  `mustHaveBlock(block)` (this resource must declare a given nested block,
  detected via the flattened dotted keys).

---

## Per-service checks

### ECS — worth building
- ✅ **DONE** `aws_ecs_service` → `network_configuration.assign_public_ip = true`
  → `denyWhenTrue` on the nested boolean. Public-IP Fargate tasks.
- ✅ **DONE** `aws_ecs_task_definition` → `container_definitions` privileged
  containers (`privileged = true`) via `denyPrivilegedContainers`. Plaintext
  env secrets still open.

### EKS — high value, mostly gated on C3
- ✅ **DONE** `aws_eks_cluster` → `vpc_config.endpoint_public_access` must be
  false → `mustBeFalse` (a new condition — `endpoint_public_access` defaults
  to *true*, so absent must violate; `denyWhenTrue` would silently pass it).
- ✅ **DONE** `vpc_config.public_access_cidrs` contains `0.0.0.0/0` via
  `listContains`.
- ✅ **DONE** `enabled_cluster_log_types` includes `audit`/`api` via
  `listMustInclude`.
- ✅ **DONE** `encryption_config` present (secrets envelope encryption) via
  `mustHaveBlock` (C6, same-resource block presence).

### ALB / NLB (`aws_lb`, `aws_lb_listener`) — worth building
- ✅ **DONE** `aws_lb` → `access_logs.enabled = true` → `mustBeTrue`
  (nested boolean).
- ✅ **DONE** `aws_lb` → `drop_invalid_header_fields = true` → `mustBeTrue`.
- ✅ **DONE** `aws_lb_listener` → weak `ssl_policy` (TLS 1.0/1.1) via
  `denyValue`.
- ✅ **DONE** `aws_lb_listener` → plaintext `protocol` via
  `denyPlaintextListener`, exempting HTTP→HTTPS redirect listeners
  (`default_action.type = "redirect"`).

### Secrets Manager — one high-value flagship
- ✅ **DONE** hardcoded-secret detection via `denyLiteral` across
  `aws_secretsmanager_secret_version.secret_string`,
  `aws_db_instance.password`, `aws_rds_cluster`/`aws_redshift_cluster`
  `master_password`, and `aws_elasticache_replication_group.auth_token`.
  Complements gitleaks/CI secret scanning as defense-in-depth (structural,
  precise, resource-aware). General "any secret anywhere" scanning stays
  out of scope (that's gitleaks' job — doc 01).
- ✅ **DONE** `aws_secretsmanager_secret` → rotation enabled (the separate
  `aws_secretsmanager_secret_rotation` resource must reference it) via
  `mustHaveAssociated` (C6, `warn`).
- ✅ **DONE (v1.7)** secret resource-policy wildcard (reuses IAM parsing).
  `denyPublicPrincipal` already parses any resource's inline `policy` via
  `policyOf` and flags an `Allow` + `Principal: "*"`; a rule targeting
  `aws_secretsmanager_secret_policy` governs it unchanged — no new
  condition, no engine change. The `cisAws` preset ships
  `no-public-secret-policy` (`block`) — the secret-store analog of the
  IAM-policy `Principal: "*"` rule. 4 `evaluate.secret.test.ts` cases pin
  the contract (public flag, least-privilege pass, Deny+"*" pass,
  unresolved→CNE).

### Logging / audit (CIS AWS §3) + IAM baseline (§1) — Tier A, DONE
- ✅ **DONE** `aws_cloudtrail` → `is_multi_region_trail` +
  `enable_log_file_validation` (`mustBeTrue`) and KMS encryption
  (`kms_key_id` present, via the new `mustBeSet`). CIS §3.1/3.2/3.7.
- ✅ **DONE** `aws_iam_account_password_policy` → length >= 14 +
  reuse-prevention >= 24 (`mustBeAtLeast`), full complexity (`mustBeTrue`),
  and `max_password_age <= 90` (`mustBeAtMost`).
  CIS §1.8/1.9/1.11.
- ✅ **DONE** IAM over-permission depth: `denyIamWildcard` now also flags
  `NotAction` on `Allow` (over-broad grant) and sharpens the message for
  `Action:"*"` + `Resource:"*"`. Flagging `Resource:"*"` *alone* was
  deliberately NOT added — it is legitimate in most Allow statements, so it
  would be false-positive-prone.
- ✅ **DONE (v0.1.3 / v1.7)** AWS Config recorder settings —
  `aws_config_configuration_recorder` with `mustBeTrue` on
  `recording_group.all_supported` (CIS §3.1) and
  `recording_group.include_global_resource_types` (CIS §3.2). Reuses existing
  conditions with new vocabulary; no engine changes. **IAM Access Analyzer
  presence (v1.7)** — the `aws_accessanalyzer_analyzer` vocabulary was already
  present, but the useful check ("does an analyzer exist?") is a project-level
  presence assertion the engine did not support. Added the `requireResource`
  condition (the first non-per-resource condition): evaluated once in a
  PROJECT pass, violates with a synthetic `<project>:0` location when no
  resource of the required type exists anywhere in the scanned project.
  CIS AWS §2.4 is now in the `cisAws` preset. Pair with `.allResources()`;
  environment/alias/region filters are ignored for this condition (it is
  about the project as a whole). Combines freely with per-resource
  conditions on the same rule.
- ✅ **DONE (v0.1.3)** S3 SSL-only bucket policy (`aws:SecureTransport`) —
  the new `requireSslOnlyPolicy` condition inspects the now-parsed
  `Condition` blocks for a `Deny` with `Bool["aws:SecureTransport"]`
  including `"false"` (case-insensitive). Passes when no policy exists
  (combine with `mustHaveAssociated` to require a policy); unresolved
  policies degrade to could-not-evaluate. CIS AWS.

### VPC / networking
- ✅ **DONE** `aws_vpc` → flow logging enabled (a separate `aws_flow_log`
  must reference it via `vpc_id`) via `mustHaveAssociated` (C6, `warn`).
- ✅ **DONE** `aws_subnet` → `map_public_ip_on_launch` (`block`) and
  `assign_ipv6_address_on_creation` (`warn`) via `denyWhenTrue`.
- ✅ **DONE (v1.7)** Network ACL rules (`aws_network_acl_rule`,
  `aws_network_acl`, `aws_default_network_acl`) — the stateless subnet-level
  firewall. Different shape from SG ingress (`rule_number`, `egress`,
  `rule_action`/`action`, `cidr_block` singular), so a new normalize path —
  BUT no new evaluator: the three NACL shapes map into the cloud-neutral
  `ingress` field that the EXISTING `denyIngress` condition already reads.
  `naclRuleToIngress` (standalone) filters on `egress = false` + literal
  `rule_action = "allow"` (a deny rule is restrictive — skip; absent/unresolved
  includes honestly, matching the AWS provider's `egress` default of false).
  `naclInlineIngress` (`aws_network_acl` / `aws_default_network_acl` inline
  `ingress {}` blocks) applies the same action filter via the shared
  `naclEntryToIngress`. `cidr_block` + `ipv6_cidr_block` both feed
  `cidrBlocks`. The `cisAws` preset ships `nacl-no-public-ssh-rdp` (`warn`)
  targeting both the standalone and inline forms — the subnet-edge analog of
  the SG `denyIngress` rule one layer up. 8 `normalize.nacl.test.ts` +
  5 `evaluate.nacl.test.ts` cases pin both halves.
- **Skip — needs a graph layer** public-vs-private subnet checks ("no DB in
  a public subnet"). Requires a multi-hop join
  (`subnet → route_table_association → route → internet gateway`), which
  the per-resource + single-hop (C6) engine deliberately does not do.
  A genuine v2 architectural decision, not a rule.

---

## Multi-cloud (Terraform/HCL, so the whole pipeline is reused)

The engine is provider-neutral. Adding a cloud is per-provider **vocabulary
+ rules**, plus a small `normalize` mapper only for structures that don't
already flatten generically (network rules, mainly). Decision (recorded in
doc 02): each provider gets its own vocabulary module (`AzureResource` /
`GcpResource` and their `*Attribute` companions) behind shared
`AnyResource`/`AnyAttribute` unions — not one giant enum.

### Azure (azurerm) — initial CIS slice, DONE
- ✅ NSG SSH/RDP inbound from internet — `denyIngress`, via an Azure NSG →
  ingress `normalize` mapper (`*`/`Internet` → `0.0.0.0/0`). A rule on
  `azurerm_network_security_group` judges its inline `security_rule` blocks
  and, through the engine's table of separate resources (`CHILD_SCOPES`,
  `src/engine/scope.ts`), each standalone `azurerm_network_security_rule`.
  Both are tested with the rule as `cisAzure` ships it. DONE for the
  standalone form in 2.5.4: this item said so before, but the preset's rule
  did not reach it, a **silent false pass** up to 2.5.3 (see the CHANGELOG).
- ✅ Storage: public blob (`allow_nested_items_to_be_public`, `mustBeFalse`),
  `min_tls_version` = TLS1_2 (`mustEqual`), public network access
  (`denyWhenTrue`, warn).
- ✅ MSSQL: hardcoded `administrator_login_password` (`denyLiteral`), weak
  `minimum_tls_version` (`denyValue`), public network access (warn).
- ✅ Key Vault `purge_protection_enabled` (`mustBeTrue`); AKS
  `private_cluster_enabled` + `local_account_disabled` (warn); ownership
  tags (`mustHaveTags`).
- ✅ **CIS-L1 tranche 1:** App Service `https_only`; PostgreSQL/MySQL
  single-server `ssl_enforcement_enabled` + `public_network_access_enabled`;
  Container Registry `admin_enabled`; Cosmos DB `public_network_access_enabled`.
- ✅ **CIS-L1 tranche 2:** RBAC over-permission — `role_definition`
  `permissions.actions` contains `*` (`listContains`, the analog of AWS
  `Action:"*"`) and `role_assignment` Owner (`denyValue`, warn). Needed
  **no new parse shape** — the `permissions` block flattens to a list.
- ✅ **CIS-L1 breadth:** storage + Key Vault `network(_rules|_acls).default_action`
  = Deny (`mustEqual`, warn); managed-disk `disk_encryption_set_id` CMK
  (`mustBeSet`, warn); Key Vault diagnostic-logging presence
  (`mustHaveAssociated` on `azurerm_monitor_diagnostic_setting`, warn).
- **Azure ~ CIS L1 reached.** ✅ **DONE (v1.8.0)** — the optional niche
  remainder is shipped: storage infrastructure-encryption, App Service
  min-TLS (client-cert deliberately skipped — not a universal control),
  Cosmos DB local-auth. Three `warn` `cisAzure` rules reusing existing
  conditions; two new `AzureAttribute` members.

### GCP (google) — initial CIS slice, DONE
- ✅ `google_compute_firewall` SSH/RDP from `0.0.0.0/0` — `denyIngress`, via
  a GCP firewall → ingress `normalize` mapper (INGRESS-only; `allow` blocks
  over `source_ranges`; empty `ports` = all ports).
- ✅ `google_storage_bucket`: `public_access_prevention` = enforced
  (`mustEqual`), `uniform_bucket_level_access` (`mustBeTrue`).
- ✅ Public-IAM anti-pattern: `google_storage_bucket_iam_member` /
  `google_project_iam_member` — `allUsers`/`allAuthenticatedUsers` members
  and primitive `roles/owner` / `roles/editor` (all block) via
  `denyValue`. This is the concept-not-parity analog of AWS `Action:"*"`.
  Through the engine's table of separate resources (`CHILD_SCOPES`,
  `src/engine/scope.ts`), a `denyValue` on the member or the role also judges
  each `_iam_binding` and `_iam_policy` of a bucket or a project (a policy
  from a `data.google_iam_policy` of the same module, or JSON), and one on the
  member of a bucket also access control lists (`google_storage_bucket_access_control`,
  `google_storage_bucket_acl`, `google_storage_default_object_acl`). All are
  tested with the rules as `cisGcp` ships them. DONE for these forms in
  2.5.5: the rules did not reach them, a **silent false pass** up to 2.5.4
  (see the CHANGELOG). DONE in 2.5.7, for a rule of one's own only: an access control
  list writes a member as `group-…`, `user-…` (a service account too),
  `domain-…` or `project-owners-…`, where IAM writes `group:…`, `user:…`,
  `serviceAccount:…`, `domain:…` or `projectOwner:…`, and `denyValue` compared
  the text, so a rule that named one form passed the other. A rule that denies
  IAM's form now finds the list's too (`src/engine/entities.ts`), and one that
  names the list's form works as before. Could-not-evaluate where the list has
  a project's number or the ID of a user or a group, which nothing in the files
  links to a member of IAM.
- ✅ `google_compute_instance` broad `cloud-platform` scope (`listContains`,
  warn); Cloud SQL hardcoded `root_password` (`denyLiteral`) + public IPv4
  (`mustBeFalse` on the *deep-nested* `settings.ip_configuration.ipv4_enabled`
  — confirms the flattener recurses past one level).
- ✅ **CIS-L1 tranche 1:** GKE `enable_legacy_abac` (block) +
  `private_cluster_config.enable_private_nodes` + `network_policy.enabled`
  (warn); instance `can_ip_forward` (block) + Shielded-VM
  `shielded_instance_config.enable_secure_boot` (warn); Cloud SQL `ssl_mode`
  (via the new `mustBeOneOf` allowlist condition, warn); KMS
  `rotation_period` (`mustBeSet`).
- ✅ **CIS-L1 tranche 2:** instance no-public-IP — `access_config` present
  via the new `denyBlockPresence` + normalize block-path tracking (catches
  even an empty `access_config {}`).
- ✅ **CIS-L1 breadth:** subnetwork VPC flow logs (`mustHaveBlock(log_config)`,
  warn); bucket versioning (`mustBeTrue`, warn) + access logging
  (`mustHaveBlock(logging)`, warn).
- **GCP ~ CIS L1 reached.** ✅ **DONE (v1.9.0)** — the optional niche
  remainder is shipped: Cloud Audit Logs config presence
  (`requireResource` — uses the v1.7 project-level condition), GKE Shielded
  Nodes, and BigQuery dataset public access (standalone + inline first-block;
  multi-block inline is a known flattener gap, documented). Three `cisGcp`
  rules reusing existing conditions; new vocab:
  `GcpResource.ProjectIamAuditConfig`, `GcpAttribute.ShieldedNodesEnabled`,
  `GcpAttribute.SpecialGroup`, `GcpAttribute.AccessSpecialGroup`.
- ✅ **GKE Autopilot clusters: two false findings** — DONE in 2.12.0 (`scopeOf`,
  `evaluate.ts`). Google always has Workload Identity and Shielded Nodes on there, and
  the provider refuses `enable_shielded_nodes` beside `enable_autopilot`. The two rules
  of `cisGcp` leave such a cluster out, by the new filter `.unlessTrue()`.
- **`gke-shielded-nodes` warns on a Standard cluster that leaves the argument out** —
  OPEN, precision, not decided. The google provider's default is `true` since 4.0.0, and
  it was `false` before, so the rule goes by what is written (on purpose: the test in
  `evaluate.gcp.test.ts`). In a sample of public Terraform that is 51 of the 73 clusters
  that do not write `enable_autopilot`. Options: could-not-evaluate where it is left out,
  as for `minimum_tls_version` in `cisAzure` (`.couldNotEvaluateWhenLeftOut()` does not
  go with `.mustBeTrue()` yet), or by the version of the provider that the project asks
  for.

### API Gateway (beyond CIS L1 — Well-Architected security)
Not part of any cloud's CIS Foundations L1, added as demand-driven breadth.
- ✅ **AWS** `aws_api_gateway_method` `authorization` != `NONE` (`denyValue`,
  warn — CORS `OPTIONS` is the known exception); `aws_api_gateway_stage` /
  `aws_apigatewayv2_stage` access logging (`mustHaveBlock(access_log_settings)`,
  warn); stage `xray_tracing_enabled` (`mustBeTrue`, warn).
- ✅ **Azure** `azurerm_api_management` legacy protocol toggles
  (`security.enable_frontend_tls10/tls11`, `enable_backend_ssl30` via
  `denyWhenTrue`, block) + `public_network_access_enabled` (warn).
- **Skip — GCP.** `google_api_gateway_*` puts auth/security in the OpenAPI
  `api_config` document, not in statically-inspectable HCL attributes — so
  there's little to check without parsing an embedded spec. Apigee is heavy
  and rarely AI-generated. Revisit only if a customer needs it.

### Certificate Manager (ACM) — deprioritized (low value)
Thin governance surface; ACM-managed certs auto-renew. Only minor,
compliance-flavored candidates: `validation_method = "DNS"`, certificate
transparency logging enabled, key-algorithm strength. **Skip** unless a
specific compliance requirement demands it.

### Route 53 — deprioritized (low value)
No common "AI writes dangerous Route 53" pattern. Only minor items:
DNSSEC enabled, query logging. **Skip** unless a compliance need arises.

### Serverless functions (v0.2.0) — DONE
First cross-cloud serverless tranche: AWS Lambda, Azure Functions, GCP
Cloud Run Functions. All reuse existing conditions (no new condition kinds);
the engine work was extending `denyPlaintextEnvSecrets` to serverless
env-var **maps** (not just ECS `container_definitions` JSON) and fixing GCP
`labels` tag extraction.
- ✅ **AWS Lambda** (`aws_lambda_function`) — X-Ray active tracing
  (`mustEqual` on `tracing_config.mode`, warn), env-var KMS encryption
  (`mustBeSet` on `kms_key_arn`, warn), plaintext env-var secrets
  (`denyPlaintextEnvSecrets`).
- ✅ **Azure Functions** (`azurerm_linux_function_app` /
  `azurerm_windows_function_app` / `azurerm_function_app`) — HTTPS-only
  (`mustBeTrue`), TLS 1.2 floor (`mustEqual` on
  `site_config.minimum_tls_version`, warn), public network access
  (`denyWhenTrue`, warn), managed identity (`mustHaveBlock(Identity)`,
  warn — present = use AAD, not a shared/local credential), plaintext
  `app_settings` secrets (`denyPlaintextEnvSecrets`), diagnostic logging
  (`mustHaveAssociated` on `azurerm_monitor_diagnostic_setting`, warn).
- ✅ **GCP Cloud Run Functions** (`google_cloudfunctions2_function`) —
  unrestricted ingress (`denyValue` on `ALLOW_ALL`), runtime service
  account (`mustBeSet` on `service_config.service_account_email`, warn),
  plaintext env-var secrets (`denyPlaintextEnvSecrets`).
- ✅ **Shared ownership tags** across all serverless resource types
  (`mustHaveTags`).
- ✅ **Engine: `denyPlaintextEnvSecrets` extended to env-var maps.** New
  `EnvVarsInfo` model + `envVarsOf` extractor handles
  `environment.variables` (Lambda), `app_settings` (Azure Functions),
  `service_config.environment_variables` (Cloud Run Functions). A
  whole-map reference (`= var.x`) degrades to could-not-evaluate; a mixed
  literal/reference map yields definite verdicts for the literal secrets.
- ✅ **Engine: GCP `labels` tag extraction.** `tagsOf` / `environmentOf`
  now read `labels` for `google_*` resources (was `tags`-only — a false
  could-not-evaluate on GCP resources that use `labels`).

---

## Suggested sequencing

1. ✅ **DONE — cheap wins** — ECS `assign_public_ip`, EKS
   `endpoint_public_access` (via the new `mustBeFalse`), ALB
   `access_logs.enabled` + `drop_invalid_header_fields`.
2. ✅ **DONE — C3** list attributes → EKS public CIDRs + control-plane logging.
3. ✅ **DONE — C1** `denyValue` → ALB weak TLS policy.
4. ✅ **DONE — C5** `default_action` → ALB HTTP→HTTPS listener check.
5. ✅ **DONE — C4** embedded-JSON → ECS `container_definitions` (privileged).
6. ✅ **DONE — C2** `denyLiteral` → Secrets Manager `secret_string` + DB
   passwords.

**All planned capabilities (C1–C6) are built.**

Post-roadmap additions (done): EC2 `root_block_device.encrypted` +
`associate_public_ip_address`; S3 bucket-policy `Action: "*"` (reuses the
IAM parser on `aws_s3_bucket` / `aws_s3_bucket_policy`); **C6 cross-resource
presence** → S3 server-side encryption (`block`) + versioning (`warn`), EKS
`encryption_config`, Secrets Manager rotation (`warn`).

Tier A (CIS logging/audit + IAM baseline) is built: CloudTrail hardening,
IAM password policy, IAM `NotAction`/full-admin depth, plus the `mustBeSet`
capability. AWS now reads as credibly CIS-aligned; **multi-cloud (Azure/GCP)
is the natural next move** — both are Terraform/HCL, so the whole pipeline
(hcl2json → normalize → conditions → report) carries over and expansion is
almost pure vocabulary + rules.

Still open (secondary):
ACM / Route 53 (deprioritized). Note on C6: association is by *resource reference*
(`bucket = aws_s3_bucket.x.id`), the idiomatic wiring — and a `var`/`local`
chain that bottoms out at a resource ref is followed.
A companion resource that references its parent by a LITERAL string
matching the parent's Terraform label (`bucket = "data"` for
`aws_s3_bucket.data`) is ALSO linked (v1.7) — a heuristic for the common pattern of naming a resource to
match its cloud identifier. An *unresolvable* chain (`var.x` with no
default and no module input) degrades to could-not-evaluate rather than
a false violation.

---

## 1.0.0 — engine feature-complete + product surface

### Terraform structure coverage (DONE)

- ✅ **Provider `default_tags`/`default_labels` inheritance** — a provider's
  default tags merge into the resource's tag set; threaded through module
  following (nested modules inherit the root's defaults). Fixes a false
  violation on tagless resources whose tags come from the provider. Until
  2.13.0 those of all provider blocks were one set for every resource, and
  `default_labels` was looked for as a block, which it is not (see "The
  default tags of a provider block" below).
- ✅ **Resource `count = 0` / `for_each`-empty skip** — disabled resources
  are skipped silently (no false violation). Unresolvable `count`/`for_each`
  followed once (honest).
- ✅ **Resource `for_each` per-element expansion** — a resolvable `for_each`
  expands into one `NormalizedResource` per element, with `each.*` threaded
  into a per-instance scope. Violations show `type.name[key]`.
- ✅ **`dynamic` blocks beyond ingress/egress** — a `dynamic "settings" {}`
  on any block (except ingress/egress/tags) is expanded into `<name>.*`
  attributes. `mustHaveBlock`/`denyBlockPresence` see the block.
- ✅ **Data sources as governed resources** — `data "aws_ami" "x" {}`
  normalized with type `data.aws_ami`; existing conditions apply.
- ✅ **Provider alias scoping + module `providers` map remapping** —
  `.providerAlias(X)` scopes a rule to a provider alias; a module call's
  `providers = { aws = aws.dr }` remaps the child's default to the parent
  alias.
- ✅ **Conservative ternary evaluation** — `${ref (==|!=) scalar ? scalar
  : scalar}` resolves to a literal; anything compound stays unresolved.
- ✅ **Meta-arg filtering** — `count`/`for_each`/`depends_on`/`provider`
  excluded from attribute harvesting; `lifecycle` kept as nested block.

### New rule conditions (DONE — 20+)

- Resource: `denyProvisioner`, `denyIgnoreChanges`,
  `denyPlaintextConnectionSecret`, provider-alias scoping.
- Output: `denyInsensitiveSecretOutput` (multi-segment data-source attrs).
- Binding: `denyInsensitiveVariable`, `denyPlaintextLocalSecret`.
- Settings: `requireExactTerraformVersion`, `denyFloatingProviderVersion`,
  `requireEncryptedBackend`, `denyLocalBackend`.
- Module-call: `denyFloatingModuleVersion`.
- Lifecycle: `mustBeTrue`/`denyWhenTrue` on `lifecycle.prevent_destroy` /
  `create_before_destroy` (via `LifecycleAttribute` enum — no new condition).

### New vocabulary (DONE)

- `Provisioner { LocalExec, RemoteExec, File }`
- `LifecycleAttribute { PreventDestroy, CreateBeforeDestroy, IgnoreChanges }`
- `DataResource { AwsAmi }`, `DataAttribute { AmiOwners }`
- `AwsAttribute.AtRestEncryptionEnabled`, `TransitEncryptionEnabled`

### Product surface (DONE)

- ✅ **Inline ignore directives** (`# dotzen:ignore[: reason]`) — suppress
  findings on a block; anchored regex (no false match on string values).
- ✅ **Frozen JSON schema** (`schemaVersion: 1`) — top-level + per-entry
  fields pinned by a schema-stability test.
- ✅ **Curated CIS presets** — `cisAws` (23 rules), `cisAzure` (17),
  `cisGcp` (21). Each proven end-to-end on real Terraform fixtures.
- ✅ **CI integration templates** — GitHub Actions + GitLab CI YAML.
- ✅ **Performance verified** — ~195ms for 1200 resources.
- ✅ **Scaffold updated** — shows presets, new conditions, ignore directives.

**The engine is feature-complete for static Terraform governance across
AWS, Azure, and GCP.** 492 unit + 34 integration tests. Build, typecheck,
lint, format all green.

### Vocabulary breadth — DONE

Running dotzen against a **realistic RDS fixture** (variables, locals,
ternaries, supporting resources) revealed that 50% of a real deployment's
resources are NOT in the vocabulary — `aws_iam_role`,
`aws_iam_role_policy_attachment`, `aws_cloudwatch_metric_alarm`,
`aws_db_subnet_group`, `aws_db_parameter_group`, `aws_ssm_parameter`. The
ungoverned telemetry surfaces these correctly, but the coverage gap is
real. The first batch (7 types) was added and cut ungoverned from 8 → 1
on the fixture.

**DONE:**

1. ✅ **DONE — Add the full AWS supporting-resource vocabulary** —
   `AwsResource` grew from 57 → 521 members across VPC/network, IAM,
   storage, compute, monitoring, Route53/ACM, EKS/ECS, RDS variants,
   EFS/FSx, KMS/Secrets/SSM, CloudTrail/Config, SQS/SNS/Kinesis,
   EventBridge, ALB/NLB, Lambda, Elastic Beanstalk/AppRunner/Lightsail,
   Glue/Athena/EMR/Step Functions, CloudFront/WAF/Shield/GAX, DynamoDB/
   ElastiCache/MQ/MSK, VPC Lattice/Verified Access/Network Firewall,
   SES/Pinpoint/Connect, Backup/DR, RAM/Macie/GuardDuty/Detective/
   SecurityHub/Inspector, Organizations/SSO/Transfer, AppConfig/Amplify,
   and more. Also: AWS enums extracted to `src/vocabulary/aws.ts` (mirrors
   azure.ts/gcp.ts/data.ts pattern), halving `index.ts` from 325 → 166
   lines.

2. ✅ **DONE — Add Azure + GCP supporting resources** —
   `AzureResource` grew from 19 → 318, `GcpResource` from 7 → 227.
   Azure covers networking (VNet/subnet/NIC/LB/DNS/Frontdoor/CDN),
   compute (VM/VMSS), storage, databases (MSSQL/PostgreSQL-flexible/
   MySQL-flexible/CosmosDB/DataFactory/Databricks/Synapse), containers
   (AKS/container-app/service-fabric), IAM, key vault, security (sentinel/
   security-center), backup/recovery, event-grid/service-bus/event-hub/
   IoT/SignalR, API management, app service, resource groups/policy.
   GCP covers compute (disk/image/snapshot/instance-group/autoscaler/
   target-pool/proxy/url-map/backend-service/forwarding-rule/health-check/
   ssl-cert/security-policy/router/vpn), networking (VPC/shared-VPC/DNS),
   storage (bucket-object/acl/IAM/filestore), IAM (project/org/folder/
   service-account/workload-identity), SQL, GKE, KMS, cloud-run,
   pub-sub/eventarc/tasks, bigquery/dataflow/dataproc/composer,
   spanner/firestore/memorystore, cloudbuild/clouddeploy, secret-manager,
   network-security, VPC-SC, apigateway/apigee, logging/monitoring,
   cloud-trace, identity-platform, billing, vertex-AI, binary-authorization/
   artifact-registry.

3. ✅ **DONE — Add the comparison-in-local eval pattern** — new
   `tryEvalComparison()` helper in `normalize.ts` evaluates
   `${ref (==|!=) scalar}` (no ternary). `tryEvalTernary()` extended to
   accept bare-ref conditions `${local.is_prod ? a : b}` where
   `local.is_prod` resolves to a boolean (directly or via a comparison
   stored in a local). Non-boolean literals (strings/numbers) stay
   unresolved — Terraform forbids them as conditions, so we refuse to
   guess. 5 new unit tests + 3 integration tests pin the behavior.

4. ✅ **DONE — `UTILITY_TYPES` silently-skipped set** — new
   `UTILITY_TYPES` set in `normalize.ts` covering `random_password`,
   `random_string`, `random_id`, `random_uuid`, `random_shuffle`,
   `random_pet`, `random_integer`, `random_bytes`, `terraform_data`.
   Silently skipped in `collectUngoverned` — neither governed nor
   surfaced as a coverage gap. 3 unit tests prove: real gaps still
   surface, utilities don't, `data.random_*` also skipped.

5. ✅ **DONE — Realistic fixture as a permanent integration test** —
   `realistic-rds/` wired into `check.test.ts` with pinned assertions:
   3 violations, 1 couldNotEvaluate, 0 ungoverned (random_password
   silently skipped), 32 passed.

6. ✅ **DONE — Dogfood via AI-style fixtures × 3 clouds** — three
   comprehensive AI-generated Terraform fixtures created
   (`realistic-aws/`, `realistic-azure/`, `realistic-gcp/`), each ~25-40
   resources with variables, locals, ternaries, `random_*` utilities,
   local module calls, deliberately ungoverned resource types, and
   couldNotEvaluate cases. Pinned integration tests assert v/p/cne/
   ungoverned counts per cloud. Results:
   - AWS: 1 violation, 55 passed, 1 CNE, 1 ungoverned.
   - Azure: 4 violations, 13 passed, 1 CNE, 1 ungoverned.
   - GCP: 4 violations, 9 passed, 1 CNE, 1 ungoverned.
   Total recognized types: 1003 (was 83). Ungoverned noise on real
   module repos should drop from ~50% to <5%.

**Bug fix:** `findTfFiles` in `parse.ts` was using `fs.readdirSync(dir,
{ recursive: true })` — recursive scan discovered `.tf` files in
`modules/` subdirectories directly AND `followModules` re-normalized
them via `module {}` calls → duplicate violations on governed resources
inside local modules. Fixed: non-recursive scan (top-level `.tf` files
only), matching Terraform's own root-module loading behavior.

**Vocabulary verification:** All 1003 enum values verified against the
actual HashiCorp Terraform provider documentation (AWS 1678 resources,
Azure 1103, GCP 1465 with IAM expansion). Results: AWS 484/484 (100%),
GCP 201/201 (100%), Azure 266/318 (84% — the 52 unverified are
deprecated-but-real resources like `azurerm_app_service`,
`azurerm_function_app`, `azurerm_mariadb_*`, `azurerm_mysql_server`,
`azurerm_postgresql_server` that are still in the provider but not in
current docs; kept intentionally). 63 fabricated/wrong-named values
removed (37 AWS + 26 GCP); 7 AWS `transit_gateway` values renamed to
`ec2_transit_gateway` (correct Terraform resource type includes the
`ec2_` prefix).

---

## Next steps (post-verification)

1. ✅ **DONE — Rules for the new vocabulary (first batch)** — added 7
   new preset rules governing previously-ungoverned resource types:
   - `coreSecurity`: CloudWatch log group retention (`mustBeSet`,
     warn), SQS queue KMS encryption (`mustBeSet`, warn), SNS topic KMS
     encryption (`mustBeSet`, warn), EFS file system encryption
     (`mustBeTrue`).
   - `cisAws`: EKS node group no direct SSH (`denyBlockPresence` on
     `remote_access` block — use SSM Session Manager instead).
   - `cisGcp`: GKE Workload Identity (`mustHaveBlock` on
     `workload_identity_config`).
   New vocabulary: `AwsAttribute.RetentionInDays`, `KmsMasterKeyId`;
   `Block.RemoteAccess`, `Block.WorkloadIdentityConfig`. CIS GCP smoke
   fixture updated (good_gke cluster now has `workload_identity_config`).
   Remaining: ~910 types still ungoverned-by-rule — future batches by
   security impact (S3 access logging, IAM user inline policies, ECS
   container insights, Route53 DNSSEC, etc.).

2. ✅ **DONE — Ref-branch ternary resolution** — `tryEvalTernary` now
   resolves sole-ref branches through scope. The pattern
   `${local.is_prod ? 30 : var.retention}` where `var.retention` has a
   default now resolves to the default value instead of degrading to
   could-not-evaluate. The chosen branch is resolved via `resolveValue`,
   so ref chains (var→local→literal), nested ternaries, and comparison
   locals all resolve. Compound branch expressions (arithmetic, function
   calls) stay unresolved (conservative). 5 new unit tests; realistic-rds
   and realistic-aws fixtures updated (CNE 1→0).

3. ✅ **DONE — Real-world dogfood (3 clouds)** — ran v1.4.3 against
   `terraform-aws-modules/terraform-aws-vpc` (5 .tf files),
   `Azure/terraform-azurerm-aks` (8 .tf files), and
   `terraform-google-modules/terraform-google-kubernetes-engine` (12 .tf
   files). Results: 1192 checks, 4 real violations (AKS private endpoint,
   Contributor role, GKE private nodes, GKE legacy ABAC), 17 CNE
   (legitimately unresolvable: data-source IAM policies, interpolated IAM
   members, compound firewall expressions), 46 ungoverned → 14 after
   fixes. Zero false positives after the config-flag suffix skip. Drove
   4 fixes (landed in v1.5.0): false-positive elimination, UTILITY_TYPES
   expansion, data source vocabulary, azapi_update_resource. Noise floor:
   2.6% (was ~50% pre-vocabulary expansion).

4. ✅ **DONE — Azure deprecated-resource verification** — cloned the
   azurerm provider Go source and grep'd the `ResourcesMap` registration
   files for all 52 "orphan" type strings. Results: 16 exact match (kept),
   10 renamed (generic type replaced with specific subtypes — `azurerm_metric_alert`
   → `azurerm_monitor_metric_alert`, `azurerm_traffic_manager_endpoint` →
   `azurerm_traffic_manager_external_endpoint` + 3 others, `azurerm_policy_exemption`
   → 4 scoped variants, `azurerm_automation_variable` → 5 typed variants),
   26 completely removed from the provider (dead enum values that match
   no real HCL). Removed 36 dead values, added 20 verified subtypes.
   Azure enum: 318 → 302 (303 actual after format). 1 preset fix:
   `cis-azure.ts` MysqlServer → MysqlFlexibleServer (the deprecated
   single-server was removed from the provider; flexible server is the
   current resource). All 4 gates green: 577 tests, typecheck, lint, format.

---

## Post-dogfood improvements

5. ✅ **DONE — GCP interpolated IAM member resolution** — eliminates the
   `member = "serviceAccount:${google_service_account.default.email}"`
   pattern (12 of 14 couldNotEvaluate on the
   `terraform-google-kubernetes-engine` dogfood) via two conservative
   changes:
   - **Resolver** (`normalize.ts` `tryEvalConcat`): the form
     `prefix${sole_ref}suffix` — exactly one interpolation that is a
     sole `var.x`/`local.y`/`each.*` reference surrounded by bare literal
     text — resolves to the concatenated literal when the ref resolves
     through scope. Multi-interpolation strings, compound inner exprs
     (ternaries, function calls), and resource-attribute refs (no scope
     entry) stay unresolved honestly.
   - **`denyValue` literal-prefix rule** (`evaluate.ts`
     `denyValueExcludedByLiteral`): the change that actually eliminates
     the GKE CNE. A resource-attribute ref (`google_service_account.x.email`)
     is *not* resolvable statically, so the resolver cannot help — but the
     resolved value always starts with `serviceAccount:` and so can never
     equal a bare denylist scalar like `allUsers`. The evaluator now
     returns a definite PASS (not couldNotEvaluate) when an unresolved
     expr's single `${...}` block has literal prefix/suffix text that
     rules out every denylist scalar (`D.startsWith(prefix) &&
     D.endsWith(suffix) && D.length >= prefix.length + suffix.length`).
     Conservative limits fall back to CNE: multiple interpolations, a
     dynamic denylist scalar containing `${`, no literal text outside the
     interpolation, or a prefix that is consistent with a denylist scalar
     (e.g. `allUser${var.s}` could resolve to `allUsers`).
     11 new `evaluate.compound.test.ts` cases + 10 new
     `normalize.resolve.test.ts` cases pin both halves.

  5b. ✅ **DONE (v1.9.31-pre) — Bare resource-attr `member` ref (dogfood round 11).**
     The bare-ref analog of item 5: `member = google_service_account.<name>[<idx>].member`
     has NO literal text, so the prefix/suffix rule can't help — but the
     provider type-system guarantees the value is a service-account identifier,
     which can never equal a bare public-principal scalar (`allUsers` /
     `allAuthenticatedUsers`). New `denyValueExcludedByResourceAttr` returns a
     definite PASS (not CNE) for `google_service_account.*.{member,email,name}`
     refs when no denylist scalar could itself be a service-account identifier
     (conservative `serviceAccount:` / `@` guard). Dropped the
     terraform-google-kubernetes-engine module from 15 CNE → 3 (the 12
     `.member`-ref IAM members now PASS). 5 new `evaluate.compound.test.ts` cases.

6. ✅ **DONE — More rules for the governed surface (batches 2+3)** —
   batch 2 (v1.5.1): DynamoDB encryption + PITR, S3 access logging, ALB
   access logging. Batch 3 (v1.5.3): RDS cluster encryption, S3 bucket
   versioning (`mustHaveAssociated`), ECR lifecycle policy
   (`mustHaveAssociated`). Total rules added across all batches: 14.
   Remaining items not feasible with existing conditions: IAM user no
   inline policies (needs "deny if associated" — inverse of
   `mustHaveAssociated`), WAFv2 Web ACL on ALB (needs ARN-based
   association matching — engine only does address-based), ECS container
    insights (complex `setting` block with name/value pair — needs new
    condition type). These are future engine enhancements.

7. ✅ **DONE — `data.aws_iam_policy_document` policy resolution** — the
   idiomatic Terraform pattern for composing an IAM policy (author
   `statement {}` blocks on a `data "aws_iam_policy_document" "x" {}`
   and wire it via `policy = data.aws_iam_policy_document.x.json`) now
   resolves end-to-end. The normalize layer parses the data source's
   statement blocks (data-source form: `effect`/`actions`/`not_actions`/
   `principals { type, identifiers }`/`condition { test, variable,
   values }`) into the same `PolicyInfo` a literal-JSON/jsonencode policy
   produces. A cross-file index (`buildDataPolicies`, scoped per
   directory — data sources are module-local) lets a consuming
   resource's data-source ref resolve at normalize time. Engine
   unchanged — `denyIamWildcard`/`denyPublicPrincipal`/
   `requireSslOnlyPolicy` now fire on data-source-composed policies
   instead of degrading to could-not-evaluate. 9 new
   `normalize.datapolicy.test.ts` + 3 `evaluate.datapolicy.test.ts`
   cases pin both halves.

8. ✅ **DONE (v1.9.1) — `count` per-index expansion + `each.value.<field>`
   resolution** — two module-following resolver improvements that convert
   could-not-evaluate findings to definite verdicts:
   - **`count = N` (literal N > 0) expansion**: the resource loop now
     expands into N instances (was: followed once). Each instance gets
     `count.index` threaded into its scope and `instanceKey = "<i>"`. A
     `count = var.n` that resolves to a literal expands too; an
     unresolvable count is still followed once honestly (count.index refs
     degrade to CNE — never a false verdict). `count = 0` skip and
     `count = 1` single-instance behavior unchanged.
   - **`each.value.<field>` field access**: a `for_each` over a MAP of
     objects now resolves dotted field access on the element
     (`each.value.port`, `each.value.cidr`). A new `EACH_VALUE_FIELD`
     regex + resolver branch extracts the named field from the `each.value`
     scope entry; a for_each over SCALARS has a non-object element → field
     access degrades to unresolved (honest). The `tryEvalConcat` helper was
     generalized to delegate inner resolution to `resolveValue` (handles
     sole refs, `each.value.<field>`, and conservative ternaries), so
     compound interpolations like `name-${each.value.env}` resolve too.
   `SOLE_REF` now also matches `count.index` (so `resolveRaw` handles it
   for association linking too). 10 new `normalize.count.test.ts` cases
   pin both behaviors.

9. ✅ **DONE (v1.9.2) — Dogfood round 2 fixes** — running v1.9.1 against 4
   real module repos (terraform-aws-modules/vpc,
   terraform-google-modules/kubernetes-engine, Azure/terraform-azurerm-aks,
   terraform-aws-modules/iam) surfaced two issues:
   - **`requireEncryptedBackend` false-positive storm**: fired 40–63x per
     module repo (every `versions.tf` with no backend). Module repos
     intentionally declare no backend — the backend is the env/layer
     consumer's concern. Fixed: absence is now a PASS; the rule fires only
     on a declared-but-unencrypted backend. The "must declare a backend"
     concern is `denyLocalBackend`'s job.
   - **`aws_security_group_rule` ungoverned**: the legacy standalone SG rule
     (handles both ingress/egress via `type`) was not in the vocabulary.
     Added + mapped to the cloud-neutral `ingress` field (filtering on
     `type = "ingress"`); `denyIngress` governs it unchanged.
   **Confirmed wins** (v1.7–v1.9 features working in production): the v1.7
   GCP IAM member fix eliminated all `serviceAccount:${...}` CNE on the GKE
   module (was 12 of 14 in v1.5.0); the v1.7 `data.aws_iam_policy_document`
   resolution kept the IAM module at 2 total CNE; NACL governance produced
   no false violations on the VPC module.

10. ✅ **DONE (v1.9.3) — `denyInsensitiveVariable` config-flag precision**
    (dogfood round 2, Finding #3) — the rule over-fired on config-flag
    variables whose names contain a secret-like word (the AWS IAM module
    produced 129 false positives on names like `max_password_age`,
    `create_access_key`). Three-pronged fix: (1) **type-based skip** — a
    `bool`/`number`-typed variable is definitionally not a secret (the
    `type` constraint is now threaded through `NormalizedBinding`); (2)
    **verb-prefix skip** — `allow_*`/`create_*`/`attach_*`/`enable_*`/
    `disable_*`; (3) **extended config-flag suffix list** — added `_status`,
    `_policy`, `_arns`, `_permission`, `_age`, `_length`, `_required`,
    `_prevention`. The IAM module dropped from 159 → 30 violations (0
    secret-variable false positives remain; all 30 are legitimate inline-
    policy findings).

---

## Dogfood-driven precision + vocabulary + preset audit (v1.9.4 → v1.9.16)

Items 9–10 (round 2) introduced config-flag precision on
`denyInsensitiveVariable`. Rounds 3–11 extended that precision, closed the
vocabulary gaps that surfaced as `ungoverned`, and completed a full preset
audit. **Convergence: 0 false positives from round 6 onward** across 25+ real
module repos (terraform-aws-modules / terraform-google-modules / cloudposse).
*(Not reproducible: the committed harness of 2.5.0 found 63 false positives
in 535 violations before that release's fixes, and 2 after them — DECISIONS
2026-12-08, "the dogfood review".)*

### Precision hardening — secret-detection rules (v1.9.4–v1.9.9, rounds 3–8)

`denyInsensitiveVariable` / `denyPlaintextLocalSecret` over-fired on
identifier-shaped and config-flag names. Layered, conservative skips added
(each eliminated single-suffix false positives on a fresh repo without
weakening real catches):

- **Type-based skip** — a `bool`/`number` and any collection-typed variable is
  definitionally not a secret (`NormalizedBinding.type` threaded through
  normalize → evaluate).
- **Verb-prefix skip** — `allow_*`/`create_*`/`attach_*`/`enable_*`/`disable_*`.
- **Config-flag suffix list** — grew to 27 suffixes (`_enabled`, `_disabled`,
  `_interval`, …, `_strategy`, `_path`).
- **Identifier suffix (locals only)** — `_name`/`_arn`/`_sa`/`_path`/…: a
  local like `secretstore_name` is a resource identifier, not a hardcoded
  secret. Config-flag suffixes deliberately do NOT apply to locals.

### `UTILITY_TYPES` + `DataResource` expansion (v1.9.4–v1.9.9)

Silent-skip / recognized-read-only additions that collapsed `ungoverned`
noise on real module repos: `cloudinit_config`, `local_file`, `aws_arn`,
`external`, `docker_*`, `terraform_remote_state`, 40+ Kubernetes-provider
types (Helm / kubectl / native K8s — not cloud IaC), `archive_file`; data
sources `aws_iam_policy`, `aws_cloudwatch_log_group`, `aws_canonical_user_id`,
`aws_secretsmanager_secret(_version)`, `aws_subnets`, `aws_route53_zone`,
`aws_ecrpublic_authorization_token`, etc.

### Ungoverned-vocabulary closure rounds (v1.9.10–v1.9.12, rounds 9–10)

Recognized-but-not-yet-rule-bearing enum-adds driven directly by dogfood
`ungoverned` output — each round drove a repo's ungoverned to 0:

- **v1.9.10** — `_path` suffix; `aws_iam_policy_attachment` (the generic form)
  + EventBridge legacy (`event_rule`/`event_target`/`event_connection`/
  `event_api_destination`).
- **v1.9.11** — EC2 modern (`aws_ec2_tag`, `aws_volume_attachment`,
  `aws_network_interface`, `aws_ec2_capacity_reservation`), EventBridge modern
  (`aws_pipes_pipe`, `aws_scheduler_schedule(_group)`,
  `aws_cloudwatch_log_delivery*`), GCP (`google_project`,
  `google_project_service`, `google_compute_router_interface`/`_peer`,
  `google_organization_policy`), 4 data sources.
- **v1.9.12** — `data.archive_file` → `UTILITY_TYPES`; Aurora
  (`aws_rds_cluster_activity_stream`/`_parameter_group`, `aws_rds_shard_group`,
  `aws_appautoscaling_*`, `aws_dsql_cluster(_peering)`), CloudWatch Logs
  (`log_account_policy`/`log_anomaly_detector`/`log_data_protection_policy`/
  `log_subscription_filter`), Route53 (`hosted_zone_dnssec`/`key_signing_key`/
  `resolver_firewall_rule`), 3 data sources.

### Preset audit — DB-cluster / credential / data-store coverage (v1.9.13–v1.9.16)

A systematic cross-reference of all eight presets against the vocabulary
closed the cluster-family blind spots (the "Aurora pattern": a sibling
cluster resource carries the attribute but the rule missed it):

- **v1.9.13** — Aurora governance gap: `coreSecurity` gained
  `no-hardcoded-cluster-password` (`aws_rds_cluster`/`aws_redshift_cluster` →
  `master_password`); scaffold + ai-generated example specs made Aurora-aware
  for storage encryption.
- **v1.9.14** — DocDB cluster added to encryption + cluster-password rules;
  Aurora backup retention (`coreSecurity` ≥7, `pciDss` ≥30) now targets
  `aws_rds_cluster`; ElastiCache `auth_token` plaintext (`coreSecurity`).
- **v1.9.15** — OpenSearch (`encrypt_at_rest` / `node_to_node_encryption` /
  `enforce_https`), Amazon MQ `admin_password`, Secrets Manager
  `secret_string` (warn), ElastiCache transit (warn), Azure SQL
  `administrator_login_password`, Aurora/DocDB cluster-instance
  `publicly_accessible` (cis-aws / pci / data-protection). OpenSearch
  nested-block flattening verified end-to-end.
- **v1.9.16** — MSK `client_broker` (deny `PLAINTEXT`). The flagged risk
  (2-level nested `encryption_info.encryption_in_transit.client_broker`)
  needed **no normalize change** — the flattener already recurses at
  arbitrary depth; verified empirically.

**The preset audit is 100% complete.** Every DB-cluster type (Aurora / DocDB /
Redshift), every credential surface (RDS/Aurora/DocDB/Redshift/MQ/Secrets
Manager/ElastiCache), OpenSearch, and MSK are governed.

---

## Current state (v1.9.37) & still-open

Engine feature-complete for static HCL governance: 801 unit + 40 integration
tests (90 unit files), 0 false positives since dogfood round 6 across 35+ real
module repos (not reproducible — see the status line at the top), ~1,100
resource/data types recognized across AWS/Azure/GCP (corrected 2026-12-04 from
"~3,200"), three output formats (terminal, JSON, SARIF 2.1.0), **144 rules
across 8 presets including the v2 graph layer** (multi-hop dependency-graph
rules — the first topology-aware static Terraform controls). **Repo + CI on
GitHub** (public; since v2.0.0 `github.com/erkos-hq/pluvian`) — npm provenance
attestations on every release, with a `gate` job the `publish` job depends on
so a correctness regression can't ship. `coreSecurity` + the per-cloud CIS
packs are the shipped baselines; `dotzen init --profile
{startup,enterprise,regulated}` scaffolds a ready-to-go org spec (the same
profiles that seed `examples/`).

**v1.9.28 → v1.9.37 (launch hardening):** graph-layer edge precision (NAT
structural-ref override, CNE for opaque graph edges, list-edge traversal so
`buildGraph` scans `res.lists`, Azure VM→NIC→PublicIP reachability, violation
path detail for `denyIfSharedWith`/`denyIfReachableAttr`); `denyValueExcludedByResourceAttr`
(bare GKE `google_service_account.*.{member,email,name}` refs → definite PASS,
dogfood round 11 — module dropped 15 CNE → 3); vocabulary rounds 11–13 +
example-spec generation via `npm run gen-examples`; launch README rewrite
(ASCII diagrams, absolute links, Quick Start reordered, `prepack` copies root
README into the tarball); `dotzen init --profile/--presets`; CI release gate
(`publish needs: [gate]`); Stryker mutation testing evaluated (engine 74.82% /
profiles 52.85% — no real verdict-logic gaps found, kept periodic not gated);
ADR documenting the archived `@cdktf/hcl2json` supply-chain risk + the
own-the-WASM future mitigation.

**Genuinely open — capability, not coverage:**

- **Compound caller inputs** — ✅ **DONE (post-v1.9.18).** Terraform built-in
  function modeling for the four list-yielding functions AI-generated
  Terraform reaches for most: `toset()` / `tolist()` (identity-on-list — the
  `for_each = toset([...])` pattern), `concat()` (N lists → one), and
  `flatten()` (single-level flatten of a list-of-lists). A new
  `tryEvalFunctionCall` evaluator sits in the `resolveValue` chain and returns
  a list-literal `NormalizedValue` for any resolvable list argument;
  `resolveListExpr` is the single entry point wired into `expandForEach` /
  `forEachIsEmpty` (and `ruleBlocks` since 2.5.1; so `for_each = toset(["dev","prd"])`
  now expands to two real instances — was: one honest follow) and into
  `collect` (list-attr routing: a function-call result lands in
  `NormalizedResource.lists`, never `attributes`, so scalar-attr evaluators
  never see an array) and the ingress cidr extractors (a `concat()` result
  spreads into one `NormalizedValue` per cidr). `merge()` was generalized too:
  the tag-only `tagKeys` path now delegates to a reusable, value-producing
  `resolveMergeMap` (returns the merged map + a `complete` flag; object
  literals with ref VALUES keep key-presence — the partial-key semantic tags
  rely on — while marking values undefined). Since 2.13.0 `keysIn` reads the
  keys, for these tags and the default tags. Any non-list / unresolvable /
  unknown-function argument degrades honestly to unresolved
  (could-not-evaluate) — never a guess, never a false verdict. The
  `NormalizedValue.literal.value` type widened to `Scalar | readonly Scalar[]`
  (Phase 0 plumbing) with defensive `!Array.isArray` guards on the two
  `String(v.value)` engine paths. 44 new unit tests in
  `normalize.functions.test.ts` + the obsolete `parse.test.ts` "toset followed
  once" assertion rewritten to assert the new (correct) expansion. Remaining
  niche: deeper `flatten()` recursion (done in 2.5.1) and other built-ins
  (`keys`/`values`/`length`/`contains`) — low ROI, add on demand.
- **`data.aws_iam_policy_document` through `followModules`** — ✅ **DONE
  (v1.9.17 / v1.9.18).** A child module consuming its OWN data doc
  (`policy = data.aws_iam_policy_document.x.json`) already resolved (data
  sources are module-local — `childDataPolicies` in `followModules`). v1.9.17
  added the **module-output** path: a PARENT resource consuming a child's
  exposed policy (`policy = module.m.policy_json`) resolves via a
  `<label>.<output>` index built while following. v1.9.18 closed the
  **nested passthrough** case — `module.outer` re-exporting `module.inner`'s
  policy output (`output x = module.inner.y`): `followModules` now recurses
  into nested modules BEFORE the child normalizes, so a child resource's
  `policy = module.inner.x` AND a child's passthrough output both resolve
  transitively through the grandchild `moduleOutputPolicies` index (arbitrary
  depth). `policyOf` resolves `data.aws_iam_policy_document.x.json`,
  `module.<label>.<output>`, and transitive passthroughs.
- **BigQuery multi-access-block inline flattener** — ✅ **DONE (v1.9.20).**
  Inline `access {}` blocks are all collected now (was: first block only via
  `v[0]`). `collect` aggregates repeated nested blocks: a key unique to one
  block stays a scalar attribute (backward-compatible), a key that recurs
  across blocks is aggregated into `lists`. `denyValue` is list-aware — fires
  if ANY block's value matches the denylist, degrades to could-not-evaluate
  if any item is unresolved. A public grant in a later `access {}` block is
  no longer missed.
- **Compound module-call arguments in the caller's scope** — OPEN (found in
  2.5.0 step 7b). Since 2.5.0 a call's `each.*` and its sole `var`/`local`
  references (at any depth in lists and maps) resolve where they are written
  (`hcl/call-args.ts`). An argument that combines caller variables in an
  expression that does not settle to a plain value or list
  (`merge(var.tags, { … })`, a map-valued ternary) is still stored as text and
  read in the CHILD's scope, so its `var.`/`local.` names the child's
  variables — wrong only when the child has a same-named variable with a
  value. A traversal of a caller ref (`var.cfg.p`, `local.x[0]`) is kept as
  text too (harmless today only because the resolver cannot traverse). Not fixed in 2.5.0 because resolving it to a map would bypass the
  partial-key `merge` semantics tags rely on. Fix: evaluate in the caller's
  scope into a value that keeps "unknown" per key, or carry the caller scope
  with the text. Since 2.5.1 it also decides ports in an inline `ingress` or
  `egress` block: with `cidrs = concat(var.extra, […])`, where `var.extra` has
  no value for the caller, the module's own `var.extra` counts. If that one is
  open, this is a false violation; if it is closed, a silent false pass. A
  condition is left in that text only if it is one comparison or a switch
  (`on = var.env == "prod"`), as before 2.5.1: since pluvian reads `&&`, `||`,
  `!` and parentheses, `undecided` (`call-args.ts`) puts the unknown in the
  place of any other, also in a `merge` or a text. And where such a conditional
  would decide something new, the module it is given to does not read it: in the
  entries of a network ACL, in the rules of Azure and GCP, for the protocol of a
  rule, in a list that a function gives to a `dynamic` block, below a joined
  condition, and by way of a local of the module (`strict`, `normalize.ts`). Since
  2.11.0 a condition can also choose what a `dynamic` block goes over, and there it holds
  for each value of an element that is an expression of the caller, also where a module
  between the two has worked it out or a local has it (`chosenElements`), and for the
  condition itself (`var.mode == "p" ? [1] : []`), but for a port that is open by it, or
  a statement of a policy (`givesSome`). Where the block
  itself has one beside the element, `[ingress.value, var.on ? … : …]` or in another
  argument of a port, the element is not read (`chosenContent`, `isMadeUp`).
  Where it reads a list that way, this holds for each conditional in it, as it
  cannot be seen whose it is. Precision: `on = var.a && var.b`, with both known,
  is could-not-evaluate in the module; `settleCondition` in the caller's scope
  would settle it.
  - **New in 2.5.1, a silent false pass, LOW:** through two modules, the one in
    the middle decides a conditional it was given with its own variable
    (`soleRef`), and passes on a plain `"deny"`. An entry of a network ACL in the
    inner module then closes a port that can be open. This was a violation,
    since pluvian did not read the numbers of the entries. The same holds for the
    rules of Azure and GCP, whose ports and sources were not read. A joined
    condition of the inner module can pass in the same way, which was
    could-not-evaluate, and so can a list in `toset(…)` for a `dynamic` block of
    a security group. The other way round, it can be a false violation. It takes
    a conditional that pluvian does not settle in the root (for a variable
    without a default, a data source, the workspace, or a branch such as
    `tonumber(…)`), and a variable or a local of the same name in the middle
    module that it can read. None of 702 calls of local modules in public repos
    has this shape. A text without a conditional (`no = "${var.base}0"`), in a
    list or through two modules, is also read with the module's own `base`, and
    can close a port. Fix: mark the argument, as `argumentFromOutside` does, and
    read it strictly. Making it unknown for every rule was tried: it loses
    violations of the corpus, which are right only by luck. Since 2.9.0 the
    argument is marked (`argumentGiven` and `readsGiven`, `outside.ts`) with
    what it is without such a text, and a module has a second scope made of
    the marks (`withoutGiven`, `without-given.ts`). What says which
    environment or region a resource is in is worked out in that scope too,
    so it does not go by a name that the module in the middle made. The rules
    read it only for what a condition or a function chooses for a `dynamic`
    block, since 2.11.0 (`chosenElements`, `normalize.ts`): elsewhere the value
    that a call binds is as it was.
- **Literal-name association by cloud identifier** — OPEN. The literal link
  (`bucket = "data"` → `aws_s3_bucket.data`) compares the literal with the
  parent's Terraform LABEL. Comparing it with the parent's identifier
  attribute (`bucket`, `name`) would make a cross-instance match decidable
  instead of could-not-evaluate (2.5.0, E2).
- **Template directives and escapes** — OPEN, **silent false pass** (found by
  the 2.5.0 step-7b gates, pre-existing). A `%{if …}…%{else}…%{endif}`
  directive is taken as literal text everywhere: `cidr_blocks =
  ["%{if var.open}0.0.0.0/0%{else}10.0.0.0/8%{endif}"]` on port 22 passes
  `denyIngress(SSH)`, and `protocol = "%{if var.tls}HTTPS%{else}HTTP%{endif}"`
  passes `denyValue(Protocol, Http)` — the equivalent ternary is correctly
  could-not-evaluate. Related: the resolver does not honour the `$${…}`
  escape (`"$${each.key}"` is read as `$` + the key; Terraform yields the
  literal text). Fix: a string with a live `%{` is unresolved unless the
  directive is evaluated; `isInterpolated` / `tryEvalConcat` skip `$${`.
  (In module arguments `call-args.ts` makes a directive or escape that names
  `each.*`/`count.index` unknown; a directive on caller variables,
  `%{if var.tls}…`, is passed on as text, so this false pass also travels
  through module arguments. In a list given to a function, `toset(["%{if
  …}"])`, and in a joined condition or a `for_each`, it is could-not-evaluate
  since 2.5.1. The parser writes a conditional
  inside a longer text as such a directive, so `"x-${var.on ? "a" : "b"}"` is
  one too, and a module that compares the argument decides wrongly.)
  A fix was built in step 7c and archived unmerged (tag
  `archive/step-7c-round-27`, `docs/RETHINK-BRIEF.md`). **Moved to 2.6.0**
  (the user's decision, 2026-12-07). A stopgap (a live directive is
  could-not-evaluate) was a 2.5.0 candidate; it failed the step 8c gate
  round and was planned for 2.5.1, which shipped without it (see "The `%{`
  stopgap and the narrow 7d").
- **A ref to one `for_each` instance associates every instance** — OPEN,
  **silent false pass** (pre-existing). The association index drops
  the instance index: with `aws_s3_bucket.data`
  over `toset(["a","b"])`, an SSE configuration with
  `bucket = aws_s3_bucket.data["a"].id` makes BOTH instances pass. Fix: keep
  a literal index as part of the association key; an index that does not
  resolve associates no specific instance (could-not-evaluate).
  A fix was built in step 7c and archived unmerged (tag
  `archive/step-7c-round-27`, `docs/RETHINK-BRIEF.md`). **Moved to 2.6.0**
  (the user's decision, 2026-12-07).
- **Resource refs passed into a module are re-scoped to the child** — OPEN,
  precision. Since 2.10.0 it is could-not-evaluate, for the resource of the caller
  and for one with that name in the module (`placesOf`, `src/engine/graph.ts`). It
  was a false violation, or a false pass. Root
  `aws_s3_bucket.this` + `module "enc" { bucket = aws_s3_bucket.this.id }`
  + a child SSE with `bucket = var.bucket`: the root bucket gets a **false
  violation** from `mustHaveAssociated(SSE, bucket)`, because the child's
  ref is looked up in the child's instance; if the child also declares an
  `aws_s3_bucket.this` without SSE, that one **falsely passes**. Fix: carry
  the instance a ref was written in with the ref (a scope-qualified ref)
  when a module argument passes it on. (Since 2.5.0 a ref that reaches the
  argument through a scalar caller `local` is unknown, so could-not-evaluate;
  one held in a list — written in the argument or in a `local` — still hits
  this.)
  A fix was built in step 7c and archived unmerged (tag
  `archive/step-7c-round-27`, `docs/RETHINK-BRIEF.md`). **Moved to 2.6.0**
  (the user's decision, 2026-12-07).
- **Availability: unbounded resolver output and spread pushes** — OPEN
  (pre-existing, found by the 2.5.0 step-7b security gate; a crash, never a
  pass). (a) `tryEvalFunctionCall` / `resolveArrayLiteral` build a whole
  `flatten`/`concat` result before anything checks its size: a root resource
  with `for_each` over 400 keys and `cidr_blocks = flatten([local.big × 200])`
  (5,000-element `local.big`) runs V8 out of heap — inside VS Code that kills
  the extension host. Since 2.5.0 what a module caller writes is worked out
  once per caller scope (`call-args.ts`), but an argument that names
  `each.*` depends on the element, so it is still worked out per instance,
  with the same unbounded output: 400 keys × `concat(flatten([local.big ×
  200]), [each.key])` takes ~15 s (slow, not out of memory — each result is
  dropped). Resource attributes are not bounded at all.
  (b) `parse.ts` collects bindings with `push(...list)`, which throws
  `RangeError: Maximum call stack size exceeded` at about 250k bindings
  (500 module instances × 500 locals). (c) Whole-scope copies per instance:
  a resource `for_each` instance, a data source with `for_each` (even at
  root, where there is no `each.*` to drop) and a module call whose argument
  names `each.*` each copy the scope — 10,000 instances × 10,000 locals
  takes seconds. (d) A module caller's sole ref is remembered per hops
  left, so on a very dense ref graph (1,000 locals, each listing hundreds
  of the others) each is worked out up to 17 times: ~1 s. Fix: a size
  budget inside the resolver's list functions (stop past a bound →
  unresolved), `for … of` pushes (or `concat`), no copy when there is
  nothing to drop (or one copy per caller scope with `each.*` re-bound),
  and a memo key that drops the hops when a result was not cut short.
  (e) New in 2.5.0, a slowdown, not a crash: a text a module instance
  resolves for itself (distinct per instance) is scanned for references
  once per instance (`outside.ts`), so a 99 KB reference-dense argument text
  per instance takes 2.3–2.9× `main`'s time — linear in instances, as on
  `main`. No fix planned.
- ✅ **A long report is cut off in a pipe** — DONE (2.7.1; `src/cli/output.ts`;
  found by the `.tf.json` gates). `pluvian check --format json | jq` got the first
  65,536 bytes or little more, and so did SARIF and the terminal report. Written to
  a file the report was complete. `main.ts` called `process.exit` before the pipe
  had taken everything. Now it waits for that, and ends with exit code 2 if stdout
  cannot take all of it. This entry said that Linux, and so CI, should not be
  affected: it was, measured with Node 18 and 26. Windows was not tried.
- **Availability: the parser's runtime can die after a stack overflow** —
  OPEN (pre-existing, in `@cdktf/hcl2json`; found while timing the 2.5.0
  candidates, step 8b). A file the parser cannot read without overflowing
  the JS stack (`gate25/P2/p1_nested_parens_2000`: 2,000 nested parentheses)
  fails with `Maximum call stack size exceeded` thrown through the WASM
  frames — a `ParseFailed`, as it should be. But the overflow can stop the
  Go runtime mid-allocation, and the NEXT parse in the same process then
  aborts it (`fatal error: malloc deadlock`): that call's promise never
  settles, and a Node process with nothing else to do exits 0 without a
  word. Whether it happens depends on the JS stack depth at the call and on
  memory pressure: in fresh processes calling the parser directly (no
  pluvian code), it hit 8 of 161 call depths under parallel load, and none
  of the three re-run alone; on the 2.5.0 candidates it hits every time when that input is
  followed by the next large input, on `main` never — the same parser
  calls, a different stack. **The CLI is not exposed**: it stops at the
  first `ParseFailed` (`check.ts`, `followModules`), so it never parses
  again in that process. `readAll` (`tf-json.ts`), which parses the texts of a
  file again after an ordinary error, stops at such a one too; and since 2.5.1
  a check that ends without a result exits 2 (`beforeExit` in `main.ts`).
  **The VS Code extension is**: it runs checks
  in-process for the editor's lifetime, so after such a file a later check
  may never finish, and diagnostics silently stop updating. The large-input
  timing harness is too (it skips that input). Fix: after a parse that
  throws, stop using that parser instance — re-instantiate the WASM module,
  or parse in a worker that is replaced on failure — and give the
  extension's check a time limit that reports a failure instead of waiting
  forever.
- ✅ **The editor kept the rules it first read from `.pluvian/spec.ts`** —
  DONE (2.5.3; `moduleCache: false` in `spec/load.ts`). Found by a user's
  test of `.approvers(…)`: a third approver added to the spec did not show
  in the extension's diagnostic. The spec loader used jiti's default module
  cache, so in one process a second import of the spec returned the first.
  The extension re-runs the check when the spec is saved (spec 11: "spec
  edits must reflect immediately"), but kept the rules it read at startup
  until VS Code reloaded it. The CLI was not affected: a new process for
  each check. Each check now evaluates the spec again, and the TypeScript
  files it imports (and a `.js` file written as an ES module, unless the
  nearest `package.json` says `"type": "module"`); any other import (JSON,
  `.cjs`, `.mjs`, a CommonJS `.js`, a `.js` under `"type": "module"`) goes
  to Node's own loader, which keeps the first version (next item but one).
  jiti evaluates the engine's `index` and presets again too, while the
  classes and enums they re-export come from Node's cache; nothing relies on
  their identity, as each rule is checked by its own `validate()` and enum
  values are strings or numbers. Cost on `demo/`, in one process: a median
  of 9.7 ms per check against 1.4 ms, and the retained heap stays flat over
  1,000 checks. From the source tree, where `@erkos/pluvian` names
  `src/index.ts`, each check compiles the engine's source again: `npm run
  test:corpus` went from 20 s to 79 s, and the dogfood's timings rise too.
  The CLI calls `check()` once per run.
- **The extension finds projects only when it starts** — OPEN, LOW
  (extension; found with the item above). `discoverProjects` runs once, in
  `activate` (`extension.ts`). A `pluvian.json` created later re-runs the
  projects the extension already has, but the new project is checked only
  after VS Code reloads the window; one deleted stays on the list until
  then. After `pluvian init` in a folder holding two projects, the editor
  went on checking the two inner ones with their own specs, and after the
  reload only the outer one, with its spec, since projects do not nest
  (`discover.ts`). Nothing tells the user that either happened, nor that a
  project inside another one is not checked with its own spec. A workspace
  with no `pluvian.json` when the extension starts stays dormant:
  `activate` returns before it sets up any watcher, so the `pluvian init`
  its own message suggests changes nothing until the window reloads. A
  folder added to the workspace is not searched either: nothing listens to
  `onDidChangeWorkspaceFolders`. Fix: discover again when a `pluvian.json`
  is created or deleted and when the workspace's folders change, watch for
  `pluvian.json` in a dormant workspace too, and say in the output channel
  when a project inside another one is not checked on its own.
- **The spec runs inside the extension's process** — OPEN, LOW (extension;
  found with the two items above). The extension loads `.pluvian/spec.ts` in
  the VS Code extension host, and since 2.5.3 on every check. (1) A JSON,
  `.cjs`, `.mjs` or CommonJS `.js` file the spec imports, or a `.js` file
  whose nearest `package.json` says `"type": "module"`, goes to Node's own
  loader, which keeps the first version it read until the window reloads.
  So if such a file exports rules, the editor can still report a mistake that
  the spec made on one of them after it is corrected, and can miss a
  second setting that an edit adds to one of them, until then. The CLI does
  neither.
  (2) Code at a spec's top level that leaves something behind does so on
  every check: a probe spec with one `setInterval` and one `process.on` went
  from 4 active resources and 2 listeners to 204 and 202 over 200 checks.
  Fix: load the spec in a child process or worker that ends with the check, at
  the cost of starting one. (A third part, the copy of the compiled spec on disk,
  is done in 2.6.1: DECISIONS 2026-12-16, spec loading.)
- ✅ **`eslint-plugin-security` in the lint gate** — DONE in 2.5.0 (step
  8g): the agent's description is fixed. The plugin was dropped on purpose
  with the ESLint 10 upgrade (it does not support ESLint 10, and ESLint 10
  carried the `brace-expansion` DoS fix; CHANGELOG, "dependency security"),
  and Semgrep in the security-scan agent and CI covers that ground (its
  non-literal regexp rule is excluded on purpose: the `semgrep` job in
  `ci.yml`). The code-quality agent now names typescript-eslint only.
- **The `%{` stopgap and the narrow 7d** — OPEN, planned for 2.5.1, which
  shipped without them (both failed the
  2.5.0 gate round, step 8c; DECISIONS 2026-12-07, "the 2.5.0 gate round").
  Built on the unmerged branch `feat/2.5.0-candidates`: `c8d400a` (stopgap)
  and `b3b9050` (7d), both on top of the flip (`12e2b95`). The round's
  findings are corpus cases (`gate8c/…`, with `want` and `note`); a new
  attempt must pass them, then take its own gate round.
  - **The stopgap** (a live directive is could-not-evaluate). (a) A false
    violation: a constant branch of a conditional the parser rewrote as a
    directive counts as written, even where it only decorates a reference —
    `password = "${random_password.p.result}${var.strong ? "!" : ""}"` is a
    violation (`gate8c/verify/v1_…`, `gate8c/c17/v01-…`). (b) Too coarse
    where `main` gives a violation: a `%{` in one statement of a `jsonencode`
    IAM policy made the whole policy could-not-evaluate, so another
    statement's `Action = "*"` no longer failed `denyIamWildcard`
    (`gate8c/c4/q01-…`, `gate8c/verify/v4_…`); and `locals { a =
    "S3cret%{if var.x}!%{endif}" }` with `password = "${local.a}-x"` became
    could-not-evaluate (`gate8c/verify/v5_…`). Fix: judge a directive where
    it is, per value, and keep the constant text around it as written.
  - **The narrow 7d** (a literal under a secret-like key in
    `jsonencode({…})` is a violation). False violations beside a password
    that is not written: the key pattern matches part of a name
    (`token_url = "https://auth.example.com/oauth/token"`), a number counts
    (`password_length = 16`), and the text of a heredoc value is read as keys
    (`config = <<EOT` / `token = "abc"` / `EOT`) (`gate8c/c2/k01-…`, `k03-…`,
    `k11-…`, `gate8c/verify/v2_…`, `v3_…`). Fix: match whole key names, skip
    numbers and booleans, read the keys of the parsed object instead of
    lines of text.
- ✅ **`.tf.json` files were never read** — DONE (2.5.1; `hcl/tf-json.ts`). A
  silent false pass, found by the 2.5.0 gate round (step 8c, corpus
  `gate8c/c13/j01`–`j03`). What is left:
  - **OpenTofu's own files are not read** — OPEN, **silent false pass**.
    OpenTofu also reads `.tofu` and `.tofu.json`, and takes `main.tofu` instead
    of `main.tf` where both are there. A root with nothing else is an error
    since 2.5.1; beside a `.tf` file, and in a module that is called, they go
    unseen. (Whether a condition in the `.tf` files gives a `dynamic` block is not
    known there; a port that it opens is reported.) Fix: decide whether pluvian
    covers OpenTofu; if so, read them by the same rule.
  - **A module that only a test file (`*.tftest.hcl`) calls is not read**, nor a
    provider used only there — OPEN.
  - **A variable that no file of the module declares** counts as a root variable
    with no value, so `password = var.pw` passes `denyLiteral` — OPEN. Terraform
    refuses such a module. Fix: could-not-evaluate.
  - **No Quick Fix in a `.tf.json` file** — OPEN (extension). It would have to
    write the block's `"//"`, and join one that is there.
  - ✅ **`cidr_blocks: null` was could-not-evaluate** — DONE (2.5.1), in both
    syntaxes, with the item on `ipv6_cidr_blocks` below.
- **More `denyLiteral` silent passes the 2.5.0 gate round found** — OPEN
  (pre-existing: `main` passes them too, so the flip did not add them; step
  8c, corpus `gate8c/…`). A `null` argument to a `nullable = false` variable
  with a written default (`gate8c/c10/n01–n03`; see "Smaller pre-existing
  gaps the round-19 security gate recorded"); an `optional(string,
  "S3cret")` default (`n05–n07`; see "`denyLiteral` passes a part of a value
  written in the file"); `each . value` written with spaces, which
  `mentionsEach` (`call-args.ts`) does not see, so a nested module's
  argument is judged in the caller's scope, where `each.value` is the
  caller's own element (`n08`, `n09`); an object key
  (`keys({ "S3cret" = null })[0]`, `one(keys(local.m))`, `h01`, `h12`); and a
  hash of a constant, `sha256("")` (`g05`; see "`denyLiteral` passes a
  function of constants"). A design question, not a defect yet: an
  attribute of a resource or data source that returns what was written into
  it — `terraform_data.p.output` with `input = "S3cret"`,
  `data.template_file.p.rendered`, `aws_ssm_parameter.p.value` — passes as
  a reference (`h02–h04`).
- **The flip's classifier walks every unresolved attribute** — OPEN, INFO
  (2.5.0, step 8c). `isUnwritten` runs on every unresolved attribute value,
  not only on those a `denyLiteral` rule reads. Within the gate's time limit
  (1.5× `main`) but close: a `jsonencode` of 700 × 300 nulls in a bucket
  policy is 1.42× `main`; deeply nested `jsonencode` values are 1.7–2.3×,
  but at most 50 ms more (the depth guard and the parser's own nesting limit
  cap them); the large inputs are 1.00× in total, the slowest
  `q02-foreach-litmap-3000-20args` at 1.46× and `r3-module-settle` at 1.37×
  (best of ten). Fix if it grows: classify lazily, for the attributes a
  `denyLiteral` rule reads.
- **Code-quality notes from the 2.5.0 gates** — OPEN, LOW. `operands`
  (`unwritten.ts`) is about 70 lines long;
  `RESERVED_UNKNOWN_VARIABLE` is defined in `unwritten.ts` and re-exported
  from `normalize.ts` (import it from one place); `parse.unwritten.test.ts`
  uses `dirs.pop()!`; `unwritten.test.ts` casts parser input with `as never`
  where it already has the type (the repo does this often in tests);
  `isDeclared` sits inside the block of scope-key constants in
  `unwritten.ts`.
- **The false positives the 2.5.0 dogfood review found** — **FIXED in 2.5.0**
  (step 8e) except where marked; DECISIONS 2026-12-08, "the dogfood review".
  Of 535 violations on the dogfood repos, 63 were false (31 places in the
  code), from six causes. Each fix has a violating and a passing case in
  `src/presets/false-positives.test.ts` (`.tf` text, so the vocabulary
  paths are read as the parser gives them). On the dogfood: 535 → 457
  violations (59 false positives, the 15 `ephemeral` variables and the 4
  findings of the old S3 rule on buckets never created), could-not-evaluate
  unchanged.
  1. ✅ `cisAws` "S3 buckets must block public ACLs" checked
     `block_public_acls` on `aws_s3_bucket`; the attribute belongs to
     `aws_s3_bucket_public_access_block`, so every bucket failed, even one
     whose access block blocks everything (23). Now two rules: "S3 public
     access blocks must block public ACLs" (`s3-block-public-acls`, on the
     access block, in the old rule's place; `pciDss`'s message is "S3
     buckets must block public ACLs", so the two presets together do not
     report one block twice) and "S3 buckets must have a public access
     block" (`s3-public-access-block`, `mustHaveAssociated`), so a bucket
     with no access block, which the old rule caught by accident, still
     fails. The new rule is the last of `cisAws`: a rule with no `.id()` is
     numbered by its place (`rule-<N>`, the number a `# pluvian:ignore
     rule-<N>` waiver names), so no rule of the preset is renumbered; an
     id-less rule of a preset listed after `cisAws` in a spec is (one more
     rule before it — CHANGELOG). Known: an account-wide
     `aws_s3_account_public_access_block` is not read as one.
  2. ✅ `requireEncryptedBackend` read only the S3 backend's `encrypt`; a
     `gcs` backend failed (19). `gcs`, `azurerm` and `remote` now pass
     (`ENCRYPTED_AT_REST_BACKENDS`: the service encrypts every state object).
  3. ✅ `denyInsensitiveVariable`'s name pattern matched names ending in
     `_version` (a write-only argument's counter) or `_special` (a set of
     characters) (13): both are now config suffixes. Two more name secret
     IDs; no name rule can tell them apart, so the finding now says which
     word matched and how to waive this rule only (`# pluvian:ignore <rule
     id>: <reason>`; a bare `# pluvian:ignore` silences every rule on the
     variable) — binding violations had dropped the evaluator's detail
     until now. The detail is shown by `--format json` and the VS Code
     extension; the terminal and SARIF reports show no rule's detail (see
     below).
  4. An attribute left out whose provider default is the safe value failed
     (4). ✅ Container registry `admin_enabled` and GKE `enable_legacy_abac`
     default to `false` in every provider version: the rules use
     `denyWhenTrue`. ✅ (step 8e2) MSSQL `minimum_tls_version` defaults to
     `1.2` only from azurerm 3.0 (2.x sets none), so leaving it out cannot
     pass (2): left out (or `null`), it is could-not-evaluate, with that
     reason, through the new DSL modifier `.couldNotEvaluateWhenLeftOut()`.
  5. ✅ `GcpAttribute.ShieldedNodesEnabled` was `shielded_nodes.enabled`,
     not an attribute; it is now the provider's `enable_shielded_nodes` (1).
     The `cis-gcp-smoke` fixture had encoded the wrong block. Leaving it out
     is still a violation: its default changed across provider versions.
  6. ✅ `mustHaveAssociated` missed a link through a conditional
     (`local.repo = var.create ? aws_ecr_repository.this[0].id : var.repo`)
     and gave a definite violation (1); `denyIfAssociated` passed the same
     shape silently (`refAtBottom` took the first reference of the text,
     here `var.create`). Now, where a plain true/false value written in the
     files decides the conditional, `tryEvalTernary` returns the chosen
     branch's reference; where nothing decides it, each resource the
     expression names is could-not-evaluate. Not decided: a
     comparison (`tryEvalTernary` compares values as written, without
     Terraform's type conversions — a prototype that followed a comparison
     picked the wrong branch in about 70 corpus cases), and a root
     variable's default (`-var-file` can override it; the user's
     decision for counts, applied here too), whether the condition reads it
     or a module argument or `for_each` element passes it on
     (`outside.ts`: `callFromOutside` marks what the caller's text reads
     from a root variable, and the module reads the marks). Known: a
     conditional whose condition starts with a resource reference is still
     read as a link to that resource (pre-existing; see below). Corpus: 199
     inline-policy cases (`gate22q`, `gate23q`) move 404 verdicts pass →
     could-not-evaluate, and
     `gate25/E/as02_assoc_collision` moves violation → pass for the module's
     bucket, whose encryption is linked through a conditional a module
     default decides (recorded with `--allow-unsafe`).

  Also in 2.5.0: a variable marked `ephemeral = true` passes "must be
  `sensitive`" (15; never written to state or plan files), and the DynamoDB
  rule is now "DynamoDB tables must use a KMS key for encryption at rest"
  (a table is always encrypted with an AWS-owned key; `server_side_encryption
  { enabled = true }` uses a KMS key). Step 8e2 made the 2 MSSQL findings
  could-not-evaluate: 455 violations. ✅ The claims are rewritten with the
  measured numbers (step 8f): both READMEs, the launch post (not published
  yet), `demo/README.md`, `docs/user/README.md` and this file's status line;
  `dogfood/baseline.json` is recorded on the engine they were measured on.
- **Resources a root never creates are checked as if created** — OPEN,
  **2.6.0** (DECISIONS 2026-12-08, "the dogfood review"). `countIsZero`
  and `expandForEach` decide only a literal zero or empty collection, or
  one plain reference; `count = local.create_role &&
  var.attach_policy ? 1 : 0` is followed once. On the dogfood repos, 198
  of 535 violations are on resources the root never creates (examples that
  disable a module, a `create_*` flag that defaults to `false`, a
  `for_each` over an empty map; measured on `16aa4ba`, step 8d — on 2.5.0,
  194 of 455). The converse is a silent pass: a
  protective resource behind such a `count` counts as present, so 22
  buckets with no access logging and 4 load balancers with no WAF
  association pass. A prototype (string scanning, not kept) evaluated
  true/false logic — `&&`, `||`, `!`, parentheses, `== null`, `!= null`,
  with `false && <unknown>` false — in `count`, `for_each`, module
  arguments and `{ for … in … if … }`: never-created findings 198 → 2
  (the 2 need `length()` or a text comparison), those 26 silent passes
  became violations, nothing else moved, the corpus did not move, and the
  resource instances checked fell from 10,205 to 5,354 (5,563 when a root
  variable's default does not decide). Build it on Direction 2's
  evaluator (step 10), not on string scanning. Decided: a root variable's
  default does not decide (`-var-file` can override it; 14 left
  instead of 2), and a finding on a resource whose `count` pluvian cannot
  decide names the condition ("applies only when …"). A wrong decision
  skips a resource silently, so its gate round needs labelled cases for
  the null checks and the short-circuit. A module argument that resolves
  to a root variable's default reaches the module as a value; 2.5.0's
  association fix marks it (`outside.ts`), and the count evaluator reads
  the same marks.
- **A conditional that starts with a resource reference is read as a
  link** — DONE in 2.10.0 for the association rules (`src/engine/associations.ts`)
  and the typed attributes of the graph rules. For the attributes without a type
  (`depend`, `src/engine/graph.ts`) both sides are seen since 2.10.0, and the first
  name is still a link beside them: OPEN, LOW. Found by step 8e's review. What it
  was: `refAtBottom`
  (`normalize.ts`) and `RESOURCE_REF` (`graph.ts`) take the first
  `${type.name` in an expression as the whole value's reference. So
  `user = aws_iam_user.a.name != "" ? aws_iam_user.a.name :
  aws_iam_user.b.name` is a definite link to `a`, and `b` is not seen: an
  inline policy that may be `b`'s passes silently, and `mustHaveAssociated`
  fails `b`. (`"${aws_s3_bucket.b.id}-logs"` is read as a link to `b` the
  same way.) Fix: a reference is a definite link only when it is the whole
  expression (with its attribute path and index); otherwise each resource
  named may be the one (`resourcesNamed`). For what is still open: no link to the
  first name of an expression that has more in it, only to one in a text
  (`"${aws_s3_bucket.b.arn}/*"`).
  The same shortcut took a condition that starts with `each.`, `count.`,
  `terraform.`, `module.` or `path.` for a resource reference
  (`refAtBottom` leaves out only `var`, `local` and `data`). So with `user =
  each.value ? aws_iam_user.a.name : aws_iam_user.b.name` and `for_each =
  var.users` — valid Terraform — both users passed silently (found by step
  8e's last security round). Both are could-not-evaluate since 2.10.0.
- ✅ **The terminal report shows no violation's detail** — DONE in 2.5.0
  (step 8e2). A violation's `detail` (the secret word a variable name
  matched, the CIDR and port of an ingress rule, the missing association)
  was in `--format json` and the VS Code extension's diagnostics only; the
  terminal now prints it under the message. The outputs, settings and
  module-call checks had dropped their evaluator's detail: it now reaches
  the violation (`requireResource` has none). The ingress/egress detail
  now names the ports each open rule opens (every such rule, once), not
  every port the condition asks about.
- **The SARIF report shows no violation's detail** — OPEN, not decided. The
  SARIF result's text is the message only.
- **Override files are not merged** — OPEN, pre-existing (found by step
  8e2's security gate; the `terraform` settings rules know them since 2.5.1,
  and a `data "aws_iam_policy_document"` and an `output` are merged since 2.5.1:
  `overridden` and `buildModuleOutputPolicies`, `normalize.ts`; and variables and
  locals since 2.11.0: `overridesLast`, `parse.ts`). That can be a **silent false
  pass**. Terraform merges a block in `override.tf` or
  `*_override.tf` into the block with the same address; pluvian checks the
  override block as a resource of its own, and the original without the
  override's attributes. A weak value set only in the override is still
  flagged, on the override's entry, but the original reads as if the
  attribute were left out (under `.couldNotEvaluateWhenLeftOut`, its reason
  says so). `.unlessTrue()` goes by each of the two entries as well: a cluster that is
  Autopilot only by its override is still reported, and one that the override makes a
  Standard cluster is judged on the override's entry, by what that writes. A call of a
  module is read without what an override file says of it,
  and `pluvian.module-following` says that this is not merged (could-not-evaluate;
  since 2.11.0 also if the override has a `source`, which is read as a call of its
  own too). An override that changes a network rule is could-not-evaluate in all
  three clouds, for what it leaves out (Azure and GCP since 2.5.1). Still a
  **silent false pass**: an override that only gives a Google firewall other
  `source_ranges`, as it has no `allow` block. Since 2.5.2 an `aws_iam_role` too:
  an override that closes its trust policy or an `inline_policy` leaves a false
  violation on the original (an open one is still found, on one of the two).
  Fix: merge override blocks into their originals before normalizing.
- **SARIF and JSON give control characters to a viewer that reads the values** —
  OPEN, LOW, what is left of an item of step 8e2's security gate. Since
  2.6.0 the files themselves have them as JSON escapes
  (`showHiddenInJson`, `sanitize.ts`): C1, DEL, bidirectional controls, U+2028
  and tag characters in a resource address, a reason or a detail can be seen in
  the raw text. A parser gives the same values as before, so a dashboard that
  shows one may still act on it. To escape the value too, as the terminal report
  does, would change what a script compares.
- **A value held as a list always fails `mustEqual`, `mustBeOneOf`,
  `mustBeAtLeast` and `mustBeAtMost`** — OPEN, pre-existing (step 8e2's
  quality gate). These checks read only `attributes`; a key in repeated
  nested blocks is held in `lists`, so two `setting { value = "enabled" }`
  blocks fail `mustEqual(setting.value, "enabled")` whatever they hold.
  Presets checking a nested key this way: `setting.value` on
  `aws_ecs_cluster`, `site_config.minimum_tls_version`,
  `network_rules.default_action`, `settings.ip_configuration.ssl_mode`.
  Only repeated blocks trigger it; one block is the usual shape. Fix: pass
  when every element passes, fail when one fails, could-not-evaluate when
  one is unresolved.
- **`npm run context` builds a shell command from a tag name** — OPEN,
  pre-existing, dev-only (step 8e2's security gate; Semgrep
  `detect-child-process`). `scripts/session-context.ts` runs `git log` through
  a shell with the last tag in the command; a tag such as `v1$(id)` is a
  valid ref name and would run. Not shipped (`files` is `dist` and `bin`).
  Fix: `execFileSync('git', [...])`.

**Open — low priority:**

- ✅ **DONE (v1.9.30-pre) — Round-11 minor ungoverned enum-adds.** Verified
  the candidate names against the AWS provider Go `ResourcesMap` (cloned
  `hashicorp/terraform-provider-aws`, grepped the per-service
  `service_package_gen.go` `TypeName` registrations + `@SDKResource` /
  `@FrameworkResource` annotations — the method the v1.x Azure audit used;
  web fetch was unusable since the provider docs went registry-JS-only). All
  candidates were real, added to `AwsResource` (which `KNOWN_TYPES` derives
  from, so they auto-collapse ungoverned): `aws_elasticache_global_replication_group`,
  `aws_elasticache_serverless_cache`, `aws_opensearch_package_association`,
  `aws_opensearch_vpc_endpoint`, and the OpenSearch Serverless family
  (`aws_opensearchserverless_collection` / `_security_policy` /
  `_security_config` / `_access_policy` / `_lifecycle_policy` / `_vpc_endpoint`).
  Recognized, not yet rule-bearing.
- ✅ **DONE (v1.9.31-pre) — Round-12 minor ungoverned enum-adds** (dogfood
  round 11). Names taken straight from real module `.tf` (observed-in-the-wild
  = inherently verified, no provider clone needed): `aws_vpc_security_group_rules_exclusive`,
  `aws_vpc_security_group_vpc_association`, `azurerm_monitor_data_collection_rule(+_association)`,
  `google_service_networking_connection`. Plus `kubernetes_config_map_v1_data`
  (+ non-v1 sibling) → `UTILITY_TYPES` (k8s provider, not cloud IaC).
- ✅ **DONE (v1.9.32-pre) — Round-13 minor ungoverned enum-adds** (dogfood
  round 12). Observed-in-the-wild on terraform-aws-modules/eks + autoscaling,
  cloudposse/rds, terraform-google-modules/project-factory. AWS resources:
  `aws_eks_access_entry`, `aws_eks_access_policy_association`,
  `aws_autoscaling_traffic_source_attachment`, `aws_db_option_group`. AWS
  read-only data sources → `DataResource`: `aws_eks_addon_version`,
  `aws_eks_cluster_versions`, `aws_ec2_instance_type`, `aws_iam_session_context`.
  `tls_certificate` data source → `UTILITY_TYPES` (TLS provider, not cloud IaC).
  GCP resources: `google_compute_subnetwork_iam_member`,
  `google_project_default_service_accounts`, `google_resource_manager_lien`,
  `google_tags_tag_binding`, `google_project_service_identity`,
  `google_service_usage_consumer_quota_override`, `google_project_usage_export_bucket`.
  Drove eks/autoscaling/cp-rds ungoverned → 0; gpf 12 → 7 (the remainder are
  deeper-niche — essential_contacts, access_context_manager perimeters,
  cloud_armor_tier — diminishing returns).
- ACM / Route 53 — deprioritized (thin / no dangerous AI-gen surface).

### Gaps recorded by the step 7c gates (archived branch)

These entries were written on the branch `fix/false-pass-p1-p2-n4`, kept
unmerged as the tag `archive/step-7c-round-27` (`docs/RETHINK-BRIEF.md`).
How to read them on `main`:

- An entry that says pre-existing, or `main` too, describes `main`.
- "Fixed only on the archive tag" means the fix exists only there: on `main`
  the gap is still open.
- An entry only about the branch's own code (`ImportTable`, `Candidates`,
  `heldOperand`, `conditionalCandidates`) does not apply to `main`; it is
  kept for the redesign.
- Triage into the list above is part of the restart.

- ✅ **Azure NSG rule `access` / `direction` read only as literal text** — DONE
  (2.5.1; `azureRuleToIngress`, `normalize.ts`). A silent false pass:
  a rule whose `access` or `direction` was not literally `"Allow"` or
  `"Inbound"` was skipped, so `access = each.value.access` with SSH open to
  everyone passed `denyIngress`. Both are resolved now, as are the ports and
  the sources. A rule that may be something else is a `maybe`: could-not-evaluate
  where it would open a port.
- ✅ **GCP firewall `source_ranges` that needs resolving is no source at all**
  — DONE (2.5.1; `gcpFirewallToIngress`, `normalize.ts`). A silent false pass:
  `source_ranges = var.ranges`, `local.ranges`, `concat(…)` or
  `each.value.ranges` yielded no sources, so the shipped `cis-gcp` §4.6 rule
  passed a firewall open to `0.0.0.0/0`. They are read by `valuesIn`, like the
  sources of AWS. In the dogfood repos this found SSH open by default in
  `fabric-net-firewall`.
- **One association that does not say which counts for each resource** — OPEN,
  precision (measured in 2.10.0). A single `aws_s3_bucket_versioning` with `bucket =
  data.aws_s3_bucket.x.id` makes each bucket of the project that has none of its own
  could-not-evaluate. In 498 folders of public Terraform, that is 47 of 1,066
  violations of `.mustHaveAssociated()`, in 20 folders. About 41 of them were right.
  Fixes, each for a part: `each.key` with `for_each = aws_ecr_repository.this` can
  only be of that resource (23 of the 47, in one folder); the same text in the `via`
  and in the name of a resource of the same module (`"${var.name}-logs"`) is that
  resource.
- **An attribute that names another resource without a word that says so** — OPEN, low.
  For the association rules an attribute of a resource is that resource, except where
  its words say that it names something else (`ANOTHER` in `src/engine/associations.ts`:
  `target`, `source`, `parent`, a tag). `ingress[0].security_groups[0]` names another
  group, has none of these words, and counts as the first group, as before 2.10.0.
- ✅ **A resource ref inside a function call names nothing** — DONE in 2.10.0
  (`src/hcl/resources-named.ts`, doc 10 "What a value names"). A silent false pass
  (found by both 7c gates round 3). A
  `via` such as `user = lower(aws_iam_user.a.name)`, `try(…, null)` or
  `coalesce(…, "x")` is no link and no unknown (both users pass
  `denyIfAssociated`), and `security_groups = concat([aws_security_group.a.id],
  var.extra)` is no edge, so `denyIfSharedWith` passes (a common
  terraform-aws-modules shape). Fix: read the refs inside (as
  `referenceTokens` does for a conditional's operands) as open candidates —
  for associations of that `childType|via`, and as possible edges for typed
  graph attrs only (a `jsonencode` policy naming a bucket must not reach
  every bucket query; DECISIONS 2026-12-06). The 7c security gate round 4
  found the same class in a traversal after a parenthesised conditional
  (`user = (var.c ? aws_iam_user.a : aws_iam_user.b).name`,
  `subnet_id = (var.c ? aws_subnet.public : aws_subnet.private).id`) and
  proposed one fail-closed rule for all of them: a single-interpolation value
  that is neither resolved nor a recognised conditional, but names a
  resource, is open. Round 7 (quality) found one shape that is a **definite**
  link, not nothing: `user = (var.c ? ["${aws_iam_user.a.name}"] :
  ["${aws_iam_user.b.name}"])[0]` links `a` (a violation) and passes `b`
  (`refAtBottom` takes the first quoted-template ref) — the rule must
  override `refAtBottom` too.
- ✅ **A secret in a larger value of an output passed** — DONE in 2.10.0 (`shownIn`,
  `src/hcl/shown.ts`). A silent false pass of `.denyInsensitiveSecretOutput()`: only
  `${type.name.attr}` itself was a violation, and only `"p: ${x}"`, `[x]` and `{ p = x }` were
  could-not-evaluate. So `aws_db_instance.a[0].password`, `[*]`, a function, a conditional,
  `nonsensitive(x)` and the whole of the resource passed, and so did a local in a larger value.
  Now the value is read as an expression, with the locals that it names: the attribute of one
  instance or of each is a violation, also in a `nonsensitive()`, which has its own detail since
  Terraform lets that form through; a larger value with the attribute in it, or the whole of its
  resource, is could-not-evaluate; `issensitive()`, `length()` of a resource and a condition about
  it show nothing. Which resources have a `for_each` or a `count` says what a step picks
  (`INSTANCES`): `local.all.a` is the instance `a` of a resource with a `for_each`; in a text that
  the call of a module gives, where that is not known, `var.dbs.a.password` is
  could-not-evaluate. In the same
  change `coreSecurity` names four more attributes that hold a secret:
  `aws_db_instance.password`, `aws_rds_cluster.master_password`, `aws_iam_access_key.secret` and
  `data.aws_secretsmanager_secret_version.secret_string` (not
  `data.aws_ssm_parameter.value`, which most often holds the ID of an image).
- **`count` that does not resolve, plus a literal index, links every
  instance** — OPEN, a **silent false pass** (pre-existing, found by both 7c
  gates round 3). `aws_s3_bucket.data { count = var.n }` with an SSE on
  `aws_s3_bucket.data[0].id` passes `mustHaveAssociated` as a whole. Only
  the presence gate `c ? 1 : 0` is at most one instance. Fix: any other
  unresolved `count` stands for unknown many (like `for_each`), and a child
  with the same `count` expression and `[count.index]` links instance-wise
  (as `iteratesKeysOf` does for `for_each`) — without that second half the
  common chained-`count` idiom turns could-not-evaluate. A `count` past the
  bound (10 000) is known to be many: since 7c round 14 it is marked
  `instancesUnknown`, so a ref to one index of it is could-not-evaluate.
  Either way `count.index` is unbound, so `password = "S3cret-${count.index}"`
  passes `denyLiteral` — on `main` for an unresolved `count`, and since round
  13 for one past the bound, which `main` expanded (quality gate round 15,
  LOW). Fix: bind `count.index` to a value that is a literal for
  `denyLiteral` and has no text for the text checks — the value the
  number-text item below needs too (round 15's `CONSTANT` marker was lost
  through module arguments, locals and enclosing templates). Number text
  pluvian cannot read exactly is such a `count` too: `"+5"` (five
  instances) and `"-0"` (none) are followed once, so `count = "-0"` on an
  SSE configuration makes its bucket pass `mustHaveAssociated` though
  Terraform creates none (7c security gate round 17, LOW; `main` too).
- **A passed-in object's field names nothing** — OPEN, precision (found by the 7c
  security gate round 3). Since 2.10.0 it is a value that is not known, so the
  association rules and the graph rules are could-not-evaluate; they passed. `module "m" { cfg =
  { user = aws_iam_user.a.name } }` with `user = var.cfg.user` in the module:
  the traversal is not resolved, and the value is neither a link nor an
  unresolvable var chain (`UNRESOLVED_REF` matches only a sole `var.x`).
  Fix: resolve `var.x.<field>` like `each.value.<field>`, or count any
  unresolved `var.`/`local.` traversal as unknown. Same class (7c security
  gate round 4): an indexed `var`/`local` — `count = 2` with
  `user = local.users[count.index]`, or `local.users[var.i]` — passes every
  user: `UNRESOLVED_REF` matches only a sole ref, and the fallback links
  `local.users`. In an attribute the same traversal (`var.m.a`,
  `var.m["a"]`, `local.l.a`) is could-not-evaluate, which is honest but
  loses the value (precision; 7c gates round 11).
- **A literal secret in one operand of a conditional passes `denyLiteral`**
  — OPEN, a **silent false pass** (pre-existing — `6042be9` passes it too;
  found by the 7c test gate round 4). **One shape is new on this branch**
  (7c security gate round 16): a conditional inside a template, which
  hcl2json writes as a directive — `password = "Pw-${var.env == "prod" ?
  local.suffix : "dev"}"` becomes `Pw-%{if …}${local.suffix}%{else}dev%{endif}`
  — passes, where `main` took the text as a literal and flagged it; every
  branch is a constant, so it is hardcoded whichever runs. Fix: mark a
  directive whose every branch resolves to text as hardcoded (normalize
  knows the scope; `isHardcoded` does not). **A second shape is new on
  this branch** (7c gates round 17): with its condition known, a
  conditional reads as the branch it picks, so a chosen template computed
  from constants that pluvian does not evaluate — a function call
  (`"Prod-${upper(local.s)}"`), several interpolations
  (`"p-${local.a}-${local.b}"`), a directive splicing a value
  (`"%{if local.c}${local.s}%{endif}"`, a `%{for}`) — passes. `main`
  flagged the conditional form only because it took the branch's source
  text as its value (P1). Written alone, the first two pass on `main` too
  (quality gate round 17, m04/m05); the directive written alone is the
  first shape above. A template whose every splice is a constant (`${"a"}`,
  `${c ? "a" : "b"}`) is hardcoded since round 18. Fix: read a template
  whose every live expression resolves to constants as hardcoded, alone or
  chosen.
  `password = var.use_secret ?
  aws_secretsmanager_secret_version.pw.secret_string : "hunter2"` commits
  `hunter2` to the repository, but `isHardcoded` (`evaluate.ts`) flags a
  conditional or directive only when no operand or branch is live. Fix: flag
  one any of whose operands or branches is non-empty quoted text (`null` and
  `""` are no secret) — a violation, since the text is in the repository
  whichever branch runs. Same family: `denyPlaintextEnvSecrets`
  (`envVarIsLiteral`) does not flag a bare conditional over text at all
  (`value = var.prod ? "S3cret" : "dev"` on a secret-named variable), where
  `denyLiteral` now does (quality gate round 4) — use `isHardcoded`'s rule.
  The 7c security gate round 11 found the same for a Lambda `variables` map
  (`DB_PASSWORD = var.c ? "hunter2" : "hunter3"`, and a directive with a
  text branch, `"%{if var.c}${var.pw}%{else}hunter3%{endif}"`), and a
  secret-named key pluvian cannot read (`(var.k) = "hunter2"` with
  `k = "DB_PASSWORD"`) is never checked: a key it cannot evaluate should
  make a literal value could-not-evaluate. And neither the env-var reader
  nor `denyPlaintextLocalSecret` reads a template whose interpolation
  resolves to a constant: `DB_PASSWORD = "Pr0d-${local.pin}"` passes both
  (pre-existing; 7c security gate round 15), where `denyLiteral` flags it.
- ✅ **A list a function call returns keeps live text as literal items** —
  DONE in 2.10.0 (`itemValue`, `src/hcl/normalize.ts`). A silent false pass
  (found by the 7c quality gate
  round 4). `tryEvalFunctionCall` (`toset`/`concat`) returns the raw element
  strings, and `collect` wraps them as literal items without resolving them
  again (`resolveCidrList` does): `public_access_cidrs = toset(local.cidrs)`
  with `local.cidrs = [var.admin_cidr]` passes `listContains("0.0.0.0/0")`,
  and `vpc_security_group_ids = toset(local.sgs)` passes `denyIfSharedWith`
  (the direct forms are could-not-evaluate and a violation). Now each item is
  worked out as one of a written list is.
- ✅ **Azure `dynamic "security_rule"` and GCP `dynamic "allow"` open no
  ingress** — DONE (2.5.1; `rulesIn`, `normalize.ts`). A silent false pass:
  only the written blocks were read. They are expanded as AWS `dynamic
  "ingress"` is (`ruleBlocks`), and have the same limits.
- ✅ **An `ingress` or `egress` that is a reference or a function as a whole is
  never read** — DONE in 2.8.1 (`LISTS_AS_VALUES`, `listedBlocks` and
  `withRoutes`, `src/hcl/normalize.ts`). A silent false pass, also with
  `.onCouldNotEvaluate()`: `ingress = var.rules` with port 22 open to
  `0.0.0.0/0` passed `denyIngress`, and `route = local.routes` to an internet
  gateway passed `denyIfReachable`. Now the `ingress` and `egress` of a security
  group, the `ingress` of a network ACL (the AWS ones with their default form),
  the `security_rule` of an Azure group and the `route` of a route table are
  read when they are one value: what is known as the blocks it holds, as the
  elements of a `dynamic` block are; what is not as a rule of which nothing is
  known, or a route that the graph cannot follow (could-not-evaluate; for rules,
  the detail names the reference). A field that an element leaves out or gives
  as `null` is not known, if the rule reads it. What is left:
  - **Some forms that are known are could-not-evaluate** — OPEN, LOW,
    precision. A `for` expression, a conditional that gives something (`var.on ?
    var.rules : []`), `each.value.rules`, and in most cases `toset()`, `tolist()`
    or `flatten()` over objects are not worked out. (A conditional that gives
    nothing is no rule and no route since 2.11.0: `listGiven`.) Fix: model them in
    `collectionOf`.
  - **A `null` in a field that is not used is could-not-evaluate** — OPEN, LOW,
    precision. Terraform's docs ask for `null` in the fields of such a list that
    are not used, and a rule that reads one could not be evaluated (`[]` is read
    as none). A `null` can take the default of a variable's type (2026-12-10).
    Fix: read the type of the variables that the value passes through, so that a
    `null` that no `optional(…)` reaches is unset.
- **A Lambda `environment { variables = <reference> }` is no env-var map**
  — OPEN, a **silent false pass** (pre-existing, `main` too; 7c security
  gate round 26). `variables = local.vars` with `vars = { DB_PASSWORD =
  "S3cret" }`, or `variables = var.env` with no default, reads as "no
  env-var map", and `denyPlaintextEnvSecrets` passes. A whole-map reference
  is could-not-evaluate only at the top level. Fix: read a reference that
  resolves to a map as that map; one that does not is could-not-evaluate.
- ✅ **An unbound `each.*` links nothing** — DONE in 2.10.0: it is a value that is
  not known, and with `for_each = aws_iam_user.all`, `each.value` is that user. A
  silent false pass (found by the 7c security gate round 4). A resource whose
  `for_each` does not resolve (`for_each = var.users`, no default) has no
  `each.*`; `user = each.value` or `each.value.name` then links no user and
  counts as no unknown, so every user passes `denyIfAssociated` (also a
  module that iterates a resource map passed in). Fix: an `each.*` with no
  binding is unresolvable (`UNRESOLVED_REF`), unless the child iterates the
  parent (`iteratesKeysOf`). 7c round 9 widened it for a while: keys that
  did not evaluate, or evaluated alike, also lost `each.key`. Round 10
  restored the binding, so only an unknown collection has no `each.*`.
- ✅ **A conditional's literal operand is no literal-name link** — DONE in 2.10.0
  (`texts` of `resourcesNamed`). A silent false pass (found by the 7c security gate
  round 4). `user = var.c ? aws_iam_user.a.name : "carol"` let
  `aws_iam_user.carol` pass, while `user = "carol"` is a violation. Now it is
  could-not-evaluate.
- ✅ **`denyIfSharedWith` ignores an opaque security ref on the other
  resource** — DONE in 2.10.0 (`securityDoubts`, `src/engine/graph.ts`). A
  silent false pass (found by the 7c security gate round 4). A load balancer
  with `security_groups = var.sgs` (unknown) may share the database's group, but
  the database passed. Now it is could-not-evaluate, if both are in the same
  module instance.
- ✅ **`denyIfReachable` does not follow DB subnet groups** — DONE in 2.10.0
  (`LINKS_BY_TYPE`, `src/engine/graph.ts`). A **silent false pass** (pre-existing;
  found by the 7c security gate round 4): a path `db_subnet_group_name` →
  `aws_db_subnet_group.subnet_ids` → a public subnet passed, even with a literal
  list. So `cisAws`'s `no-db-in-public-subnet` passed every `aws_db_instance`, which
  has no other way to name a subnet. It goes from a database to the subnets, and not
  back. What is left:
  - **The other groups of subnets are not followed** — OPEN, a silent false pass, LOW:
    no preset asks. `aws_elasticache_subnet_group`, `aws_redshift_subnet_group`,
    `aws_neptune_subnet_group`, `aws_dax_subnet_group`, `aws_memorydb_subnet_group`,
    and the `subnet_ids` of a cluster or a function. Fix: a line for each in `LINKS` and
    `LINKS_BY_TYPE`. (`aws_dms_replication_subnet_group` is not in the vocabulary.)
  - **A database that takes its group from another resource** — OPEN, a silent false
    pass, LOW. A cluster instance that names only its cluster, and a replica that names
    only its source, are in the group of that one. Fix: a one-way edge by
    `cluster_identifier` and `replicate_source_db`, where no group is named.
  - **Two groups with one name are could-not-evaluate** — OPEN, LOW, precision. In two
    regions, the `provider` says which. Fix: leave out a group of another provider.
  - **A group whose name is not known, and a database that names it by a text** — OPEN,
    a silent false pass, LOW. `name = "${var.env}-db"` and `db_subnet_group_name =
    "prod-db"`. Fix: could-not-evaluate where a group of the folder has such a name.
- ✅ **A way went through what a route leads to** — DONE in 2.10.0 (`onward`,
  `src/engine/graph.ts`). A false violation: a private subnet whose traffic goes out by
  a machine in a public subnet, or that has a peering with a network that has an internet
  gateway, counted as public. In 1,098 public folders 13 instances and 6 mount targets
  did. It is could-not-evaluate now, as the machine can be a firewall that lets traffic
  in.
- ✅ **A way went through a neighbour in the same subnet** — DONE in 2.10.0 (`isIn`). A
  machine with an interface in a private and one in a public subnet made the private one
  public, and so did an endpoint in both. An Azure machine without a public IP counted
  as one that has it if another machine in its subnet does. All are could-not-evaluate
  now. In 1,098 public folders 3 of 647 violations went so, by two firewalls. What is
  left of these two:
  - **What is in a subnet by another resource is could-not-evaluate** — OPEN, LOW,
    precision (a right violation before 2.10.0). A rule that looks from a subnet for a
    machine which names its interface, and not the subnet, finds the interface for certain
    and the machine perhaps. The same for an endpoint by its
    `aws_vpc_endpoint_subnet_association`. No preset asks. Fix: a way also ends for certain
    at what names the interface, and at the endpoint of the association.
  - **The private interface of a machine with two counts as public** — OPEN, LOW, a false
    violation (pre-existing), for a rule about `aws_network_interface`. The way goes to the
    machine and on by its other interface. Fix: such a way is one that there may be.
  - **Azure NAT gateways are not in the vocabulary** — OPEN, LOW. When
    `azurerm_nat_gateway` and its associations are added, the public IP of the gateway must
    be no way on (`onward: 'never'`): a machine behind it is not public.
  - **A rule about an endpoint for S3 does not see `route_table_ids`** — OPEN, a silent
    false pass, LOW (pre-existing). An `aws_vpc_endpoint` can list its route tables itself,
    and only `aws_vpc_endpoint_route_table_association` is a link. Fix: a line in
    `LINKS_BY_TYPE`, from the endpoint to its tables, that no way goes through.
  - **A way over a peering to an internet gateway is could-not-evaluate** — OPEN, LOW,
    precision. AWS lets no traffic through a peering to the gateway of the other network,
    so the rule could pass. Fix: a way that came over a peering does not go on to a
    gateway, but still to what is in the subnets there.
- ✅ **The instances of one block were one subnet** — DONE in 2.10.0 (`instanceAt`,
  `src/engine/graph.ts`). A false violation: with one `aws_subnet` block for a public and a
  private subnet, `aws_subnet.all["private"]` counted as public by the route table of
  `aws_subnet.all["public"]`. It was so for 2 machines in 1,098 public folders. What is
  left:
  - **A key that is not a plain text or number is that of each instance** — OPEN, LOW, a
    false violation, where the subnets of one block have two route tables. Such a key is
    `[count.index + 2]`, `[each.key]` with a `for_each` that is written out, and
    `[local.tier]`. It is older for a machine, and new in 2.10.0 for a database, which
    passed before. In the 1,098 folders 1 of 597 violations is one: a machine. Fix:
    could-not-evaluate where a block has associations with two tables.
  - **The instances of the resource that has the value are one** — OPEN, LOW, a false
    violation, as the one before. One `aws_route_table_association` with `for_each` that
    gives `aws_subnet.all[each.key]` the table `aws_route_table.all[each.key]`, and one
    `aws_db_subnet_group` with `for_each`. None in the 1,098 folders. Fix: a place for each
    instance, by its `instanceKey`.
  - **What is in another subnet of a block is could-not-evaluate, if neither has an
    association of its own** — OPEN, LOW, precision (a right violation before 2.10.0). A
    mount target in `aws_subnet.a[0]`, a machine in `aws_subnet.a[1]`, and a rule from the
    one to the other: `aws_subnet.a[count.index]` in the association does not say whether
    both have the same table. No preset asks. Fix: for certain where the table is not one of
    a block, or where there is no association at all.
  - ✅ **A `dynamic` block over what is written out has only the last one of it** — DONE in
    2.11.0: a rule that follows references reads the value of each block (`valuesAt`,
    `engine/values.ts`). With
    `for_each = { a = aws_network_interface.a.id, b = aws_network_interface.b.id }` a machine
    had the interface `b` only, and with a list of two subnets a load balancer was in the
    second one only.
  - **An association with `count` counts for each subnet of the block** — OPEN, LOW, a pass in
    silence (pre-existing). With `count = 2` and three subnets, the third one has none, and
    an association with an unknown subnet is not taken to be its. Fix: a place for each
    instance, as above.
  - **An association of which neither the subnet nor the route table is known** — OPEN, LOW, a
    pass in silence (a violation before 2.10.0, as all subnets of a block were one). It is the
    limit of two unknown values in a row, for the instances of a block too: with
    `var.subnets[count.index]` and `var.tables[count.index]` nothing says that a subnet of the
    block has one of its tables. No violation in the 1,098 folders is lost by it.
  - **`.denyIfSharedWith()` takes the instances of a security group for one** — OPEN, a
    false violation (pre-existing). A database with `aws_security_group.tier["db"]` and a
    load balancer with `aws_security_group.tier["edge"]`: 1 of 8 such violations in the
    1,098 folders. Fix: `instanceAt` for the edges of type `security` too.
- **A template map key in a module call is not resolved in the caller** —
  OPEN, precision only (could-not-evaluate, never a pass; 7c quality gate
  round 5). `rules = { "${var.admin_port}" = "0.0.0.0/0" }` reaches the
  module as the call's text, so a child resource's `each.key` is
  could-not-evaluate (it was the module's own `var.admin_port` — a false
  pass on `main`). Fix: resolve keys in the caller as values are, keeping
  the raw key when two would collide (merging them drops an element).
- **A `dynamic` element named by a `var`/`local`** (`for_each =
  [local.net]`) — OPEN, precision only (could-not-evaluate; 7c quality gate
  round 5). The element is not read, so every field is unresolved. Fix:
  resolve the element in the scope that wrote it (the module's own text
  only — the call's text must not be followed, round 5). Not precision only
  (7c security gate round 26, x06, `main` too): over `users = [local.u1]`
  with `u1 = { pw = "S3cret" }`, `password = user.value.pw` reads as a
  reference and passes `denyLiteral`.
- ✅ **A `dynamic` block's elements: the last one won** — DONE in 2.11.0 (`content.ts`,
  `each-block.ts`; found by the 7c quality gate rounds 5–6). Each element is a block of
  its own, beside the written ones of that name, and a rule asks each of them. Until then
  a repeatable `dynamic "access"` passed cis-gcp `bigquery-no-public-access`, if its last
  element was as it should be. With `user { password = var.pw }` beside a `dynamic "user"`
  whose `content` has `password = "S3cret"`, `denyLiteral` passed.
- ✅ **A key set in exactly ONE of several repeated blocks** — DONE in 2.11.0
  (`each-block.ts`; found by the 7c quality gate round 6). The blocks that leave it out
  were not seen: two `ebs_block_device` blocks, one with `encrypted = true`, passed
  `mustBeTrue`. The finding says which block leaves it out.
- **The call's template map keys in `ImportTable.text`** — OPEN, precision
  (7c quality gate round 6). Extractors that read with provenance `unknown`
  (ingress, tags, NACL, ECS env, `dynamic` content) treat the module's own
  identical sole ref (`${var.admin_port}`) as the call's: could-not-evaluate.
  Fix: thread `own` through those extractors for the resource's own text.
- ✅ **An optional `dynamic` block is judged as if it were there** — DONE in
  2.11.0 (found by the 7c security gate round 6). Where the condition is known, the block
  is there or it is not (`givesSome`, `normalize.ts`). Where it is not known, a rule on an
  attribute judges both cases, and is could-not-evaluate if they differ
  (`each-block.ts`): `dynamic "server_side_encryption" { for_each = var.enable_sse ? [1]
  : [] … enabled = true }` passed `mustBeTrue(server_side_encryption.enabled)` on
  DynamoDB. For a list, what is in such a block may be there (`listedAt`,
  `evaluate.ts`). For a rule that follows references, a reference in it is a link that
  there may be (`Held`, `values.ts`). And a block in one that may not be there may not
  be there either (`blocksOf`, `normalize.ts`).
- **Two `dynamic` blocks of which one is there are could-not-evaluate** — OPEN,
  precision, by design in 2.11.0. With `for_each = var.x ? [1] : []` in one
  `default_action` and `var.x ? [] : [1]` in the other, both a redirect, there is always
  one. pluvian judges each block by itself, and says that there may be none. Until 2.11.0
  this passed. Fix: compare the conditions, and take one that is the opposite of another
  as such.
- **A block of which there is one in any case counts as one that may not be there** — OPEN,
  precision. `for_each = var.x ? ["a"] : ["b"]` and `concat(["a"], var.l)` give a block
  in any case. pluvian says that there may be none, so a rule on a block that is there
  is could-not-evaluate. Fix: ask of each branch, and of each part, whether it gives
  something.
- **A finding can give a block made from a `toset(…)` another number than Terraform** —
  OPEN, LOW, wording but for one case. Terraform sorts a set and drops what is there
  twice, and pluvian takes the list as it is written: `in the 1st of 2 setting blocks`
  can be the 2nd, or the only one. The one case: a statement of a policy that has a
  `sid`, and is there twice by that, is could-not-evaluate (before 2.11.0 too, but not
  where a condition chooses the set). The elements of a map have the order of their
  keys, but a key that is an expression (`(var.z) = …`) comes first. And the block for
  the `optional(…)` attributes that an object leaves out is counted last, and once. Fix:
  sort in `toset`, but check what else goes by the order.
- **A `dynamic` block over a part of a value is not known, though the value is** — OPEN,
  precision. `for_each = var.o.rules` or `local.a["b"]` is could-not-evaluate also where
  the default or the local says what is there. The same goes for what a function makes of
  an object: `merge(var.o, {})`. Fix: look up the part, or work out the function, and
  keep with the result what the object leaves out (`leavesOut`, `variables.ts`).
- **What a module does not take of an object is still asked for** — OPEN, LOW, precision.
  The caller has `object({ a = optional(string), b = optional(string) })` and leaves out
  `b`; the module has `object({ a = string })`. Terraform gives the module no `b`, but a
  `dynamic` block over the object is could-not-evaluate there. So is the `for_each` of a
  resource or of a module call since 2.13.0, but only where the value also has a key that
  the type of the caller drops. And what is left out is kept for the object: where a call
  gives one local to two variables, what the type of one has and the local leaves out
  counts as left out for the other too. Fix: keep the names of what is left out
  (`leavesOut`, `variables.ts`), and drop those that the type of the module does not
  have.
- **A `dynamic` block in a `dynamic` block is read in part** — OPEN, precision. The
  elements of the outer one are not put into a block in it: with `inner { v =
  outer.value }`, `v` is not known, nor is what an inner `for_each` gives that is made of
  it. Fix: substitute in the blocks in the content too, but not where one has an iterator
  of the same name.
- **A literal in parentheses holding a backslash escape or a heredoc** —
  OPEN (pre-existing on `main`; 7c security gate round 6).
  `password = ("hunter\"2")` and `password = (<<EOT … EOT)` stay unresolved,
  so `denyLiteral` passes them; round 6 rewrites a parenthesised plain-text
  string, number or boolean (`canonicalValues`). Fix: decode HCL's backslash
  escapes (`quotedTemplate` in `template.ts` does, since 7c round 17, for a
  conditional's chosen branch), and take a heredoc's body as its value (for `<<-`, with HCL's
  indentation flush) — or let `denyLiteral` alone read "written in the
  file" without the value.
- ✅ **A comparison is read as its first operand** — DONE in 2.10.0 for the
  association rules, where it is could-not-evaluate now; for the attributes without a
  type of the graph rules, the first operand is still a link. LOW (7c security gate round 6). `user = aws_iam_user.b.name != "x"`
  links to `b` (`refAtBottom` takes the first ref): a false link — a
  violation for `denyIfAssociated`, a pass for `mustHaveAssociated` — on a
  `via` that Terraform would reject as a bool. Fix: a value whose top-level
  code holds a comparison or logical operator names no resource.
- **Strings in a `jsonencode(…)` policy, `merge(…)` map keys and bare tag
  keys are read without NFC** — OPEN, LOW (pre-existing on `main`; noticed
  in the 7c quality gate rounds 7 and 8, security gate round 8). `parseHclString` (`normalize.ts`) decodes a
  quoted string from expression source as written; Terraform reads it in
  NFC, so `"\u212Ams:Decrypt"` (a Kelvin sign) is `Kms:Decrypt` to AWS
  (action names are case-insensitive) but not to pluvian. The same parser
  reads a `merge` argument's quoted keys: `merge({ "\u212Aostenstelle" =
  "x" }, …)` fails `mustHaveTags('Kostenstelle')` (a false violation). And
  hcl2json gives a bare map key as written — it normalizes values and
  quoted keys only — so `tags = { \u212Aostenstelle = "x" }` fails it too.
  Round 8 fixed the one place where this met a normalized literal:
  `for_each` keys are NFC (`mapElements`). Fix: normalize `parseHclString`'s
  result and the keys of a tag map to NFC, as `parseHclScalar`, `literalOf`,
  `tryEvalConcat` and `mapElements` do, with an IAM test and tag tests.
- **A spec's string constants are compared as written** — OPEN, LOW
  (pre-existing; 7c quality gate round 8). Terraform gives every string in
  NFC, but a spec constant typed in NFD (`denyValue(…, 'Cafe\u0301')`) never
  equals it, so the rule passes. Since round 6 a parenthesised literal is
  read like a bare one, so `protocol = ("Cafe\u0301")` now passes too
  (`main`: could-not-evaluate — consistent with the bare form, same root
  cause). Round 8's NFC concatenation widened it (7c quality gate round 9):
  `protocol = "${var.p}\u0301"` with `var.p = "Cafe"` was a violation of
  `denyValue(…, 'Cafe\u0301')` on `main`; it passes now. Fix: the
  `RuleBuilder` normalizes every string constant to NFC at spec-load time.
  Resource labels stay as written (hcl2json and Terraform both keep them
  so, and a reference to one is spelled as written).
- **A literal-name link compares an NFC literal with a label as written** —
  **not fixed on `main`; fixed only on the archive tag (7c gate round 9)**, was LOW (pre-existing on `main`; 7c
  security gate round 8; rounds 7–8 widened it — a ternary or a
  concatenation that matched a decomposed label on `main` no longer did).
  `associationsOf` (`associations.ts`) links `user = "Cafe\u0301"`, which
  hcl2json gives in NFC, to `resource "aws_iam_user" "Cafe\u0301"` by the
  label, which it keeps decomposed — no match, so `denyIfAssociated` passes
  (the ASCII control is a violation). **As built on the archive tag:** the lookup compares
  the label's NFC form (`labelText`); the label itself stays as written.
- **`denyLiteral` passes a hardcoded value in a template pluvian cannot read
  to its end** — **not fixed on `main`; fixed only on the archive tag (7c gate round 9)**, was LOW (`main`
  gives the same pass; 7c security gate round 8). `password = var.c ? "a" : <<EOT` with the body lines `hunter2`
  and `EOT}` reaches pluvian as an ambiguous `…EOT}` string; both readings
  are hardcoded, but since round 8 it is a directive with a live `${`,
  which `isHardcoded` reads as computed. The test gate (round 9) found the
  mirror: a scan that stopped inside a `%{` before any `${` read the value
  as all text — a false violation although `${var.pw}` follows. **As
  shipped:** an `unread` bit beside `directive` (every other reader keeps
  using `directive`); `denyLiteral` reports such a value as
  could-not-evaluate, and `interpolates()` counts it as live. Round 10
  (quality MEDIUM) corrected the rest: counted as live, it was a reference
  to the env-var and `local` secret readers, so `hunter2` in every branch
  passed `denyPlaintextEnvSecrets` and `denyPlaintextLocalSecret`. They now
  read an `unread` flag (`EnvVar`, `NormalizedBinding`) and report
  could-not-evaluate. (The ECS reader marks a `container_definitions` it
  cannot read to its end unresolved as a whole, so the flag is a guard
  there.)
- ✅ **`merge(…)` drops a quoted key and still calls the key set complete** —
  FIXED in 2.5.0 (step 8g; pre-existing on `main`; 7c quality gate round 8).
  When an object argument held a ref or a template (`merge(local.common, {
  "Name" = "x-${var.env}" })`), `resolveMergeArg` fell back to `OBJECT_KEY`,
  which matched unquoted identifiers only, yet returned `complete: true`, so
  `mustHaveTags('Name')` was a violation on a resource that sets it. An
  object argument's keys now come from `hcl/object-keys.ts`, which reads
  them as HCL does: a quoted key decoded and NFC-normalized (probed with
  hcl2json), an identifier NFC-normalized too, as Terraform's `cty` string
  is (hcl2json keeps it as written), `key: value` as well as `key =
  value`. In an object argument of `merge(…)`, a
  key it cannot read (`(var.k) = …`, `"${var.k}" = …`, a `for` expression,
  whatever follows its `for`; `provider::ns::fn(…) = …`) makes the set
  incomplete: the tag is could-not-evaluate, not missing (since 2.13.0 also in
  an object that hcl2json converts itself, see below). A template key's text
  before its first `${` or `%{` still bounds it (printable ASCII, less its
  last character, since Terraform NFC-normalizes the whole key; a `${~`
  takes the spaces before it off first, by Go's count, U+0085 included): `"kubernetes.io/cluster/${var.name}"` cannot be
  `cost_center`, so that tag stays a violation (`TagsInfo.unknownPrefixes`;
  without the bound, the dogfood's EKS node security group moved from 6
  violations to could-not-evaluate). One fix with "`merge(…)` reads a key
  from inside a string value" below.
- **A `dynamic` block over a map does not collapse keys equal in NFC** —
  OPEN, INFO (pre-existing on `main`; 7c security gate round 9).
  `ruleBlocks` / `dynamicInstances` iterate `Object.values(map)`, so
  `{ "Caf\u00e9" = …, Cafe\u0301 = … }` gives two blocks where Terraform
  has one. It can only add a block, so the usual effect is a false
  violation. Fix: iterate the map through `mapElements`.
- **A conditional key in parentheses is not evaluated** — OPEN, INFO
  (could-not-evaluate on `main` and on the archive tag; 7c security gate round 10).
  `for_each = { (var.c ? "HTTPS" : "HTTP") = 1 }` reaches pluvian as
  `${(var.c ? "HTTPS" : "HTTP")}`, and `tryEvalTernary` does not look
  inside the parentheses, so the keys stay unknown. A value too: a
  heredoc as the true branch must be in parentheses (`password =
  (var.env == "prod" ? <<EOT … EOT : var.p)`; as the false branch it ends
  the expression and needs none), so its condition is never read and the
  heredoc of text passes `denyLiteral` (`main` too; 7c security gate round
  17). Fix: read a parenthesised conditional as the conditional.
- **Repeated map keys with different values are could-not-evaluate** —
  precision only, by design (7c gate round 10). `{ "${var.k}" = "HTTPS",
  a = "HTTP" }` with `var.k = "a"` is one instance, as in Terraform, and
  Terraform keeps the later entry, but hcl2json writes a map's keys sorted,
  so which entry is later is lost. Its value is unknown. `main` flagged both
  orders because it checked every value, which is a false violation when
  the kept value is the compliant one. Fix, if it matters: read the source
  order from the file text.
- **A module argument's map keys are not evaluated in the caller** —
  precision only (could-not-evaluate; 7c quality gate round 10). `users = {
  "${var.p}" = "{}" }` passes the key as the call's text; the module
  refuses to evaluate it in its own scope, so `user = each.key` is
  could-not-evaluate where Terraform reads the caller's `var.p`. Fix:
  evaluate a call argument's keys in the caller (`call-args.ts`), as its
  values are. It was not precision only for every key (7c gates round 26):
  a key naming the call's own `each.*` was left as written and named
  nothing, so `{ "${each.key}-S3cret" = 1 }` passed as a module's `each.key`
  (quality F2), and a key the caller recorded as one that may be a constant
  was the plain unknown at a call made inside the module (test MEDIUM-1).
  Since round 26 such a key is settled with the call's element (`ownKey`),
  and one that may be a constant is that unknown as `each.key` (`keyText`).
  A key naming the caller's `var`/`local` is still passed as written.
- **`reexec.test.ts` can time out under heavy parallel load** — **not fixed on `main`; fixed only on the archive tag (7c gate round 13)**, test-only (seen in the 7c test gates rounds
  10 and 13, with four suites at once). Its tests start the CLI from source
  through jiti; the file now has a 30 s timeout.
- **A bool or number attribute written as text** — **PARTLY DONE** (2.5.1, `scalar.ts`: `mustBeTrue`,
  `mustBeFalse`, `denyWhenTrue`, `mustBeAtLeast`, `mustBeAtMost`, the ports of an AWS rule, a `count`, a variable
  that decides a conditional in a root, and the items of a list). Was a **silent false pass** (pre-existing; security MEDIUM).
  Open: in a module, a text that decides a conditional is could-not-evaluate (precision). Open, and only fixed on the
  archive tag (7c gate round 11): numbers such as `"+22"` or `"2.2e1"`. What it was:
  `publicly_accessible = "true"` passed `denyWhenTrue`, as did the GCP
  presets on a quoted `ipv4_enabled`/`can_ip_forward`, while
  `retention_in_days = "90"` was a false violation of `mustBeAtLeast(90)`.
  Round 11's `string` conversion made it reachable from a case `main`
  caught (`type = string, default = true`). **As built on the archive tag:** the bool and
  number checks, port ranges and a network ACL rule's `egress` read text as
  the provider converts it (`hcl/scalar.ts`); number-like text pluvian
  cannot read exactly is could-not-evaluate. Round 12 (quality and
  security MEDIUM): `count` (resource and module), a conditional's
  condition, and `listContains`/`listMustInclude` (items compared as text)
  read the same way. Round 13: every text comparison goes through
  `textOf` (Terraform's text; a list, an object or a number Terraform
  prints otherwise is could-not-evaluate). Not covered: `denyValue`,
  `mustEqual` and `mustBeOneOf` compare text, so `"080"` is not `80` and
  `"1"` is not `true` there; `denyIfReachableAttr` (below).
- ✅ **Auto-loaded `.tfvars` were not read** — DONE (2.5.1; `var-files.ts`). A
  silent false pass: pluvian took a variable's `default` for its value, also
  where `terraform.tfvars`, `terraform.tfvars.json` or an
  `*.auto.tfvars(.json)` of the root sets another. What is left:
  - **`-var`, `-var-file` and `TF_VAR_*`** — by design. They are not in the
    project, so pluvian takes the default, or what an auto-loaded file says. A
    file like `prod.tfvars` is only read by Terraform when a command names it.
    A way to name such a file in `pluvian.json`, for each root, would close it.
    So a role's `inline_policy` whose name or policy defaults to `""` is none
    (2.5.2), even where such a file sets it; a `null` default is not known. And a
    port in a `dynamic` block that is off by default passes (2.11.0), even where a
    command switches it on.
  - **A value is converted to `string`, `number` or `bool` only** — OPEN, LOW. In
    `list(number)`, `map(string)` or an `object`, the parts stay as they are
    written, and an attribute with an `optional(…, default)` that is left out is not
    known. (A default and an argument of a module call are converted as well since
    2.11.0.) So with `map(bool)` and `{ a = "true" }`, a module that is given
    `each.value` and compares it with `true` is could-not-evaluate; and a number 0
    or 1 that a conditional makes into `"0"` or `"1"` is no bool where no `type`
    says so, so a 1 that turns something on passes. A very large or very small
    number in a text is not written as Terraform writes it (older).
  - **A secret in such a file is never a violation** — by design: the rules on
    hardcoded secrets go by the `.tf` files. pluvian cannot see whether a
    `.tfvars` file is committed; a secret scanner can.
  - **A secret in a `.tf` file, in what only such a file turns on, is
    could-not-evaluate** — OPEN, LOW: in a `dynamic` block, or in an element of a
    `for_each` with a new key. And a resource that such a file turns off is not
    checked, also not for a secret.
  - **A root with such files takes more memory** — OPEN, LOW. Its scopes are
    built twice, so up to about twice as much for the values. A very large root
    that just fitted may not fit any more.
- ✅ **A command raises the pin, and `init` says what it did not do** — DONE in 2.7.0
  (`updatePin`, `cli/update.ts`; `argProblem`, `cli/args.ts`; `initProject`, `cli/scaffold.ts`;
  `pinNote`, the extension's `pin.ts`): `pluvian update` writes the version that runs into
  `pluvian.json`; `init --presets` prints what to add to a spec that is there; the extension
  shows a pin of another version in the status bar and under a finding. What is left:
  - **What a newer version finds that the old one did not** is not shown before the pin
    changes — not planned yet. Run the check after `update`, before you commit.
  - **`check` leaves out an option that it does not know** — by design for 2.x: a build may
    have one.
- ✅ **An import of the spec means one file, and a project has one `pluvian.json`** —
  DONE in 2.6.2 (`unclearImports`, `spec/imports.ts`; `readEngineConfig`, `version/config.ts`):
  if two files can be meant, the check stops with exit code 2 and names both. What is
  left, by design:
  - **npm packages, and names with `#`,** are found by the nearest `node_modules` and
    `package.json`. The user docs say to protect `.pluvian/` as a folder, and to
    import your own rules by a relative path.
  - **A path that the spec puts together when it runs** is not seen.
- ✅ **A link is not written through** — DONE in 2.6.1 (`writeApprovalFile`,
  `cli/approval.ts`; `isThere`, `cli/scaffold.ts`): the approval file in CI
  replaces a link in the repository, and `init` leaves one alone, also if it leads
  to nothing. What is left, by design:
  - **A link to a folder in the path of `PLUVIAN_ENV_FILE`** is followed: whoever set
    up the job named that path. So is `.pluvian`, if it is a link to a folder, when
    `init` makes the spec.
  - **A checkout without `.git`**, if the job names a file in it that is neither below
    the working directory nor below the project: nothing says that the file is in
    the repository, so a link in its place is followed.
  - **A committed `pluvian.env`** stays where pluvian writes none: with SARIF output,
    and if the check ends before that. The GitLab template removes it first.
- ✅ **Text from the repository is no command for the CI runner** — DONE in 2.6.1
  (`breakJobCommands`, `report/sanitize.ts`): `##name[` anywhere and `::` at the
  start of a line are broken with an escape in what the CLI prints. What is left,
  by design:
  - **A pinned version prints by its own rules.** The pin decides which engine runs:
    protect `pluvian.json` as you do the spec (doc 03).
  - **What the spec itself prints** (`console.log` in `spec.ts`) is printed by it, not
    by pluvian. The spec is code that `check` runs.
  - **Problem matchers** of other steps (regular expressions that `setup-node`, for
    example, adds to a GitHub job) can still find their pattern in the output. They
    make annotations, and run nothing.
- ✅ **Waived findings are in the report** — DONE in 2.6.0 (`applyWaivers`,
  `cli/ignores.ts`; `CheckReport.waived`). Each finding that an ignore comment
  waived is listed with its place and reason: in the terminal, in JSON, in the
  properties of the SARIF run, and in the output channel of the extension. No exit
  code changes. What is left:
  - **A comment that waives nothing is not reported** — by design: the finding that
    it was meant for is in the report.
  - **An end date and an approver** — not planned; spec 04 leaves them to the team.
- ✅ **A local module is the folder that is planned** — DONE in 2.5.9
  (`module-folder.ts`, `installed-modules.ts`, `data-folder.ts`; spec 08, "Which
  folder is planned"). Where the `.terraform` folder can make Terraform or OpenTofu
  plan another one, the check stops with exit code 2. What is left:
  - **`TF_DATA_DIR`** — by design, as `TF_VAR_*`: it is not in the project.
  - **A `source` with a variable or a local in it is could-not-evaluate, also where
    its value is known** — OPEN, precision. Terraform and OpenTofu do not agree on
    it: Terraform wants `const = true` on the variable.
- ✅ **Two `.tf` files whose names are no valid text** — DONE in 2.5.9 (`checkName`,
  `paths.ts`). Node gives U+FFFD for each byte that is not UTF-8, so on Linux
  `zz\xff.tf` had the name of another file, and only that one was read. Such a name is
  an error now (`ParseFailed`), as it is for a `.tfvars` file since 2.5.1.
- **A map with a key `toString` can stop the check** — OPEN, LOW
  (pre-existing; same gate): "unexpected error: TypeError", exit code 2. Since
  2.5.1 the map can come from a `.tfvars` file too. The item on a module `source`
  below is one case of it.
- **`flatten` keeps a reference to a list** — OPEN, a **silent false pass**,
  LOW (pre-existing). With `lists = [var.extra]`, `public_access_cidrs =
  flatten(local.lists)` passes `listContains`, whatever `var.extra` has: what is
  left in the list is the text of the reference. For the sources of a rule it is
  could-not-evaluate. Fix: resolve the items of a local before flattening.
- ✅ **`flatten` reads one level** — DONE (2.5.1; `tryEvalFunctionCall`,
  `normalize.ts`). Terraform's `flatten` is recursive. With one level,
  `public_access_cidrs = flatten([[["0.0.0.0/0"]], ["10.0.0.0/8"]])` passed
  `listContains`, and empty lists that were left counted as elements of a
  `dynamic` block, so a `deny` that is not there closed a port.
- ✅ **`listMustInclude` counts items of a `dynamic` block that may not
  exist** — DONE in 2.11.0 (`listedAt`, `evaluate.ts`). A silent false pass, LOW (7c
  security gate round 13, confirmed by the quality gate round 14). A
  `dynamic "allow"` with `for_each = var.on ? [1] : []` beside a literal
  `allow` block: its `ports` counted as present, so `listMustInclude(
  "allow.ports", "443")` passed. It is could-not-evaluate now.
- ✅ **A GCP firewall's `ports` from a variable is no ports** — DONE (2.5.1;
  `portsOf`, `normalize.ts`). A false violation: `allow { ports = var.https }`
  read as no ports, which means all ports. The list is resolved now, and
  could-not-evaluate when it is not known.
- ✅ **"All traffic" network rules pass `denyIngress`** — DONE (2.5.1;
  `portInRange` and `closedFirst`, `evaluate.ts`). A silent false pass in
  shipped presets: a protocol of `-1` or `all` opens every port in AWS, and its
  ports are written 0 to 0. What is left:
  - ✅ **A rule for ping opens port 22** — DONE (2.5.1; `withPorts` and
    `withProtocol`, `normalize.ts`). A false violation in shipped presets, in
    all three clouds: a protocol without ports (ICMP, ESP, AH, GRE, IPIP) opens
    none now. Decided with it: a range of UDP ports stays a violation, as CIS
    for AWS names UDP for the admin ports. What is left, LOW: other protocols
    without ports (OSPF, VRRP, IGMP), which are given by number, are still read
    by their ports.
  - **The sources of an `aws_security_group_rule` from an element are
    could-not-evaluate** — OPEN, precision, and common: `for_each =
    local.rules` with `cidr_blocks = each.value.cidr_blocks`. They passed
    before. An inline block has the same limit. Fix: `resolveCidrList` follows a
    field of `each.value` that is a list.
  - **A `deny` entry that is an `aws_network_acl_rule` only makes the port
    could-not-evaluate** — OPEN, precision. Such a resource may have a `count`
    that leaves it out, and its ACL is compared as text. Fix: record in
    normalizing that a resource is always created (no `count` or `for_each`, or
    one that is known).
  - **One network ACL in two modules** — OPEN, LOW, a **false violation** in two
    cases. A `deny` in the root that names the ACL as `module.m.acl_id` closes
    nothing for an `allow` inside that module. And where a module is given an ACL
    (`acl_id = aws_network_acl.a.id`) and declares one of the same name itself,
    the one it is given is taken for its own. Fix: follow the ACL's id through
    module calls.
  - **A `dynamic` block that is there can be could-not-evaluate** — OPEN,
    precision: a violation that was right is lost. `hasElement` reads
    `<condition> ? [1] : []` where `holds` knows the condition, and since 2.11.0 the
    same in parentheses or in another conditional, and `var.on ? var.rules : []`. Not
    read: the same in a local, `!= null` or `length(…) > 0` joined with another
    condition, one on `each.key` or `each.value`, a `for`, `concat` with a
    part that is not known, functions such as `compact`, `keys` and `setunion`, and in a
    module a switch that its caller gives as a comparison or another condition (`open
    = var.env != "prod"`, `open = !var.closed`). In 677 directories of public repos,
    no such block was one that `main` flagged. Fix: follow a local and a variable in
    `hasElement`, and read `!= null` and `length(…)` in `settleCondition`.
  - **Very many separate `deny` rules are slow** — OPEN, LOW, performance only.
    Each `aws_network_acl_rule` that allows is compared with each that denies:
    1,000 of both with numbers of their own take up to 1 s, 5,000 up to 15 s. AWS
    takes 40 in one ACL.
  - **The default network ACL of `terraform-aws-modules/vpc` is
    could-not-evaluate** — OPEN, precision. It allows all traffic, with its
    source in `lookup(ingress.value, "cidr_block", null)`. Fix: follow
    `lookup` in a map that is known.
  - **The default security group and network ACL are in no preset** — OPEN, a
    **silent false pass** (pre-existing). `coreSecurity` names
    `aws_security_group` and `cisAws` names `aws_network_acl`, so
    `aws_default_security_group` and `aws_default_network_acl` open to
    everything pass. A rule of one's own finds both. Fix: name them in the
    presets.
  - **A prefix list is no source** — OPEN, LOW, a silent false pass
    (pre-existing). A rule whose source is a prefix list passes, also when the
    list is an `aws_ec2_managed_prefix_list` in the project with `0.0.0.0/0`
    in it. Fix: read the entries of a list that is in the project.
  - **A value pluvian reads wrongly can close a port** — OPEN, LOW (found by the
    security gate). In a network ACL a wrong number or action of a `deny` entry
    now makes a pass, where it made no difference before. One known way is a
    value that was read wrongly before: `iterator = each` in a resource with its
    own `for_each`, or `iterator = local` or `var`. (Two others are fixed in 2.11.0:
    a default that an override file replaces, and one that the `type` of its
    variable makes something else of, but for a number that is written another way,
    such as `"1e3"`, or has more than 15 digits: see "Two values of different types
    are compared as written".) Two more come through modules: see "New in 2.5.1" in
    "Compound module-call arguments in the caller's scope". The same ways make a
    pass of any rule in all three clouds whose protocol is read as `icmp` and is
    `tcp`, and of an Azure or GCP rule whose direction, access, ports or sources
    are read wrongly. Also: the `for_each` of a resource or of a module call over an
    object whose fields all come from `optional(…, default)` counts as empty (that of
    a `dynamic` block is not known since 2.11.0). The same goes for one such
    attribute that an object leaves out beside others.
  - **A very large set of rules fills the memory** — OPEN, LOW (found by the
    security gate; AWS before 2.5.1 too). Each element of a `dynamic` block gets a
    rule for each of its ports, so a file of 47 KB with 6,000 elements and 6,000
    ports ends the process. Fix: above a limit, one rule that is not known. (The
    blocks that a rule on an attribute reads have such a limit since 2.11.0, for each
    resource: `MOST_ADDED`, `normalize.ts`. With `count = 1000` and three `dynamic` blocks
    in each other, over lists of 21, they still fill it. A limit for all resources would
    let one file make the violations of another could-not-evaluate. Fix: one tree of
    blocks for the instances that are the same. The length of a text is not counted
    either: with one of 300 KB that is put together in each of 15,000 blocks, as in
    `"1${local.t}"`, `.mustBeAtLeast()` and `.mustBeAtMost()` fill it, as they read
    each as a number. Before 2.11.0 that took a `count`: of many blocks one was read.
    One that is written in a list in a list, `[["…"]]`, fills it when the file is read,
    where 2.10.0 read one of the blocks. And the `environment` of a function has an
    entry for each key that each element gives, also since 2.11.0.)
  - **A Google firewall with `disabled = true` counts** — OPEN, LOW, a false
    violation (pre-existing).
  - **The order of Azure and GCP rules is not read** — OPEN, LOW (a false
    violation; pre-existing). A `Deny` or `deny` rule with a lower `priority`
    closes a port before a later one opens it. Fix: as for network ACLs.
- ✅ **A quoted reference in a branch is text** — DONE (2.5.1; `quotedText`,
  `expression.ts`). A silent false pass, found by the security gate of the item
  above: `cidr_blocks = [var.on ? "${var.c}" : "10.0.0.0/8"]` had the text
  `${var.c}` in it. It is resolved as the reference.
- ✅ **A `terraform` directory with only subdirectories passes** — DONE (2.5.1;
  `NoTerraformFiles`, `parse.ts`). A silent false pass, found by the test gate
  of the item above: with `"terraform": "./terraform"` and all `.tf` files in
  `terraform/dev` and `terraform/prod`, nothing was read. It is an error now.
  What is left:
  - **Folders that are not listed are not named where the root has a file** —
    OPEN, a **silent false pass** of a kind. With a `versions.tf` in
    `terraform`, the check reads that and says nothing about `terraform/dev`.
    Often this is right: `examples/` and `tests/` in a module's repo, or a
    module outside `modules/` that nothing calls. Fix, if wanted: a note (not
    an error) for a folder with a `backend` or a `provider` that is neither
    listed nor called.
  - **A `.tf` file that is no ordinary file** — OPEN, LOW (pre-existing; found
    by the gates of this item). A named pipe hangs the check, and a link to
    `/dev/zero` fills the memory. Fix: read only ordinary files, and say so for
    any other.
  - **`pluvian init` does not end where two links lead back up** — OPEN, LOW
    (pre-existing; found by the gates of this item). `a/up` and `a/up2`, both
    links to the folder above `a`, are followed into each other without end.
    Fix: do not look below a link (`tfRootDirs`, `scaffold.ts`).
- ✅ **`ipv6_cidr_blocks` of an inline `ingress` or `egress` block was not
  read** — DONE (2.5.1; `mapIngressObj`, `normalize.ts`). A silent false pass,
  found by the `.tf.json` gates: port 22 open to `::/0` there passed
  `denyIngress(Port.SSH)`. What is left:
  - **A `null` that comes from a variable, a local, a module call or an element
    is could-not-evaluate** — OPEN, LOW. It is mostly "not set", but `-var-file`
    may set the variable, and Terraform gives one with `nullable = false`,
    and an `optional(…, default)`, its default. Fix: read `nullable` where the
    arguments are bound (`call-args.ts`), with the `denyLiteral` item on it.
  - ✅ **`cidr_ipv6 = null` is could-not-evaluate** — DONE (2.5.1, with "All
    traffic" above). The same for `cidr_ipv4`, and for `cidr_block` and
    `ipv6_cidr_block` of a network ACL: a `null` written there is not set.
- **`denyEgress` reads only AWS security groups** — OPEN, a **silent false
  pass** (pre-existing; found with the item above; no preset uses it). An
  inline `egress` block and `aws_vpc_security_group_egress_rule` are read. Port
  22 open to `0.0.0.0/0` passes in an `aws_network_acl` (its `egress` block has
  `cidr_block`, not `cidr_blocks`), an `aws_network_acl_rule` with `egress =
  true`, a `google_compute_firewall` with `direction = "EGRESS"` and an
  `azurerm_network_security_rule` with `direction = "Outbound"`; for
  `aws_security_group_rule` see below. Fix: give each a writer in `egressFor`
  (`normalize.ts`), as `ingressFor` has.
- **An Azure rule whose sources a function builds passes** — OPEN, a **silent
  false pass** (pre-existing; found with the item above).
  `source_address_prefixes = concat(…)`, or a local that holds such a call, is
  one value with the whole list in it, which `denyIngress` finds no address in;
  also in an inline `security_rule`. A variable is could-not-evaluate. Fix: read
  the list in `azureRuleToIngress` with `resolveCidrList` (`normalize.ts`).
- ✅ **Nearly the whole internet is not the internet** — DONE (2.8.2;
  `engine/ranges.ts`). A **silent false pass**, LOW (pre-existing; found with
  the item above): `denyIngress` and `denyEgress` looked for the texts
  `0.0.0.0/0` and `::/0`, so `["0.0.0.0/1", "128.0.0.0/1"]` and `2000::/3` (all
  public IPv6 addresses) passed. A source is the internet now when it holds more
  public addresses than a /8 of IPv4 or a /16 of IPv6, read as a number
  (`1.2.3.4/0` is every address), and `/0` and `0.0.0.0` are any source in
  Azure. The other way round, a network ACL that denied the two halves before it
  allowed `0.0.0.0/0` was a false violation: the `deny` entries that come first
  are taken off what an entry allows. Left:
  - **Sources are not added up** — OPEN, LOW, a silent false pass. Each source
    is judged by itself, so 256 sources of a /8 pass. Adding up the sources of a
    resource would give a rule written as one block another verdict than the
    same rule written as one resource for each source.
  - **The limit is fixed** — OPEN, INFO. A rule cannot say that a /16 is too
    wide for it, or that a /4 is fine.
- ✅ **A rule for one environment or region left out what it could not place**
  — DONE (2.9.0; `scopeOf` in `engine/evaluate.ts`, `environmentOf` in
  `hcl/normalize.ts`). A **silent false pass** (pre-existing): a rule with
  `.environment()` or `.region()` left out a resource whose environment or
  region pluvian could not tell, and the report did not mention it. The rule
  is evaluated on such a resource now: a pass where it holds, and
  could-not-evaluate where it would be a violation, with what the rule would
  report. More is read, too: tags given as a reference or a `merge`, the key
  `environment` in any letter case, the names `prod`, `stg`, `dev` and the
  like, and a provider region given by a local or a variable. A provider
  region is kept for each provider, and `pluvian.json` refuses an
  `environment` that is no name of one. Left:
  - **Tags that the call of a module gives as an expression** — OPEN, INFO
    (precision). `tags = merge(local.c, { Name = "db" })` in a `module` block
    is not known in the module, unless the expression writes `environment`
    itself after the names in it: its names are the caller's, and the
    module's scope has other ones (see "Compound module-call arguments in the
    caller's scope" above). A value that is an expression in a map that the
    call writes is not known where pluvian does not work it out, also in a
    module that the module passes the map on to. A tag that such a
    `merge(...)` writes is read one module deep only. And one value that the
    call gives as an expression, used in the module as the value of the tag
    (`environment = var.env`) or as the region of a provider block, is not
    known, where pluvian could know it if it read the expression in the
    caller's scope.
  - **A key that is an expression counts by the text that it starts with** —
    OPEN, INFO (precision). `"${var.k}-owner"` can never be `environment`, and
    is still taken as a key that can be, so the environment is not known
    beside it. A key that starts with other text is not taken so:
    `"kubernetes.io/${var.k}"`.
  - **Only the key `environment` is read** — OPEN, INFO. A project that says
    the environment under `env` or `stage` gets could-not-evaluate, and the
    mapping in `pluvian.json` is the way out. A rule cannot name another key.
  - **The other passes do not look at the scope methods** — OPEN, INFO. A rule
    on outputs, variables, locals, `terraform` blocks or module calls applies
    whatever `.environment()`, `.region()` or `.unlessTrue()` says, as
    `requireResource` does.
- ✅ **The name of a provider configuration was compared as text** — DONE
  (2.9.1; `hcl/provider-names.ts`). A **silent false pass** (pre-existing):
  `provider = aws . west` is `aws.west` to Terraform, and pluvian did not find
  that configuration. So `.providerAlias()` left the resource out, its region
  was not known, and its environment could be that of other default tags. The
  names are written in one form right after parsing: in `provider`, in
  `providers` and in `alias`.
- ✅ **A reference was compared as text** — DONE (2.9.2; `hcl/references.ts`).
  A **silent false pass** (pre-existing): `aws_subnet . a . id`, the same with a
  comment or a line end in it, `resource.aws_subnet.a.id` and
  `(aws_subnet.a.id)` are `aws_subnet.a.id` to Terraform, and the rules that
  follow references did not find the resource. They are written in the plain
  form right after parsing. `tests/integration/reference-forms.test.ts` rewrites
  every fixture in each form and expects the same report.
- ✅ **`aws_security_group_rule` with a list variable for `cidr_blocks` has no
  sources** — DONE (2.5.1, with "All traffic" above). A silent false pass:
  `cidr_blocks = var.cidrs` passed, whatever the variable had. The rule is now
  read as an inline `ingress {}` block is (`mapIngressObj`).
- ✅ **`data "aws_iam_policy_document"` read unknowns as safe** — DONE (2.5.1;
  `policyFromDocument`, `normalize.ts`). A silent false pass, rated HIGH (7c security
  gate round 12): a statement without an `effect` was no `Allow`, and a variable
  in a list was a text. What is left:
  - ✅ **A document with a `count` or a `for_each` is read by what uses it** —
    DONE (2.5.1; `DATA_POLICY_REF`). `x[0].json` and `x[each.key].json` are the
    document as it is made, where what an instance makes is not known. Left,
    OPEN, LOW, could-not-evaluate: `x[*]` in a list of documents (18 uses, all
    in one module of `terraform-aws-iam`), an instance behind a conditional
    (`var.attach ? x[0].json : ""`, 15 uses), and `try(x[0].json, "")`.
  - ✅ **`not_principals` and `NotPrincipal` with `Allow` pass** — DONE (2.5.1;
    `notPrincipals` in `PolicyStatement`, `letsInAllBut`). `denyPublicPrincipal`
    flags an `Allow` with one, unless its list has `*` for everyone (by itself
    or of `AWS`), which leaves no one. Could-not-evaluate: one that may hold `*`
    (`[var.x]`), a `*` of another type, a type AWS does not have (`*`, `aws`)
    or one not known (`{ (var.t) = … }` too), a text by itself other than `*`,
    and an empty list. Left, OPEN, INFO: `" * "` under a type counts as a
    principal, as in `Principal` (by itself, it is not known); AWS takes no
    such principal, as far as is known.
  - ✅ **A `Principal` text by itself in a document made of others** — DONE
    (2.5.2; `principalsIn` and `policyFromText`'s `reread`, `normalize.ts`). A
    silent false pass (pre-existing; security gate, round 2 of the
    `NotPrincipal` fix). The provider reads any text by itself as `*`
    (`UnmarshalJSON` of the principal set, `policy_model.go`), so a source or
    override document with `Principal = "arn:…"` is public; pluvian read it as
    that ARN, and `denyPublicPrincipal` passed. It is `*` now in the four
    arguments of a document made of others. Written straight into a resource's
    policy, where AWS's grammar has only `*` by itself, any other text is
    could-not-evaluate, and so is one in a module's output, which pluvian reads
    before it knows that a document is made of it. (`requireSslOnlyPolicy`
    reads no principal: see the item on a `Deny` that denies only a part.)
    Left, OPEN, INFO: a `NotPrincipal` text by itself stays could-not-evaluate
    in a document made of others, where the provider makes it `*`, which leaves
    no one.
  - ✅ **No rule reads `assume_role_policy`** — DONE (2.5.2; `rolePolicy`,
    `normalize.ts`). A silent false pass: a rule on `aws_iam_role` with
    `denyPublicPrincipal` passed whatever its trust policy said, although a
    comment in `vocabulary/aws.ts` says it can be governed, and the same was so
    for its `inline_policy` blocks. The three policy rules now read the trust
    policy and each `inline_policy` (written or `dynamic`) as one list of
    statements; one that is not known is a statement that may be anything, and
    one of a block that may not be there may not be. Left, OPEN, LOW,
    could-not-evaluate: a `dynamic "inline_policy"` with a known `for_each`,
    whose values are not put into a `jsonencode` there; and a trust policy that
    the caller of a module gives (`var.trust`), as for a resource's `policy`.
  - ✅ **`iam-role-no-inline-policy` does not see `inline_policy` blocks** — DONE
    (2.5.2; `ownChildrenOf`, `normalize.ts`, and `ownChild`, `evaluate.ts`). A
    silent false pass in `coreSecurity` (`Warn`): the rule is
    `denyIfAssociated(IamRolePolicy, Role)`, which found an `aws_iam_role_policy`
    that names the role and passed a role whose inline policies are its own
    `inline_policy` blocks. A role's block with a name and a policy is now such
    a child (`NormalizedResource.ownChildren`), for `mustHaveAssociated` too.
    One in a `dynamic` block whose `for_each` is not known, or whose name or
    policy may be `null` or `""` (a variable or local that is `null`, an
    element, a conditional, `try`, `lookup`, `one`), is could-not-evaluate;
    `inline_policy {}`, and one without a name or a policy, of which the
    provider makes no policy, are none.
  - **`coreSecurity`'s `denyIamWildcard` does not read a role's `inline_policy`**
    — OPEN, a **silent false pass** in `coreSecurity` (found with the item
    above). "IAM policies must not grant Action `*`" is on `aws_iam_policy`,
    `aws_iam_role_policy` and `aws_iam_user_policy`; an `inline_policy` of an
    `aws_iam_role` that grants `*` passes it. Since 2.5.2 the rule can read it
    on `aws_iam_role` (the trust policy and each `inline_policy`). Fix: add
    `aws_iam_role` to the rule, after a dogfood run for what its trust policies
    add.
  - ✅ **`access_policies` of an `aws_opensearch_domain` is not read** — DONE
    (2.5.2; `POLICY_ARGUMENT`, `normalize.ts`). A silent false pass
    (pre-existing): the policy rules read an argument named `policy`, or those
    of a role, and passed a domain whose `access_policies` lets everyone in.
    They read the IAM policy of the six types in the vocabulary that have it
    under another name, as the provider's documentation of each has it:
    `access_policies` of `aws_opensearch_domain` and
    `aws_opensearch_domain_policy`, `access_policy` of
    `aws_cloudwatch_log_destination_policy`, and `policy_document` of
    `aws_cloudwatch_log_resource_policy` and the two
    `aws_codeartifact_*_permissions_policy`. Not the `policy_document` of an
    `aws_cloudwatch_log_account_policy` or an
    `aws_cloudwatch_log_data_protection_policy`, which is no IAM policy, nor
    the `content` of an `aws_organizations_policy`, which is no grant (see
    DECISIONS). A type with such an argument that joins the vocabulary, such as
    `aws_elasticsearch_domain` or `aws_glacier_vault`, goes in
    `POLICY_ARGUMENT` too.
  - **A `policy` of another grammar is read as an IAM policy** — OPEN, LOW
    (pre-existing; gates of the item above). One that is a list (an OpenSearch
    Serverless access or network policy) is could-not-evaluate. One without a
    `Statement` (an OpenSearch Serverless encryption or lifecycle policy, an
    `aws_ecr_lifecycle_policy`) has no statement: it passes
    `denyPublicPrincipal` and `denyIamWildcard`, which is right, as it grants
    nothing to a principal, and fails `requireSslOnlyPolicy`, a false violation
    where a rule of the user's own puts it (no preset does). No condition reads
    a network policy's `AllowFromPublic`, and the policy rules find no policy,
    and pass, on a type that grants access without one (`aws_lambda_permission`
    with `principal = "*"`). Fix: could-not-evaluate for the three rules on a
    type whose `policy` is of another grammar.
  - **`requireSslOnlyPolicy` takes a `Deny` that denies only a part** — OPEN, a
    **silent false pass** (pre-existing). A `Deny` of HTTP passes the rule when it
    names only one action (`s3:GetObject`), only one principal, has a
    `NotPrincipal` (now in `PolicyStatement.notPrincipals`), or has a second
    condition that may never hold. Fix: ask for `*` or `s3:*` and the principal
    `*`, and for no other condition, or say could-not-evaluate.
  - **A document with `count = 0` is judged** — OPEN, a false violation
    (pre-existing). A rule on `DataResource.AwsIamPolicyDocument` reads a document
    that Terraform does not make. Fix: as for resources with `count = 0`.
  - **Could-not-evaluate where the answer could be known** — OPEN, LOW.
    `compact(…)`, `format(…)`, `formatlist(…)`, `sort(…)`, `distinct(…)`, a
    `for`, `try(…, null)`, a conditional with two known lists; an ARN that a
    module puts out (`[module.role.arn]`); a nested block in a `dynamic` one that
    names its element (`identifiers = statement.value.who`); and a policy in JSON
    or `jsonencode` with a `${…}` in a text, as in the common
    `"arn:aws:s3:::b/$${aws:username}/*"`: all of it is could-not-evaluate, not
    only that text.
- **A conditional `count` is not evaluated** — OPEN, a false violation
  (pre-existing on `main`; seen in the 7c quality gate round 12). `count =
  var.create ? 1 : 0` with `create = false` is followed once, so a module's
  disabled resource is checked as if it existed. Fix: evaluate the
  conditional in `countNumber` (`tryEvalTernary`).
- ✅ **`denyIfReachableAttr` never matches a number value** — DONE in 2.10.0
  (`toAttr`, `src/engine/graph.ts`). A silent false pass (7c quality gate round
  12): the builder takes `(string | number)[]`, but `7` never equalled `"7"`. Both
  are compared as text now, and a target attribute that is not known
  (`key_manager = var.km`), which passed too, is could-not-evaluate. What is left:
  - **Two resources that name the same module in an attribute without a type are
    linked** — OPEN, LOW, a false violation (found by the 2.10.0 quality gate).
    `description = module.label.id` on a key and `bucket = module.label.id` on a bucket
    link the two. The same link is right where both name `module.bucket.id`. Until
    2.10.0 `terraform.workspace`, `path.module` and `each.value` linked two resources as
    well (`NO_THING`, `src/engine/graph.ts`). Fix: follow the output into the module.
  - **The text of a bool is not converted** — OPEN, LOW. `enable_key_rotation =
    "0"` does not match `'false'`. Fix: read bool text as the bool (`textOf`).
  - ✅ **The `data-protection` preset's `no-aws-managed-kms` rule may never fire** —
    DONE in 2.10.0: the rule is removed. It checked `key_manager`, which only the data
    source `aws_kms_key` has. All it could say was could-not-evaluate. To ask for a key
    of the project, the vocabulary needs a name for
    `rule.apply_server_side_encryption_by_default.kms_master_key_id`, which it has not:
    `AwsAttribute.KmsMasterKeyId` is an attribute at the top of a resource.
- **`denyEgress` does not read `aws_security_group_rule` with `type =
  "egress"`** — OPEN, INFO (pre-existing; 7c quality gate round 12; no
  preset uses `denyEgress`). Fix: route such a rule to egress.
- **A lowercase listener `protocol` is not plaintext** — OPEN, to confirm
  (pre-existing; 7c security gate round 11). `protocol = "http"` passes
  `denyPlaintextListener`, which matches `HTTP`/`TCP` as written. Fix, if
  the AWS provider accepts it (its validation may be case-insensitive):
  compare upper-cased.
- **An ALB listener with no `protocol` passes `denyPlaintextListener`** —
  OPEN, a possible **silent false pass**, MEDIUM, to confirm (pre-existing;
  7c gates round 14). The AWS provider documents `HTTP` as the default
  `protocol` of an Application Load Balancer listener, so an
  `aws_lb_listener` with `port = 80` and no `protocol` (or `protocol =
  null`) is plaintext, and passes. A Gateway Load Balancer's listener takes
  no protocol, so absent cannot simply be a violation. No preset uses the
  check; the `ai-generated` example spec does. Fix: read the listener's load
  balancer through the graph (`load_balancer_arn` → `aws_lb`, whose
  `load_balancer_type` defaults to `application`): absent on an ALB is
  `HTTP`; on a load balancer pluvian cannot read, could-not-evaluate.
- **A redirect that stays on HTTP exempts a plaintext listener** — OPEN,
  LOW (pre-existing; 7c security gate round 14). `denyPlaintextListener`
  passes a listener whose default actions all redirect, but a redirect's
  `protocol` defaults to `#{protocol}` (the incoming one), so `protocol =
  "HTTP"` redirecting to another host over HTTP passes. Fix: exempt only a
  redirect whose `protocol` is `"HTTPS"`.
- **A full splat in parentheses, then an index** — OPEN, INFO (pre-existing;
  7c gates round 15). `bucket = (aws_s3_bucket.b[*].id)[0]` names no
  resource pluvian reads (the ref is not right after `${`), so every
  instance is a violation — a false one on `b[0]`. `b[*].id[0]` passes as
  the whole resource, but Terraform refuses it (a full splat applies the
  index to each string id). Fix: read the parenthesized form as `b[0]`.
- **`lifecycle { ignore_changes = all }` is could-not-evaluate** — OPEN,
  INFO (pre-existing; 7c quality gate round 14). It hides drift on every
  attribute, so `denyIgnoreChanges` could flag it. Fix: read `all` as
  naming every attribute.
- ✅ **cis-gcp passes a Cloud SQL instance with no `ip_configuration`** —
  **DONE** in 2.5.6 (a **silent false pass** in a shipped preset up to 2.5.5,
  see the CHANGELOG; 7c security gate round 11). The preset's rule "Cloud SQL
  instances must not have a public IPv4 address" (`rule-6`) was
  `denyWhenTrue(Ipv4Enabled)`, under which an absent attribute passes, and the
  Google provider's default is `true`. It is
  `mustBeFalse` now, as in the `ai-generated` example spec. An instance made
  with `clone` or `point_in_time_restore_context` and no `ip_configuration`
  can take the setting from its source, so it is could-not-evaluate
  (`src/engine/copies.ts`). And so is `ipv4_enabled = false` in a `dynamic`
  block that may not be there, since 2.11.0.
- **A Cloud SQL clone that leaves out `ssl_mode` is a violation** — OPEN, LOW,
  a possible **false violation** (pre-existing). cis-gcp's "Cloud SQL instances
  must require SSL" flags a clone or a point-in-time restore with no
  `ip_configuration`, though it can have its source's `ssl_mode`. Fix: an entry for
  `SslMode` in `src/engine/copies.ts`, read by `mustBeOneOf` too.
- **A `dynamic "clone"` that is surely not there can make an instance
  could-not-evaluate** — OPEN, LOW, precision. With `for_each = var.source ==
  null ? [] : [var.source]` and no source, a public instance is
  could-not-evaluate, not a violation: a `null` counts as not known (`holds`,
  `normalize.ts`). Since 2.11.0 pluvian can say that there is surely no element
  (`givesSome`). Fix: a `holds` that accepts a `null` that is certain.
- ✅ **An override file does not change a variable's type** — DONE in 2.11.0
  (`declaredVariables`, `variables.ts`; 7c security gate round 11). What an override
  file says of a variable, its type or its default, replaces what the other files
  say.
- **A module `for_each` does not evaluate its keys** — OPEN, precision
  (7c quality gate round 11). A resource's keys go through `evaluatedKeys`
  (round 9), a module call's do not: two keys that evaluate alike are two
  module instances, so findings repeat, and a template key shows as written
  in the trace. Fix: expand module instances through `evaluatedKeys`.
- **A key pluvian cannot evaluate may equal a known key** — OPEN, a
  **silent false pass**, unlikely (pre-existing; 7c test gate round 11).
  Each element of a `for_each` keeps its value as certain even when its key
  is unknown. An SSE configuration over `{ "${var.p}" = "x", b = "y" }` with
  `bucket = aws_s3_bucket.this[each.value].id` passes both `this["x"]` and
  `this["y"]`, but if `var.p` is `"b"` Terraform makes one configuration,
  and one bucket has none. (The other direction is a false violation: with
  `"HTTPS"` and `"HTTP"` values, the unknown key is flagged, while the same
  map with the key known is could-not-evaluate.) Fix: when a key is
  unknown, treat every element's value as one of the candidates, not as a
  certain instance.
- **One unknown element makes every instance of a set key-less** — OPEN,
  precision (7c quality gate round 11). `for_each = toset(["a", var.x])`
  has the instance `"a"` whatever `var.x` is, but pluvian marks all
  instances `instancesUnknown`, so `aws_iam_user.u[each.key]` is
  could-not-evaluate for `u["a"]` too. Fix: keep the known elements' keys.
- **A number key beyond what a double holds** — precision only, by design (7c
  security gate round 11). hcl2json gives a number as a JSON double, so
  `12345678901234567890` or `0.0000001` reaches pluvian already rounded or
  printed in exponent form. pluvian reads a number's text only up to 15
  significant digits — a 16-digit integer is not read either, though a double
  holds it — so a value compared as text from one is could-not-evaluate
  (`main` flagged some by chance). Where such a number is written into text,
  the text keeps JavaScript's spelling, as on `main` (LOW): a template
  (`"p-${var.big}"` with `1e21` is `"p-1e+21"`, so `denyValue` on Terraform's
  `"p-1000000000000000000000"` passes), a `for_each` key (`evaluatedKey`,
  `expandForEach`), and a module argument (`call-args.ts` `asText`,
  `keyText`). Leaving it unknown instead hid a constant from `denyLiteral`
  wherever it flowed on — a module argument, a local, an enclosing template
  (7c gates rounds 14–16); a fix needs a value that is a literal for
  `denyLiteral` and textless for the text checks, and survives those paths. A
  `string` variable holding such a number keeps the number, and a `number`
  variable holding number text pluvian cannot read exactly
  (`"4111111111111111"`, `"+1"`, `"1e21"`) keeps the text, both as on `main`.
  A conditional comparing such a variable took the branch Terraform does not
  take (`main` too; quality gate rounds 16–17): for the `string` variable,
  `var.pin == "4111111111111111"` compared a number with text, and Terraform's
  `==` converts neither side. Rounds 18–20 refused such comparisons — by the
  variable's declared type, then by the value — but a refusal is not neutral:
  `denyLiteral` passes a conditional it cannot decide when its other branch is
  a reference, and the by-value record also refused the same text in variables
  no type converted (7c gates round 21). Since round 22 the comparison is
  Terraform's (`equalsAsTerraform`, `normalize.ts`): the declared type that
  converted a value goes with it by name — a local naming it, a module
  variable bound to it (`carryConversion`), `each.value` of a typed collection
  or of `toset`/`tolist` over one, and since round 23 a conditional whose
  branches unify to it (`conditionalType`: nested conditionals, functions by
  their return type, operators, list elements, `each.value`) — so the
  number's text equals no number and no text but Terraform's own spelling of
  it, and number text equals a number exactly (`sameDecimal`). Number text a
  `number` type kept as written is the text Terraform writes for it where it
  becomes text — a `string` variable, a conditional beside text, a template
  splice (`decimalText`: `"+5"` is `"5"`; round 23 for the template); text
  written as a string stays as written. Round 22 refused any argument that
  named a variable and held digits, a silent pass for versions, CIDRs and
  card numbers under `denyLiteral` (7c gates round 22, F1); round 23 counted
  any declared type on the way as a conversion, which did the same through a
  `string`, `any` or `set(string)` variable, an object's text field and a
  map's keys (round 24, security F2 / quality F1). Since round 24
  pluvian refuses only: a number it cannot write beside canonical text equal
  to it; a value converted twice that it cannot write; a number, bool or
  number text a conditional chose beside a branch whose type pluvian cannot
  tell, for a module variable with no type of its own (a `string` or `number`
  one converts it either way) — in the call, held by a local, or the call's
  own `for_each` element (`argumentRoute`); number text, or a number it cannot
  write, that a conversion on the way kept as written (`Carried.kept`,
  `mayDiffer`) where its type does not go with it (text built from it; a
  `number` field of a typed `for_each` read whole compares as its number,
  `"+5" == 5`, since round 24's `collectionRef`); number text pluvian cannot
  write when that branch is chosen
  beside text (`1e1000`, `-0`); and a number literal no double holds exactly.
  Kept number text pluvian cannot write, spliced into a template, stays as
  written (`"x-${var.n}"` is `"x-1e21"`, Terraform writes its digits): a
  constant still, but a module comparing it with Terraform's exact text
  takes the other branch (round 24; the comparison is far-fetched, the
  constant is not). Kept text is not traced through a module variable with no
  type bound to a value built from it (`x = [var.n]`): only a typed variable,
  or one bound to a typed value, records it.
  Precision lost before pluvian
  reads the value is not seen either: hcl2json parses `default =
  5.0000000000000001` to `5` (a `string` variable then holds `"5"`; `main` got
  that case right only by chance, security gate round 19, c12), and a literal
  it cannot hold exactly (`== 80.0000000000000001`) is refused since round 19.
  A text check reads the text as written: a `number` variable holding `"+22"`
  passes `denyValue(…, ["22"])` (`main` too; test gate round 17). So does
  the element of a typed `map(number)` holding `"+22"` that a module call
  splices in as `each.value` beside text or into a template — the call reads
  the element as written (`main` too; test gate round 23, E01, L28, T04) —
  and a kept number reached through a local holding a conditional
  (`"p${local.c}"` with `local.c = var.f ? var.n : …` is `"p+5"`; quality
  gate round 23, y04).
  `toset(["HTTP", "${"HTTP"}"])` is could-not-evaluate too (the template
  element is not evaluated).
- **After a parser stack overflow the WASM runtime is unusable** — OPEN,
  LOW (pre-existing; 7c security gate round 11). A `type` nested ~30 000
  deep makes hcl2json throw `Maximum call stack size exceeded`; the CLI
  reports `ParseFailed` and exits 2. A later parse in the same process can
  then abort with a Go runtime error (`fatal error: malloc deadlock`), which
  matters to an in-process embedder (the VS Code extension parses on every
  save). Fix: reload the module after a stack overflow, or parse in a
  worker. Round 25 (security gate, LOW-2): 2000 nested parentheses are
  enough, and the later parse's crash leaves the check's promise unsettled
  (a hang, not an error). The gate corpus has one such case, which runs last
  since 2.11.0 (`TOO_DEEP`, `corpus-lib.ts`): with one small change to the engine,
  each run stopped there. Which install crashes moves between the branch
  and `main` (both hcl2json 0.21.0): it depends on the stack, not on
  pluvian's code.
- **`mustBeSet` counts a conditional that chooses `null` as set; other
  checks read it as unknown** — OPEN,
  MEDIUM (pre-existing on `main`; 7c quality gate round 18).
  `kms_key_id = var.encrypt ? aws_kms_key.k.arn : null` with
  `var.encrypt = false` leaves a CloudTrail's key unset in Terraform, but
  `evalMustBeSet` counts any attribute present — an unresolved one
  included — as set, so `mustBeSet(KmsKeyId)` passes. `denyLiteral` reads
  the chosen `null` as unset since round 18; `mustBeSet` does not. The same with
  a `null` in an element of a `dynamic` block, where pluvian does not know the
  elements (`var.x ? [{ v = null }] : []`) and another block has the argument. And
  the other way round, a map that is written out (`tags_all = { a = 1 }`) counts as
  left out: a false violation. Fix: read
  a value that resolves to `null` as unset (as `collect` skips a literal
  `null`), with the `-var-file` caveat a variable holding `null` already has:
  the default that picks `null` may be overridden. `mustBeTrue` /
  `mustBeFalse` read a chosen `null` — bare or `"${null}"` — as unknown
  (could-not-evaluate), where Terraform leaves the attribute unset and the
  provider's default applies: `storage_encrypted` is then false, a violation
  `main` flagged for `"${null}"` (quality gate round 20, n14 and
  `n-mbt-chosen-*`; a bare `null` is could-not-evaluate on `main` too). The
  same fix reads it as unset.
- **hcl2json is quadratic on a string full of `$${` / `%%{`** — OPEN, INFO
  (upstream; 7c security gate round 18). A string of 100 000 such escapes
  takes about 200 s inside hcl2json's parse, on `main` too. Availability
  only: a CI step or the VS Code extension stalls on such a file. Fix: a
  size cap or a timeout per file before the parse, or a report upstream.
- **A large chosen branch in a module called many times is slower** —
  OPEN, INFO (7c security gate round 18). A chosen branch of 50 000
  escapes in a module called 200 times takes 1.5 s against 0.25 s on
  `main`, and the gate measured 9–14 s against 2.4 s on a larger case. The
  cause is not yet profiled. (Round 19 fixed a separate cost: a nested
  quoted operand was read twice a level, up to 2^8 times — a 300-resource
  file took 24.5 s, now 1.2 s, against 0.06 s on `main`.)
- **An operand nested deeper than pluvian follows is could-not-evaluate** —
  precision only, by design (7c round 18, found verifying it).
  `operandCandidates` follows eight levels — a conditional, a `"${…}"`, a
  list item each take one, and a conditional whose condition is unknown
  one more — and what lies deeper is unread (`Candidates.unread`), so
  `denyLiteral` reports could-not-evaluate: a constant written
  `"${"${ … "x" … }"}"` eight deep, where `main` flagged it, and a chain of
  nine `else`-`if` conditionals over variables, where `main` passed it
  (quality gate round 19, e03). Before, it read as `open`, like a `var`, and
  the constant passed. Likewise a quoted operand `quotedTemplate` will not
  read — text ending in the `$` of the `${…}` after it, which hcl2json
  writes ambiguously (`"$${"a"}"`) — is unread since round 19, where
  `main` flagged the constant.
- **A list argument holding text with `$` or `%` is not settled** — OPEN,
  precision (7c gates round 19). A list a function builds may hold an item
  still as written (`concat(local.r, [])` keeps `${var.a}`, next to items
  already decoded), so `call-args.ts` `storedLiteral` cannot tell text from
  a template, and passes the call text on unevaluated (could-not-evaluate,
  as on `main`); round 18 escaped every item, and a live CIDR became text
  (SSH open to the world passed). A list of escaped text
  (`concat(["a$${x}"], [])`) passed into a module is therefore unknown
  there, as on `main`. So is a list of text with a `$` or `%` and no
  `${` or `%{` (`toset(["Sup3r$ecret"])`, `tolist(["50%off"])`), which
  reads the same either way: `denyLiteral` passes its hardcoded password in
  the module (`main` too; security gate round 20, R2, e01–e02). Fix: have the
  list functions return their items decoded, or unknown, never mixed; then
  settle an item with no `${` or `%{`, once a module splicing one that
  ends in `$` or `%` before a `{` refuses it, as it does a scalar.
- **Any backslash escape in a `toset([…])` element makes the whole
  `for_each` unknown** — OPEN, a **silent false pass**, worse than `main`
  (from an earlier 7c round; security gate round 19, f01–f07, a35).
  `parseHclScalar` reads only a quoted element without a backslash, so
  `for_each = toset(["hunter2", "hunt\ter2"])` is an unknown collection, and
  `denyLiteral` on `each.value` passes every instance — `main` took the
  source text and flagged them. Fix: decode the element's escapes
  (`quotedTemplate`), but only with the next item fixed, or the decoded
  `${` is bound raw as `each.value`.
- **Decoded text bound raw as `each.value`** — OPEN, MEDIUM (pre-existing,
  `main` too; security gate round 19, a30–a34). `parseHclScalar` decodes
  `$${` in a `toset`/`concat` literal, and the element is bound raw, where
  `"hunter2$${var.p}"` reads as a live `${var.p}`: `denyLiteral` passes.
  Fix: bind decoded text with `asTemplateText`, once every source of an
  element says whether it is decoded.
- **hcl2json folds a constant into text without escaping it** — OPEN,
  MEDIUM (upstream, `main` too; security gate round 19, a20–a24).
  `"hunter2${"$"}{var.p}"` written alone comes out of hcl2json as
  `hunter2${var.p}`, a live reference to pluvian, so `denyLiteral` passes
  where Terraform holds the literal text. The opposite direction is in
  "Template directives and escapes". And `"\u0024${var.pw}"` written alone
  comes out as `$${var.pw}`, an escape, so pluvian reads the literal text
  `${var.pw}` where Terraform splices the password after a `$`: `denyLiteral`
  flags it, where `main` passed (7c gates round 20, a02). Fix: none in
  pluvian short of reading the source; report upstream.
- **Smaller pre-existing gaps the round-19 security gate recorded** — OPEN,
  LOW (`main` too): a `null` module argument to a `nullable = false`
  variable takes the variable's default in Terraform, which pluvian does not
  model (n09, n11); escaped text as a nested module's `for_each` key stays
  unknown (`keyText` refuses `${`, g-esc-nested-fe-key); a constant pluvian
  reads only as candidates (a comment in a stripped sequence) does not
  travel into a module argument (d08). A module whose `for_each` is
  `toset(local.cidrs)` over references names its instance
  `m[${var.admin_cidr}]`, where Terraform's key is `0.0.0.0/0` — the
  verdict is right (security gate round 20, a07–a08).
- ✅ **A spec attribute that is `undefined` passes `denyLiteral` silently** —
  DONE in 2.5.8 (outside 7c, found by the 7c quality gate round 20). jiti
  strips the spec's types without checking them, so a misspelled enum member
  (`AwsAttribute.Pasword`) loaded as `undefined`, and `denyLiteral(undefined)`
  passed every resource; `mustBeTrue(undefined)` flagged instead. Other
  conditions passed or flagged too (the 2.5.8 CHANGELOG has each). The builder
  now checks the arguments of each of its methods
  (`packages/cli/src/spec/arguments.ts`), and `validate()` refuses the rule as
  an invalid spec (exit code 2). What it refuses is in
  `docs/user/reference/dsl.md`. A name that is not in the vocabulary is still
  taken as it is, as a spec may name a type that pluvian does not know.
- ✅ **Other mistakes in a spec load without a word** — DONE in 2.7.2 (left over
  from the item above; `src/spec/arguments.ts`, `rule.ts` and `load.ts`). A
  setting or a target given twice kept the last one only, so
  `.resource(A).resource(B)` did not check `A`. A spec with no rules passed
  everything. A port such as 70000 found only rules for all traffic. The word
  `undefined` was not seen next to a letter or a digit in a name, nor in a
  compared value. All of these are exit code 2 now, and an entry of `spec` that
  is not a rule is named instead of ending in a `TypeError`. A typo in plain
  text still loads, as above.
- ✅ **A typo and a variable without a value had the same message** — DONE in
  2.8.0 (`src/hcl/why-unknown.ts`). `xdfdw.admin_cidr` and an unset
  `var.admin_cidr` both gave "ingress port or cidr is an unresolved reference",
  so a misspelled name that switches a rule off looked like an honest gap. A
  line below it now names what is missing, and why. What is left:
  - **IAM policies have no such line** — OPEN, LOW. In the dogfood, they are
    most of the findings without one that are not about a module. Their parts
    (`PolicyText`, `src/hcl/model.ts`) do not say why they are not known, and
    neither do the members and roles of a Google Cloud IAM binding. Fix: carry
    `because` with those values too.
  - ✅ **The rules on what a resource can reach have no such line** — DONE in
    2.10.0 (`because` of `ReachResult`, `src/engine/graph.ts`).
    `.denyIfReachable()`, `.denyIfSharedWith()` and `.denyIfReachableAttr()`
    said that they could not be evaluated, but not which value is not known.
  - **In a module, most lines say only that a value is not known** — OPEN, LOW.
    The text can be the caller's, so "is not declared" is never said there. Fix:
    the same as for "Compound module-call arguments in the caller's scope".
- ✅ **A rule could not fail the check when it was not evaluated** — DONE in
  2.8.0 (`.onCouldNotEvaluate()`, `src/spec/rule.ts`; `record` in
  `src/engine/evaluate.ts`). A variable without a value took the rule off a
  resource, and the build passed. A rule now says whether that blocks or asks for
  approval; without it, nothing changes. What is left:
  - **A preset's rule is named by its place in the spec** — OPEN, LOW. This
    finding shows the rule's id and not its message, and 102 of the 144 preset
    rules have no id of their own. Fix: give them one, or show the message too.
- **A value of an object, tuple or `any` type is compared as written** — OPEN,
  MEDIUM (pre-existing on `main`; 7c gates round 21, a01–a17). pluvian applies
  a declared type's conversion for `string`, `number`, `bool` and a list, set
  or map of one. An object's or tuple's fields, an `optional(…)` default and
  the unification `any` applies (`map(any)` of `22` and `"x"` is a map of
  text) are not modelled, so with `for_each = var.svcs` over `map(object({
  port = number }))` holding `port = "22"`, `each.value.port == 22` compares
  text with a number: the branch Terraform does not take, a silent pass on one
  resource. The converse too: `object({ a = string })` holding `5`, iterated,
  gives `each.value == "5"` false where Terraform holds "5" (7c round 24,
  found verifying the mutants). A module's `for_each` over an object read
  every element with no type, and each verdict came out the other way
  round (`object({ a = number, b = string })` holding `{ a = "22", b = 22
  }`); since round 24's gates (S2) each element has its attribute's type,
  as Terraform converts it (a resource's own condition on `each.value` is
  not decided: could-not-evaluate). Number text pluvian cannot read as Terraform
  writes it (`"+1"`,
  a 17-digit number), passed on as a field of such a `for_each` to a module
  variable with no type, is refused there since round 22; text a double
  reads exactly (`"22"`) is not. Since round 24 the declared type is read
  whole (`type-tree.ts`) to TYPE a part (`var.cfg.port`, `var.t[0]`,
  `each.value.port`: a conditional beside it unifies by the declared type,
  and number text an object's number field holds is refused, not compared),
  but the value is still held as written, and a part of a variable is never
  resolved (a conditional that chooses `var.cfg.port` stays unknown, as on
  `main`). Fix: model object and tuple field types, `optional` defaults and
  `any` unification in `asDeclared`, and resolve a variable's parts.
- **hcl2json loses a template's type at the top level** — OPEN, MEDIUM
  (upstream, `main` too; 7c gates round 21, n01–n02, j01–j06). `p = "${~
  var.port ~} "` is text in Terraform — a template with a literal part, even
  one a strip marker removes — but hcl2json hands pluvian `${var.port}`, the
  number, so `local.p == 22` takes the branch Terraform does not. Inside a
  conditional the source text survives, and pluvian types it (round 21). Fix:
  none in pluvian short of reading the source; report upstream.
- **`denyPlaintextLocalSecret` and `denyPlaintextEnvSecrets` pass a
  conditional that picks a literal** — OPEN, MEDIUM (pre-existing on `main`;
  7c gates round 21, l-K1–l-K6, z01). `local.db_password = var.acct != "" ?
  "SuperSecret123" : var.db_password` holds the literal when the comparison
  picks it, and `denyLiteral` reads the chosen branch, but these two checks
  pass. Fix: read a local's or an environment value's chosen branch as
  `denyLiteral` does.
- **`denyLiteral` passes a conditional it cannot decide when the other branch
  is a reference** — **not fixed on `main`; fixed only on the archive tag (7c gate round 24, the user's decision)**, was MEDIUM (7c gates round 21, l03, l90). **As built on the archive tag:** a
  conditional pluvian cannot decide, one of whose operands is written in the
  file — text, a number, a heredoc of text, a template of constants, a list
  holding one, nested or spliced into a template whose every other splice
  may be a constant too — is could-not-evaluate ("a conditional pluvian
  cannot decide, one of whose branches is hardcoded"; `Candidates.constant`).
  Since the gates of round 24 (the user's decisions), so is a branch that
  names a value written in the file — a variable's default, a local, the
  `for_each` element, `count.index` — read for each instance
  (`var.pw != "" ? var.pw : local.fallback`; `heldOperand`), also as a
  module argument, where the caller reads it (`ImportTable.constant`); and
  a module argument or `dynamic` content naming `each.*`, `count.index` or
  the iterator that does not settle is the unknown that may be a constant
  when an operand is one (`MAYBE_CONSTANT_VALUE`), never the plain unknown,
  which reads as a reference. Round 25 (all three gates): those branches
  were read for what they hold only for a keyed call and a resource; an
  unkeyed call (a `for_each` pluvian cannot resolve), a module's `count`
  and `dynamic` content read them as text alone, so `password =
  each.value.password != null ? each.value.password :
  local.default_password` over `var.dbs` passed. They are read where
  they are written now, and a template whose one splice may be a constant
  may be one (`"pre-${local.m}"`). Both branches constants (`var.c ?
  local.a : local.b`) is a violation at the root; passed into a module it
  is could-not-evaluate (the module receives the unknown, not the branches).
  `null` beside a reference still passes (the RDS module idiom). This changes
  verdicts on configurations `main` passes: of the 850 cases from the gates
  of rounds 22–23, 77 moved from a pass to could-not-evaluate (and one, a
  literal condition, to a violation — below). Still a pass, OPEN: the same
  choice written as a `%{if}` directive
  (`"%{if var.c}S3cret%{else}${var.pw}%{endif}"`, which hcl2json also makes
  of `"x-${var.c ? "S3cret" : var.pw}"`) — its candidates are always open,
  never read for a constant; nearly every directive writes some text, so
  reading one for a constant needs its branches, not its text. hcl2json
  writes every templated map key so too: `{ "${var.c ? var.x : "S3cret"}" =
  1 }` passed into a module and used as a call's `for_each` passes as
  `each.key` (7c gates round 26, `main` too). A directive with no live `${`
  (text whichever branch runs) may be a constant since round 26, as a key
  too — `"${var.c ? each.key : "S3cret"}"` was the plain unknown at the next
  call. What follows
  is the case as it was found. `password = var.acct != "" ? "SuperSecret123" :
  var.db_password` with `var.acct` unset, or with a comparison pluvian refuses
  (a 16-digit number beside its text), is a hardcoded password whenever the
  condition holds; `denyLiteral` reads the reference branch as "not a literal"
  and passes, so every refused comparison is a pass here. Fix: report such a
  conditional as could-not-evaluate (a literal is possible) — it changes
  verdicts on configurations `main` passes. Since 7c (rounds 21–24) this is
  where most of the archive tag's remaining "worse than `main`" cases land: `main`
  never typed a conditional's branches, so it compared a number chosen beside
  a branch of any type as a number; the archive tag refuses that where the other branch
  is a type pluvian cannot tell — a resource, data source or module output
  attribute, `try`, `coalesce`, `lookup`, `one`, `element`, `jsondecode`, a
  splat, a dynamic index, `templatefile`, a conditional nested deeper than
  pluvian types (16 levels: perf case p4, 3000 instances) — and a module
  comparing it then passes `denyLiteral` (security gate round 23, a01–a20,
  c37; quality T t02–t09, t40, p4; test L11, L27). Typing those (the next item) shrinks the
  list; only this policy change closes it. (Since round 24 these are
  could-not-evaluate, above.)
- **Type more of what a branch computes** — DEFERRED past 2.5.0 (the user's
  decision, 7c round 24); precision only since the policy above — a
  conditional beside one is could-not-evaluate, never a pass (7c quality
  gate round 23, F2). The type of `lookup(m, k, d)` (the map's element type,
  or the default's for an empty one), `try`/`coalesce` (their arguments'
  unified type), `element`/`one` (the collection's element type), a resource
  or data source attribute (the provider schema's), a module output, a splat
  and a dynamic index are not computed, so a conditional beside one is
  refused (the item above). Nor is a `for_each` element written as a
  reference typed by what it names (`for_each = { k = var.m }`, `m` a
  `number` holding `"+5"`: `each.value == 5` is refused; round 24). Each is a model of Terraform's own typing to
  keep in step with it; the attribute types need provider schemas.
- **A conditional on a literal condition is not evaluated** — **not fixed on `main`; fixed only on the archive tag (7c gate round 24)**, was a **silent false pass** (pre-existing on
  `main`; found in 7c round 23).
  `password = true ? "hunter2" : var.pw`, `false ? var.pw : "hunter2"` and
  `(true) ? …` passed `denyLiteral`: `tryEvalTernary` decided a condition that
  is a comparison or a bool reference, never the literal `true` or `false`,
  and an undecided conditional beside a reference passed (the item above).
  **As built on the archive tag:** a literal `true` or `false` condition picks its branch, and
  a condition in parentheses is read inside them (`(var.prod) ? …`,
  `(var.env == "a") ? …` are decided too).
- **`denyLiteral` does not flag a function of constants** — OPEN, **2.6.0**
  (the user's decision, 2026-12-07; was step 7d, decided in 7c gate round 24,
  F5; pre-existing on `main`; rated HIGH while it was a silent pass). **Since
  2.5.0's `denyLiteral` flip (step 8b) every case below is
  could-not-evaluate, no longer a pass** (each checked 2026-12-09 with the
  built 2.5.0 CLI): the literal is shown as a gap, not caught. Its narrow
  case — a literal under a secret-like key in `jsonencode({…})` — was a 2.5.0
  candidate; it failed the step 8c gate round and was planned for 2.5.1,
  which shipped without it (see "The `%{` stopgap and the narrow 7d"). The shipped preset rule
  `no-hardcoded-secret-string` does not flag `secret_string =
  jsonencode({ username = "admin", password = "S3cret" })` (2.4 passed it) —
  the standard way to write a Secrets Manager secret. Nor do the `denyLiteral`
  rules flag `sensitive("S3cret")`, `nonsensitive(…)`, `trimspace`, `format`,
  `join`, `tostring`, `coalesce(var.pw, "S3cret")`, `try(var.pw, "S3cret")`,
  `lookup(m, k, "S3cret")`, `element`, `one`, `["S3cret", var.pw][var.i]`,
  or the same as a conditional's branch (`var.c ? sensitive("S3cret") :
  var.pw`). A function is never read for its arguments. Fix: a function whose argument
  is written in the file may be that constant — with an exclusion design
  for the functions whose value is not one: `uuid()`, `timestamp()`,
  `file(…)`, `templatefile(…)`, the hash and encoding functions of a
  reference.
- **`denyLiteral` does not read a part of a value written in the file** —
  OPEN, MEDIUM (pre-existing on `main`; 7c gate round 24, F6, the user's
  decision to record). A part of a variable or local is never resolved.
  Until 2.5.0 `denyLiteral` read such an unresolved value as a reference and
  passed it; since 2.5.0's flip (step 8b) it is could-not-evaluate (checked
  2026-12-09 with the built 2.5.0 CLI): `password = local.db.password` with
  `locals { db = { password = "S3cret" } }`, `var.cfg.pw`, `local.lst[0]`,
  `var.t[0]`, a typed-object module argument, the same as a conditional's
  branch (`var.c ? local.db.password : var.pw`), and a reference spliced
  into a branch's text (`var.c ? "pw-${local.x}" : var.pw`). **One case
  still passes silently:** an `optional(string, "S3cretOpt")` default in a
  variable's type, with the attribute left out of the value (corpus
  `gate24/c6/t1`, module `c_opt_default`); pluvian never reads `optional()`,
  so the default it gives is not seen. Fix: resolve a variable's parts (one
  fix with "A value of an object, tuple or `any` type is compared as
  written" above).
- **A `dynamic` block's custom `iterator`, or a part of its element, is not
  read** — OPEN, MEDIUM (pre-existing on `main`; 7c gate round 24, F7, the
  user's decision to record). Only in `.tf` files: in `.tf.json` the name is
  plain text, and is read. hcl2json writes `iterator = u` as `"${u}"`,
  and pluvian compares that text as written, so `u.value.pw` is never
  substituted: `for_each = [{ pw = "S3cretIt" }]`, `iterator = u`,
  `password = u.value.pw` passes `denyLiteral` (a violation without the
  `iterator`), and `denyIngress` is could-not-evaluate. With `iterator = each` in
  a resource that has a `for_each` of its own, `each.value` gets the resource's
  element, so an open port can pass (found by the `.tf.json` gates). The same with
  `iterator = local` or `var`, where a local or a variable has the name `value` or
  `key`. With the default
  iterator, a part of the element read by index (`user.value["pw"]`), a
  template of it (`"${user.value.pw}!"`, `"S3cret-${user.key}"`) and a
  branch naming it (`var.c ? user.value : var.pw`) read as references too,
  and pass. Since round 25 such content that does not settle is read where
  it is written (the user's decisions Q1–Q2): a branch naming a `local` or a
  variable's default that may be a constant makes it the unknown that may
  be one (could-not-evaluate). A branch naming a part of a known element is
  still not read for it: `for_each = [{ pw = "S3cret" }]` with `password =
  var.c ? user.value.pw : var.pw` passes (test gate round 25, d1 c; `main`
  too). Fix: bind the iterator's own name, and substitute an element's
  part by index and inside a template.
- **A `%{if}` directive is never read for a constant** — OPEN (see the
  `denyLiteral` item above; the user's decision to record, 7c gate round
  24, F8). One more spelling: a heredoc whose body is `${var.c ? "S3cret" :
  var.pw}` — hcl2json makes it a directive too, and it passes.
- **Text that names `count.index` or an element key, passed to a module, is
  unknown** — OPEN, MEDIUM (pre-existing on `main`; 7c gate round 24). A
  module argument `"S3cret-${count.index}"` or `"pw-${each.key}"` that does
  not settle reaches the module as the plain unknown (a reference), and
  `denyLiteral` passes; a template is not read for whether its every splice
  may be a constant there. Fix: read such a template as `unknownOf` reads a
  conditional.
- **A `"true"` in a `bool` field of an object-typed collection is compared
  as written** — OPEN, LOW (pre-existing on `main`; 7c gate round 24, the
  user's decision to record). `map(object({ prod = bool }))` holding `prod
  = "true"`: Terraform converts it to `true`, pluvian keeps the text, so
  `each.value.prod ? …` is undecided (could-not-evaluate) — and a direct
  read of such a field (`each.value.port == 22` over `port = number`
  holding `"22"`) compares the text, as in "A value of an object, tuple or
  `any` type is compared as written" above. Fix: one fix with that item.
- **Conditions pluvian could decide but does not** — OPEN, LOW, precision
  only: could-not-evaluate where Terraform decides (7c gate round 24, the
  user's decision to record). `!true ? …`, `"true" ? …`, `(var.a) == "b"
  ? …` (parentheses around one side), `each.value.prod ? …` and
  `each.key == "a" ? …` (a condition on the element) are undecided, and a
  conditional with a constant branch is then could-not-evaluate. So is one
  whose branch names a value past the 8 references pluvian follows. So is
  `count.index == 0 ? local.pw : var.pw` (7c test gate round 26, g01, g02):
  the comparison reads only a `var` or `local` on its left, so both
  instances are could-not-evaluate where Terraform flags `[0]` and passes
  `[1]` (`main` passed both). Fix: decide `!`, a literal text condition, a
  parenthesized operand and a condition on `each.*` or `count.index`.
- **A conditional decided by a variable's default passes** — design note
  (7c gate round 24, F9). `variable "use_secret" { default = true }` with
  `var.use_secret ? var.pw : "S3cret"` takes the reference branch, as a run
  that does not set it would. Since 2.5.1 a `.tfvars` file that Terraform loads
  by itself counts too; `-var`, `-var-file` and `TF_VAR_*` do not.
- **A configuration that names pluvian's reserved variables is read as
  their unknowns** — OPEN, LOW (7c security gate round 25, LOW-1).
  `variable "__pluvian_unknown_may_be_constant__" { default = "x" }` read
  directly, or a module argument of that name set to `"S3cret"`, is
  could-not-evaluate (`main`: a violation); a module argument named
  `__pluvian_unknown_module_argument__ = "S3cret"` passes (`main` too). A
  template splicing either name (`"S3cret-${var.__pluvian_unknown_may_be_constant__}"`,
  an undeclared variable Terraform refuses) is could-not-evaluate. Escaped
  map keys used as `each.key` in a module (`"$${…}"`, `"S3cret$${x}"`)
  pass (`main` too, `keyText`). Terraform refuses an undeclared variable, and
  no real configuration names these. Fix: refuse a declaration or an argument
  of a reserved name as a configuration error, and settle an escaped key's
  text.
- **Text a scope reads both as its own and as its call's is recorded as the
  call's** — OPEN, LOW, precision only (7c test gate round 26, LOW-1).
  What may be a constant is recorded by text (`Memo.constant`), so where a
  module's own argument is the same text as one its call passed, and that
  one may be a constant, the module's own is too: could-not-evaluate where
  Terraform passes (b01 `c_x`, b03 `nest_own`, b04c `leafx`). Fix: record
  which call passed the text, not only the text.
- **`heldOperand` serializes an element list for each instance** — INFO,
  performance only, linear (7c quality gate round 26, F5). Reading a branch
  that names `each.value` calls `toValue`, which `JSON.stringify`s the
  element's list each time: a 20 000-item list over 3000 instances takes
  0.92 s (`main` 0.55), over 5000 1.60 s (0.93). Fix, if it matters:
  remember the text per list.
- **A module argument whose text differs per instance is about 2× slower
  than on `main`** — OPEN, LOW, performance only, linear (7c quality gate
  round 25, F4). A `for_each` of N elements over an argument that splices
  `each.key` beside a 40-level conditional: 5000 elements take 0.60 s
  (`main` 0.27 s), 20 000 take 2.0 s (0.86 s). Each distinct text is read
  for its candidates where the caller settles it (`compound` → `settledIn`),
  which the decisions of rounds 24–25 need. Round 25 removed a second read
  of the same text (`passedConstant` replaced a read in `parse.ts`). Fix, if
  it matters: compute the candidates only when the module asks for them.
- **`unwritableChosen` reads the enclosing call's element** — INFO (7c
  quality gate round 25, F7; from round 24, not reproduced). `normalize.ts`
  (`carryConversion`) reads `each.value`'s alias end from the caller's scope, which holds the
  enclosing call's element, not this call's, and remembers the answer by
  name. The only possible effect is a wrong refusal (could-not-evaluate),
  and the setup needs a nested iterated call over a value pluvian refuses
  to write. Fix: read it in the call's own scope.
- ✅ **An object hcl2json converts calls a key it cannot read a key** —
  DONE (2.13.0; `keysInMap`, `normalize.ts`), pre-existing (2.5.0 step 8g's
  quality and security gates).
  hcl2json converts an object written as a value (inside no expression but
  another object or list) itself, and gives a key it cannot read as text:
  `tags = { team =
  var.team, (var.k) = "c" }`, or the same object in a `local` read by `tags
  = local.t` or `merge(local.t, …)`, has the keys `team` and `${(var.k)}`,
  and the set is called complete, so `mustHaveTags('cost_center')` is a
  violation even when `var.k` is `"cost_center"` (a false violation, never
  a pass: such a key always holds `${`). Now such a key is not known, but for
  the text that it starts with, and the tag is could-not-evaluate. Left, OPEN,
  INFO: hcl2json also writes a literal `${` in a key as `$${`, where the
  `merge(…)` reader gives Terraform's `${`.
- ✅ **The tags that a call gives a resource were read with the names of the
  module** — DONE (2.13.0; `tagsOf`, `keysIn`, `normalize.ts`). A **silent false
  pass** (pre-existing). For `tags = var.tags` in a module and `tags =
  merge(local.common, { … })` in the call, pluvian looked `local.common` up in the
  module. Where that has a local of the same name with the tag, `mustHaveTags`
  passed for a resource without it. It could be a false violation, too. The names
  in such a text are the caller's, and are not followed now: a tag that the text
  does not write itself is could-not-evaluate. And where the variable has an
  `object({…})` type, a tag that the type does not name does not count, also in
  a `merge(…)` of the call. The default tags are read in the same way. Left:
  - **A `null` that the call gives for tags is not known** — OPEN, precision, for
    the tags and for the environment. It is mostly "no tags", but a variable with
    `nullable = false` has its default then. Fix: as for the `null` of
    `ipv6_cidr_blocks`, above.
  - **A tag that the text writes itself counts one module deep** — OPEN,
    precision, as for the environment ("Tags that the call of a module gives as
    an expression", above). In a module that the module passes the tags on to, it
    is could-not-evaluate.
- ✅ **The environment was read from other tags where the call of a module gives
  `null`** — DONE (2.13.0; `environmentInVariable`, `normalize.ts`). A **silent
  false pass** (pre-existing). For `tags = null` in the call, Terraform takes the
  default of a variable with `nullable = false`, and pluvian took none: the
  environment was that of the provider's tags, or of an earlier map of a `merge`,
  and a rule for another one left the resource out. It could be a false violation,
  too. The environment is not known now, as the tags are not.
- ✅ **The default tags of a provider block went to every resource** — DONE
  (2.13.0; `ProviderDefaults`, `keysIn`, `configurationsIn`, `normalize.ts`).
  A **silent false pass** (pre-existing): a resource without the tag passed
  `mustHaveTags` where any provider block of the folder has it. Now a resource
  has the default tags of its own provider configuration, read with the names
  of the folder that has the block; a module's own block takes nothing from
  the caller's, no region either; and `default_labels` of a Google provider is
  read as the argument that it is. Default tags that pluvian does not know as
  a whole make a missing tag could-not-evaluate (the item "Provider
  `default_tags` pluvian cannot read are dropped", of 2.5.0 step 8g). What is
  left:
  - **Tags are read from a map, a name and a `merge` of these** — OPEN,
    precision. For those of a resource and the default tags, `tomap({ … })`, a conditional, `var.cfg.tags` and a `for`
    are not known, nor is a name in an expression that the call of a module
    gives, nor a long row of names (eight levels are read).
  - **A Google type without `labels` counts as labelled** — OPEN, LOW, a
    **silent false pass**, new in 2.13.0 (a violation before). The provider
    gives its `default_labels` to types with a `labels` argument only, and
    many have none: networks, firewall rules, IAM members and bindings, service
    accounts, a `google_sql_database_instance`. `mustHaveTags` on such a type,
    which it cannot meet, passes where the provider block has the label. Such a
    type takes its environment from there too, so a rule for another
    environment leaves it out, where it was could-not-evaluate before. An AWS
    type without `tags`, such as `aws_security_group_rule`, takes it from
    `default_tags` in the same way, before 2.13.0 too. Fix: a list of the types
    with `labels`.
  - **A provider that a module calls by another name** — OPEN, LOW. The root
    has `amazon = { source = "hashicorp/aws" }` in `required_providers` and
    the module calls it `aws`, with no `providers` in the call. pluvian goes
    by the name, so the module's resources have neither the default tags nor
    the region of that block: mostly a false violation, and a rule for one
    environment can leave out a resource that has only the tag of the
    provider in the right letter case. Fix: read `required_providers`.
- ✅ **An Auto Scaling group had the default tags, and not its own** — DONE
  (2.13.0; `tagsInBlocks`, `normalize.ts`). A **silent false pass**
  (pre-existing), and a false violation. The AWS provider gives its
  `default_tags` to all types with tags but `aws_autoscaling_group`, and pluvian
  gave them to that one too. And it did not read the `tag { key = …, value = … }`
  blocks, in which such a group writes its tags. So `mustHaveTags` passed for a
  tag that only the provider block has, and reported one that the group writes.
  The environment was the one of the provider block. The blocks are read now, those
  of a `dynamic "tag"` too: its `for_each` as any map of tags where the key is
  `tag.key`. What is left:
  - **`data.aws_default_tags.x.tags` is not known** — OPEN, precision. With it as
    the `for_each` a group takes the default tags all the same. Fix: read it as the
    tags of its provider configuration.
  - **`tag.value["key"]` in a `dynamic` block is not known** — OPEN, precision for
    tags. `tag.value.key` is read. See "A `dynamic` block's custom `iterator`, or a
    part of its element, is not read", above.
  - **The tags of an `aws_autoscaling_group_tag` do not count for its group** —
    OPEN, LOW, a false violation (pre-existing), where the group is in the project
    too. Fix: follow `autoscaling_group_name`.
  - **The list `tags`, which the provider took up to version 4, is not read** —
    OPEN, INFO, precision.
- ✅ **A key that the type of a variable does not name was kept** — DONE
  (2.13.0; `withoutUnnamed`, `object-type.ts`). A **silent false pass**
  (pre-existing): Terraform drops what an object has and its type does not
  name, so a tag that only the value has is not there. It is dropped where
  the value is known. Where the object then leaves out an `optional(…)`
  attribute, as with a key that is misspelled, the `for_each` of a resource or
  of a module call has an element that is not known in the place of the key
  (`hasOneUnseen`, `variables.ts`). What a module drops of an object is still
  asked for by a `dynamic` block ("What a module does not take of an object is
  still asked for", above).
- ✅ **`merge(…)` follows a `var`/`local` chain again at every use** — DONE
  (2.13.0; `keysNamedBy`, `normalize.ts`), INFO, availability, pre-existing
  (2.5.0 step 8g's security gate, round 2). The cost grew with the product of the
  fan-outs. What a name holds is read once for a folder now: three levels of 200
  in a 6 KB file take 0.2 s, before 3.0 s, and 100 resources that read one
  `local` of 5,000 arguments 0.3 s, before 1.4 s.
- **A tag set to `null` counts as set** — OPEN, LOW, a **silent false pass**
  (pre-existing; 2.5.0 step 8g's quality gate, round 3). `merge({ team =
  null, … })` and `tags = { team = null }` pass `mustHaveTags('team')`, and
  so do default tags like these, since 2.13.0 also in a `merge`. Terraform
  keeps the key, with a null value, and the SDK that providers are made with
  leaves such a key out of a map (`hcl2shim/values.go`; read, not run). In a
  `merge`, an `optional(…)` attribute that a later object leaves out is such
  a `null` too, and pluvian still counts the tag of the earlier map. Fix: a
  key whose value is `null` does not count, and in a `merge` it takes an
  earlier one away.
- **A tag that is the default of an `optional(…)` attribute is not seen** —
  OPEN, LOW, a false violation (pre-existing). With `type = object({ team =
  string, owner = optional(string, "platform") })` and a value without
  `owner`, Terraform sets the tag, and `mustHaveTags('owner')` reports it as
  missing. Fix: read the default (`object-type.ts`).
- ✅ **`merge(…)` reads a key from inside a string value** — FIXED in 2.5.0
  (step 8g; a **silent false pass**, pre-existing on `main`; 7c quality gate
  round 8). The `OBJECT_KEY` fallback scanned the whole argument text, so
  `merge({ A = var.x, B = "x C = y" }, …)` passed `mustHaveTags('C')`; a
  key-like line in a heredoc body counted too (8e2's security gate, round
  4), and so did a nested object's key (8e2's quality gate, round 5).
  `objectKeys` reads keys on the code mask, at the object's own level, at
  the start of an entry (after `{`, a comma or a line's end). Writing it
  found one more: a newline inside a block comment or a string's
  interpolation is not a line end for HCL, so `x = var.c ? /*\n*/
  "cost_center" : "y"` would have started an entry at `"cost_center"`.
  The reader jumps over strings and heredocs, and `codeMask` now blanks a
  block comment's newlines (HCL reads none there; probed with hcl2json:
  `{ a = "1" /*\n*/ b = "2" }` is "Missing attribute separator"). Also: an
  object argument with text after it (`{ dev = {…} }[var.env]`, `{…} == {}
  ? … : …`) is now unknown, not the object (half of "A list or object
  literal in a function argument ignores text after it" below, for
  `merge(…)` only).
- ✅ **`merge(…)` counts a key written in a comment** — FIXED in 2.5.0
  (step 8e2; found by its security gate, round 3; pre-existing on `main`).
  hcl2json hands an unconverted expression back with its comments, and the
  `OBJECT_KEY` fallback read them: `merge({ Name = var.name\n # Owner =
  "a" })` passed `mustHaveTags('Owner')`. A call's arguments now come back
  with their comments blanked (`code-mask.ts`).
- **A list or object literal in a function argument ignores text after
  it** — OPEN, pre-existing (step 8e2's quality gate, round 3; an object
  argument of `merge(…)` is fixed in 2.5.0 step 8g).
  `resolveArrayLiteral` and the object parse read the first literal and
  drop the rest of the argument: `toset(["a"] == ["b"] ? ["x"] : ["y"])`
  resolves to `["a"]`. The same "the call must be the whole value" rule
  step 8e2 gave calls, one level down. Fix: an argument whose literal is
  followed by more code is unresolved.
- **An array literal's elements are split without the code mask** — OPEN,
  LOW, pre-existing (step 8e2's security gate, round 5).
  `resolveArrayLiteral` and `splitTopLevelEntries` track quotes on their
  own and do not see heredocs: `tolist(["${<<EOT\nx", "api", "y\nEOT\n}"])`
  is one element for Terraform, three for pluvian, so `listMustInclude`
  can pass. Fix: split elements on the code mask (`code-mask.ts`), as
  `object-keys.ts` reads an object's entries (left for 2.6.0 when the key
  fallback was fixed in 2.5.0 step 8g).
- **A quoted value keeps its escape backslashes** — OPEN, INFO,
  pre-existing (step 8e2's quality gate, round 3). `parseHclScalar` returns
  `a\")b` for `"a\")b"`; Terraform reads `a")b`. It reads a conditional's
  operands and the elements of a list in a function call
  (`tolist(["a\")b"])`); an object in `merge(…)` is decoded. Since 2.5.1 a
  comparison with such a text is could-not-evaluate; a branch and an element
  still keep the backslash. Fix: decode HCL's escapes there too.
- ✅ **A condition that starts with a quoted text is read as one text** — DONE
  (2.5.1; `expression.ts`, and `settleCondition` in `normalize.ts`). Worse than first
  seen: not only such a condition in a list, but every condition with two
  comparisons was read as one, as in `var.env != "dev" && var.env != "test" ?
  true : false`, so a rule on any attribute could pass, or fail, on the wrong
  value. Conditions with `&&`, `||`, `!` and parentheses are read part by part.
  Left, as precision: `<` and `>`, a function, a text on the left side, and
  `null` (read in a `for_each` only).
- **Two values of different types are compared as written** — PARTLY DONE in 2.11.0
  (`variables.ts`): a default, a value of a `.tfvars` file and an argument of a
  module are read as one of the variable's `type`. So `var.on == "true"` is true for
  a `string` with `default = true`, and `var.n == 3` is false for a `string` with
  `default = 3`. And `var.p == "22"` is could-not-evaluate where a module is given
  `var.c ? 22 : "x"`, as the other branch makes a text of the value, or a part of a
  list or a map, which is read as it is written (`isSameAsText`). Still OPEN, a
  **silent false pass**, LOW: the same compared with `22` is true for pluvian and
  false for Terraform, so what `var.p != 22` turns on passes (until 2.11.0 not if
  the 22 was a default in quotes, by accident); and a number that JavaScript cannot
  hold in full (more than 15 digits), or that is written another way (`"1e3"`). Not
  known for no reason: two branches of one type (`var.c ? 22 : 80`), compared with
  `"22"`. In a condition with `&&`, `||`, `!` or parentheses, and in the `for_each`
  of a `dynamic` block, two types are could-not-evaluate since 2.5.1 (`comparable`,
  `canBeText`). In such a `for_each`, so is a variable with such a number, or one
  that a call gives a conditional or `each.value`, if that can be of another type
  (`comparesUnlike`); but a port or a policy statement that is open by what pluvian
  reads is reported. One comparison by itself is else left as it was: not deciding
  it would lose violations that are right (10 of the corpus). Fix: step 7c's typed
  values.
- **A secret beside a reference passes `denyPlaintextConnectionSecret`** — OPEN,
  a **silent false pass**, LOW (pre-existing; found by the security gate of the
  item above). Each value pluvian does not know counts as safe, since
  `file(…)` and `var.password` are the recommended ways. So
  `"S3cret-${var.id}"` passes. A conditional that can give a written text is
  could-not-evaluate since 2.5.1, and so is an element of a `for_each` or a
  `count.index` that is not known (`mayBeWritten`). Not seen: one with a key that is not
  a plain name (`each.value["db/pw"]`), one in parentheses in a text, and an unknown
  argument of a module that is only a part of the value (`"a-${var.pw}"`). The other way
  round, `"a-${file("${each.key}.pem")}"` is could-not-evaluate for no reason. Texts in
  conditionals in texts, 100 deep, are slow there. Not seen either: a secret in a function
  (`coalesce("S3cret", var.pw)`, `lookup`), in a local that a branch names, and
  one that is a number. Fix: could-not-evaluate for each value with more in it
  than one reference, except the calls that read a file or a secret store.
- **A very long condition is read again by each resource** — OPEN, LOW,
  performance only (found by the security gate of the item above). One with
  8,000 comparisons (200 KB) takes 10 to 50 ms each time a resource reads it.
  Before 2.5.1 it took less than 1 ms, as all the comparisons were taken for one
  text. Linear in both. Fix: keep the answer with the scope.
- **A multi-megabyte expression read by many resources is up to ~12× slower
  per reader than 2.4.4** — OPEN, LOW, performance only (7c security gate
  rounds 7–8). The
  conditional reader (`conditionalCandidates`, new on the archive tag) scans the whole
  expression for its top-level `?` once per reader: 16 × 300 KB `local`s read
  100 times each take 23 s (9 s on 2.4.4); one 4 MB `local` read 50 times,
  16 s (4 s). Per reader (round 8): ~1.6× at 1 MB, ~5× at 4 MB, ~12×
  from 6 MB up (1.6 s vs 0.13 s at 8.4 MB) — past the mask cache's 4M-char
  bound every read recomputes the mask, and garbage collection takes about
  half the time. Linear in reads and in size, no superlinear input found;
  realistic sizes are unaffected (300 module
  instances × 300 refs: ~105 ms), and hcl2json's own parse time already
  dominates at these sizes. Fix: memoize each string's conditional
  structure (its operands — pure, keyed by the string) and map it to
  candidates per scope; likewise `readTemplate`.
- **Possible edges are independent** — OPEN, precision only (never a pass;
  found by the 7c quality gate round 4). `explore` may chain two possible
  edges of ONE value that exclude each other (`b ←(possible) sse →(possible)
  a`), so a bucket that was a pass can be could-not-evaluate. Fix: do not
  continue from a node over another possible edge of the value just taken.
- ✅ **AWS NACL rule with an unresolved `rule_action` / `egress` counts as an
  allow-ingress** — DONE (2.5.1; `maybe` in `naclIngress`, `normalize.ts`). A
  false violation: a public port-22 entry whose action is `var.action` is
  could-not-evaluate now. The same for `type` of an `aws_security_group_rule`.
- ✅ **Only the first `terraform` block of a file is read** — FIXED in 2.5.1
  (a silent pass on valid Terraform, pre-existing; found 2026-12-10 while
  fixing "an argument that hides blocks is an error", `DECISIONS.md`).
  A `backend "s3"` with `encrypt = false` in a second block was never
  checked, and the first block was reported for what the second one had. The
  blocks of a file are now read together, each with its own line.
- ✅ **Settings in another file of the directory count as missing** — FIXED
  in 2.5.1 (a false violation on a common layout, pre-existing; found
  2026-12-10 with the item above). With the version and providers in
  `versions.tf` and the backend in `backend.tf`, each file was flagged for
  what the other has. The `terraform` blocks of a directory are now read
  together. On the 26 dogfood repos (677 directories), 72 findings of the
  `soc2`, `nist80053`, `pciDss` and `dataProtection` presets went away.
- ✅ **A followed module is judged as if it were a root** — FIXED in 2.5.1
  (false violations and a silent pass, pre-existing; found 2026-12-10 with the
  item above). Terraform uses the backend of the root only and checks the
  versions of the whole configuration. The backend rules now look at the root
  only, with or without a `terraform` block, and a version the root pins
  counts for its modules. On the 26 dogfood repos, 1,032 findings in each of
  the three presets with `denyLocalBackend` went away, and 49 roots without a
  `terraform` block are newly reported.
- ✅ **A provider the project does not use counts as not pinned** — FIXED in
  2.5.1 (a false violation, pre-existing; found 2026-12-10 with the item
  above). `denyFloatingProviderVersion('aws', 'google', 'azurerm')`, as in
  `soc2`, flagged an AWS-only project for `google` and `azurerm`, so no
  project on one cloud passed `soc2`, unless it listed and pinned providers
  it did not use. A provider without an entry is now
  reported only where it is in use (`hcl/providers.ts`). On the 26 dogfood
  repos, the findings of this rule named 4,794 providers and now name 1,394;
  264 of its 1,658 findings went away.
- **A rule on provider versions goes by the name where it should go by the
  source** — OPEN, LOW, silent passes and a false violation (found 2026-12-10
  with the item above). `denyFloatingProviderVersion('aws')` says nothing in
  the first two cases, and `('datadog')` is wrong in the last:
  1. The root has `aws = { source = "acme/aws", version = "~> 1.0" }`, and a
     module without a `terraform` block has an `aws_s3_bucket`, which is of
     `hashicorp/aws`. The root's entry is found by its name. (Pre-existing;
     since 2.5.1 also where another module has a `terraform` block, which was
     reported for a provider it does not use.) The same goes for a module with
     that entry that calls another, under a root without a `terraform` block.
  2. `amazon = { source = "hashicorp/aws", … }` stands for `aws`, and an
     override file gives `amazon` another source. (New in 2.5.1.)
  3. An entry with another name for a provider that is not HashiCorp's:
     `dd = { source = "DataDog/datadog" }`. If it floats, nothing is said,
     unless a `datadog_…` resource is there (new in 2.5.1); with such a
     resource it is reported as not pinned, also if it is (pre-existing).

  Fix: judge each module by the source of what it uses, and let a rule name a
  source.
- **`pluvian init` lists modules outside `modules/` as roots** — OPEN, LOW,
  false violations (pre-existing; same round). For a root `.` that calls
  `./network` it writes `[".", "./network"]`, so the module is judged as a
  root too ("no backend declared"). Fix: leave out a directory that another
  one calls as a module, or name those directories in the output.
- **A module `source` that is an object with a `toString` key stops the
  check** — OPEN, LOW (pre-existing; same round). `module "m" { source = {
  toString = 1 } }` gives "unexpected error: TypeError", with exit code 2 and
  no file name. Terraform refuses it as well.
- **A provider version written as `aws = "~> 5.0"` counts as missing** —
  OPEN, LOW, a false violation (pre-existing; same round). Terraform still
  accepts this old form in `required_providers`
  (`provider_requirements.go`, v1.9.8); `normalizeSettings` reads only
  `{ version = … }`. Fix: read a string as the version.
- **A `cloud` block counts as no backend** — OPEN, LOW, a false violation
  (pre-existing; same round). `terraform { cloud { … } }` keeps the state in
  HCP Terraform, as the `remote` backend does, but `denyLocalBackend` says
  "no backend declared". Fix: read it as a backend of type `cloud`, encrypted
  at rest like `remote`.
- **A quoted or `null` backend `encrypt` cannot be evaluated** — OPEN, LOW
  (pre-existing; same round). `encrypt = "false"` and `encrypt = null` on an
  `s3` backend are could-not-evaluate in `requireEncryptedBackend`, so the
  check does not fail; `"true"` too. Terraform should read the string as a
  boolean and `null` as not set (not run here). Fix: read them that way.
- **An argument beside a nested block of the same name hides the block** —
  OPEN, a silent pass on a file Terraform refuses (pre-existing; same round).
  hcl2json keeps the argument only: `ingress = []` beside `ingress { … }`
  gives a security group with no ingress. At the top level of a file this is
  an error since 2.5.1. Fix: the same, for the blocks inside a block.
- **An argument that hides a file's blocks is not looked for in a file that
  cannot be read whole** — OPEN, LOW (same round). `resource = 1` in a file
  with a heredoc whose marker is not ASCII, or has an invisible character
  next to it, still hides every resource of the file. Terraform refuses the
  argument. Fix: teach `codeMask` those markers, or refuse any file where
  hcl2json gives a block type something that is not blocks.
- **A block with a label too many is not checked** — OPEN, LOW, a silent
  pass on a file Terraform refuses (pre-existing; same round).
  `resource "aws_security_group" "a" "b" { … }` is read as a resource with
  no arguments. Fix: an error, as above.
- **Of two resources with one type and name in a file, only the first is
  read** — OPEN, LOW, a silent pass on a file Terraform refuses
  (pre-existing; same round). Fix: check each, or an error, as above.

---

## Future directions (post-engine-feature-complete)

The static-analysis engine is at diminishing returns on coverage/precision.
The levers below are either a genuine new capability, an adoption unlock, or
a strategic pivot — listed by category, not priority.

### Architectural — the next real capability

- **v2 graph layer (dependency-graph rules).** The engine is deliberately
  per-resource + single-hop association (`mustHaveAssociated`). A class of
  real controls needs a multi-hop join the engine does not do:
  - **Public-vs-private subnet classification** — `subnet → route_table_association → route → internet_gateway` (the documented skip under VPC/networking above). Unlocks "no DB / no IGW in a public subnet", prod-VPC isolation rules.
  - **Resource dependency chains** — e.g. "an SG attached to a public ALB must not be attached to a private DB", KMS-key-to-bucket provenance, load-balancer-to-target reachability.
  This is a v2 architectural decision (a graph index over `NormalizedResource[]`), not a rule. It adds a new condition family (`denyIfReachable`, `mustBeInPrivateSubnet`) and a build pass after normalize. Scope it as its own design doc before coding.
  ✅ **DONE (v1.9.26–27).** Design doc `docs/specs/10-graph-layer.md`. Three
  conditions shipped (`denyIfReachable`, `denyIfSharedWith`, `denyIfReachableAttr`)
  with edge-type classification (routing/security/encryption/structural),
  bidirectional BFS, module-scope isolation, violation path detail, and 3
  preset rules (cis-aws ×2, data-protection ×1). 769 unit + 40 integration.

  **Remaining graph-layer improvements (prioritized):**
  - ✅ **DONE (v1.9.29) — Resource-type-aware edge classification.** `subnet_id`
    on a NAT gateway was classified as `routing` (it IS a routing attr name),
    but semantically it's a deployment ref — it created the false chain
    `private_DB → … → NAT → public_subnet → … → IGW`. `classifyEdge` now takes
    the resource type and consults a `STRUCTURAL_REF_BY_TYPE` override map
    (`aws_nat_gateway.subnet_id` → structural). Extensible per-type. A private
    DB egressing via a NAT deployed in a public subnet no longer false-violates;
    `aws_db_instance.subnet_id` stays routing (the governed case).
  - ✅ **DONE (v1.9.29) — CNE for unresolved graph edges.** If a chain is
    partially unresolvable (`subnet_id = var.x` no default), the query now
    degrades to could-not-evaluate instead of pass. `ReachResult` gains
    `conditional`; `buildGraph` records opaque var/local refs on typed attrs
    (routing/security/encryption) in a `conditionalEdges` index. If a definite
    BFS misses the target but traversed a node carrying an opaque edge of a type
    the query follows → CNE (never a false pass). Edge-type-scoped: an opaque
    security edge does not trigger a routing query's CNE. Closes doc 10
    §degradation.
  - ✅ **DONE (v1.9.29) — Violation path detail for denyIfSharedWith +
    denyIfReachableAttr.** New `sharedWithPath` (the two-edge SG-bridge
    `DB → SG ← LB`) and `reachableAttrPath` (chain to the matching target) render
    the reference chain in violation detail, matching `denyIfReachable`.
  - ✅ **DONE (v1.9.29) — More routing attributes.** Added route-table targets
    + cross-cloud reachability edges to `ROUTING_ATTRS`: `carrier_gateway_id`,
    `local_gateway_id`, `core_network_id` (AWS route targets) and
    `network_interface_ids` + `public_ip_address_id` (the Azure VM→NIC→PublicIP
    chain). Deferred `peer_vpc_id` / `customer_gateway_id` / `vpn_gateway_id` —
    they are connection/attachment identifiers, not route-table targets, and
    following them adds topology noise without improving the reachability rules
    (peering reachability is already covered via the `vpc_peering_connection_id`
    route target). Also: `buildGraph` now scans list-valued attrs
    (`res.lists`), not just scalar attributes — list refs like
    `vpc_security_group_ids = [aws_sg.x.id]` and
    `network_interface_ids = [azurerm_network_interface.nic.id]` now create real
    edges (this also makes the SG-shared rule fire on real `.tf`, not just
    hand-modeled scalars); an opaque whole-list (`= var.sgs`) degrades to
    could-not-evaluate.
  - ✅ **DONE (v1.9.29) — Azure graph conditions.** Shipped the canonical
    Azure multi-hop control: `no-vm-public-ip-reachable` (`cis-azure`, warn) —
    a VM that reaches a public IP through its NIC
    (`network_interface_ids → ip_configuration.public_ip_address_id`).
    Internet-facing VMs are legitimate for bastions, so it is a WARN
    (visibility for review). The cross-cloud capability (list-edge traversal +
    Azure reachability attrs classified) is the deliverable; the rule
    demonstrates it.
  - **GCP** — the graph model is less applicable (no per-resource SGs;
    firewall rules are VPC-level; routing is implicit). GCP's public-access
    controls are better served by existing per-resource conditions
    (`denyBlockPresence` on `access_config`, `mustBeFalse` on `ipv4_enabled`).

### Adoption — output & integration (cheap, high-leverage)

- **SARIF output (`--format sarif`).** ✅ **DONE (v1.9.22).** The terminal +
  JSON formats are joined by SARIF 2.1.0 — the OASIS-standard JSON schema
  consumed by GitHub Code Scanning (`github/codeql-action/upload-sarif@v3`),
  GitLab security report artifacts, Azure DevOps, and VS Code's SARIF viewer.
  A new `renderSarif` maps `CheckReport` → SARIF: each violation → an
  error/warning result at file:line with a `properties` bag round-tripping
  resource/effect/rationale/approvers; could-not-evaluate + ungoverned entries
  surface as `note`-level results (visible gaps, not gating); rules
  deduplicated into `tool.driver.rules[]`. CI templates ship optional
  upload-sarif steps (GitHub native; GitLab as artifact). Output contract
  preserved per the engine-dev skill.
- **VS Code extension (inline `.tf` findings).** Larger lift; surfaces violations in-editor as the author writes Terraform — the highest-friction-reduction lever for spec adoption. Reuses the engine's JSON output; the work is the extension shell (diagnostics provider, debounce, `.zen/` detection). Consider only if SARIF + adoption traction warrants the investment.

### Adoption — ecosystem (non-code)

> **Ecosystem update (2026-12-01, v2.4.4):** the distribution/brand layer is
> done — Open VSX live (Cursor/Windsurf/VSCodium, trusted via PAT pipeline),
> extension icon `/p` (glyph-path pipeline, `scripts/icon.mjs`), GitHub org
> dressed (avatar `.e`, social preview), brand-led READMEs with wordmark
> (GitHub + npm), and **erkos.dev live on its own domain** (Cloudflare
> Pages, CI/CD on push; brandbook at erkos-dev/docs/DESIGN.md). **Tool #2
> is named — `/engyos`** (identity governance for AI agents; placeholder
> page live; design doc + @erkos/engyos npm reservation still to do).
> Next ecosystem moves: launch post, engyos design doc.

- **Dogfood breadth.** Run v1.9.20 across more real module repos (cloudposse, terraform-aws-modules, FaztWeb, etc.) and publish the noise-floor / catch-rate. The engine has had 0 false positives since round 6 across 35+ repos — broader data strengthens the adoption story. — ✅ **noise floor published (2.5.0, steps 8a and 8f)**: the committed harness (`packages/cli/dogfood/`, 26 repos pinned to a commit) and the classified counts in both READMEs; the "0 false positives" was not reproducible (see the status line). A catch rate is not measured: the run counts noise, not the violations the rules miss.
- **Spec registry / community specs.** ✅ **DONE (v1.9.30-pre → v1.9.36):
  seeded `examples/` with three org-profile spec templates** — `startup/` (lean
  baseline + ownership tag), `enterprise/` (multi-cloud CIS + ownership
  tags + a prod `prevent_destroy` approval gate), `regulated/` (the full
  compliance stack + GDPR-style data residency). Standalone copy-paste
  templates (not exported profile consts — duplicate rule IDs are a load
  error, so a profile const embedding presets would collide if a consumer
  also spread the underlying pack). A loader test
  (`src/spec/examples.test.ts`) loads each via the real jiti loader +
  validates every rule, so the templates track the DSL. **v1.9.36** wired the
  same profiles into `dotzen init --profile {startup,enterprise,regulated}`
  + `--presets coreSecurity,cisAws,...` (profiles as data in
  `src/cli/profiles.ts`; `gen-examples` regenerates the example trees from
  that single source). The hosted-registry angle in
  `05-future-cloud-layer.md` remains future work.
- **README / docs story.** ✅ **DONE (v1.9.35).** Launch README rewrite:
  ASCII architecture diagrams (mermaid doesn't render on npm), absolute links
  (relative links 404 on npm), Quick Start reordered (init before check —
  check needs a spec), "Who this is for" framing, and a `prepack` hook that
  copies the root README into the tarball so npm ships the current version.
  ROADMAP gained a "Status at a glance" header for the 30-second read.

### Niche (on-demand only)

- **Recursive `flatten()`** (we cover one level — the common `[var.a, var.b]` shape; Terraform's is recursive) and other built-ins (`keys()` / `values()` / `length()` / `contains()`). Add only when a real fixture demands it.
- **More clouds** (Oracle/IBM/Alibaba) — unlikely demand; the multi-cloud architecture makes this vocabulary+rules work if it ever lands.
