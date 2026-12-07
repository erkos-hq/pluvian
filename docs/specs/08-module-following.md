# 08 — Module-following (resolving `module {}` calls)

Status: **Implemented** (Tranche 1 + the Tranche-2 hardening slices).
Local single-level following shipped in v0.1.0; per-instantiation trace
labels, `count = 0` handling, doc-08 DoD surfacing of non-followed modules,
nested modules, and module `for_each` all land in v0.3.0. Originally the
single highest-value feature after the engine itself, identified by
dogfooding on real module-based AWS repos.

## The problem (why this matters)

Real org Terraform is overwhelmingly **module-based**, and pluvian today
sees only *direct* `resource` blocks. That splits a module-based repo into
two halves, neither of which pluvian can fully evaluate:

- **The environment layer** (`env/{dev,prd}`) is just `module "x" { … }`
  calls — no direct resources — so pluvian reports **`0 checks`**.
- **The module layer** (`modules/x`) has the resources, but their
  governance-relevant values are caller-supplied `var`s
  (`cidr_blocks = var.allowed_cidrs`, `tags = merge(local.t, var.tags)`),
  so pluvian honestly reports **"could not evaluate."**

The concrete values only exist where the two meet: the env's
`module "x" { allowed_cidrs = […], tags = {…} }` inputs flowing into the
module's `var.*`. **Module-following connects them.**

## Goal

Given a `module "x" { source = "./modules/x", <inputs> }` call, evaluate
the module's `resource` blocks **with the caller's inputs threaded into
the module's `var.*`** — turning caller-`var` "could not evaluate" cases
into definite verdicts, reported against the instantiation.

## Design: one new resolution stage, engine unchanged

Today: `parse → normalize(scope) → evaluate`. The engine, conditions, and
normalized model stay **exactly as they are** — this is purely a
resolution/scope-threading layer that feeds more (and more concrete)
resources into the existing pipeline. That reuse is the whole payoff of
the architecture.

Per `module` block found in a scanned root:

1. **Resolve `source`.** Local relative paths only (`./`, `../`),
   resolved relative to the calling file and confined to the repo.
   Registry / git / archive sources → **skipped** (emit one
   `could-not-evaluate` noting the module was not followed).
2. **Find the module's `.tf` files** (existing `findTfFiles`).
3. **Build the module's scope.** Start from the module's own `variable`
   defaults + `locals` (existing `buildScope`), then **overlay the
   caller's block inputs**: `module "x" { tags = {…} }` sets
   `var.tags = {…}`. Caller inputs win — they *are* the `var` values.
   This is a small extension to `buildScope` (accept an override map).
4. **Normalize the module's resources with that scope.** Now
   `merge(local.t, var.tags)` and `cidr_blocks = var.allowed_cidrs`
   resolve to concrete values → real verdicts (including complete tag
   sets, which flip today's `partial` results to pass/violation).
5. **Report with a traceable path**, e.g.
   `env/prd › modules/rds : aws_db_instance.this` — so a finding names
   both the instantiation and the module resource.

The same module called by `dev` and `prd` is evaluated **once per call**
with that call's scope (per-instantiation isolation — the same discipline
as today's multi-root isolated scopes). Findings are per-instantiation.

## Scope (deliberately bounded — everything else degrades honestly)

| Implemented | Degrades to could-not-evaluate / skip |
|---|---|
| Local relative `source` | Registry / git / archive sources (surfaced) |
| Literal caller inputs → `var.*`; sole-ref caller inputs (`var.y`) | Caller inputs that are unresolved compound expressions |
| One level + **nested modules** (recursive, cycle-bounded) | Re-entering a dir already on the current path (surfaced) |
| `count = 0` skip (literal or var-resolving-to-0) | `count` per-index expansion **on a module call** (followed once, honest — resource-level `count = N` does expand, v1.9.1, up to 10 000 instances since 2.5.0) |
| `for_each` over a literal map or var-resolved list/set | `for_each` that is a `toset(...)` compound or unresolvable var (followed once, no `each` bindings) |
| `each.value` / `each.key` and `each.value.<field>` (a map-of-objects element) threaded into module scope — as shipped v1.9.1 | `each.value.<field>` on a scalar element (it has no fields); other compound `each` expressions |

Every out-of-scope case degrades to **could-not-evaluate** (or a skip
note) — never a false verdict. Nesting may be extended to a bounded depth
in a later tranche.

## The genuinely hard parts (where the risk lives)

1. **Path resolution** — `source` is relative to the *calling file*, must
   work cross-OS, and must stay within the repo (no escaping via `../..`
   into the filesystem). Reject/skip anything that resolves outside the
   scanned project.
2. **Input → `var` mapping** — by name (`module { tags = X }` → `var.tags`).
   A caller input can itself be `var.y`/an expression → resolve what's
   resolvable, leave the rest unresolved (honest).
3. **Per-instantiation isolation** — no scope bleed between two calls of
   the same module. Evaluate each call independently.
   *As shipped (2.5.0):* isolation also covers bare `type.name` references —
   association links and graph conditions resolve within one module
   INSTANCE (every `.tf` file of one root, or of one call of a module), never
   across two calls of the same module or across two roots. A literal-name
   link (`bucket = "data"`) also counts only within the instance; a match
   found only in another instance is reported as could-not-evaluate.
   *As shipped (2.5.0, E1):* a call's arguments are resolved where they are
   written (`hcl/call-args.ts`) — their `each.*` is that call's element
   (its key and value resolved in the caller's scope), never an enclosing
   call's; their sole `var`/`local` refs resolve in the
   caller's scope at any depth of a list or map; and an argument that still
   depends on `each.*` or `count.index` and cannot be worked out is an
   unknown (could-not-evaluate). The child module still sees the call's
   `each.*` directly (the pluvian convention in tranche 5), but a resource
   with its own `for_each` binds its own element, or none when that
   `for_each` is unresolvable, and a data source with a `for_each` (not
   expanded) has no `each.*`. A compound argument that does not settle to a
   plain value (`merge(var.tags, { … })`, `var.env == "prd" ? … : …`) is
   kept as written, and the child never evaluates it: each instance records
   the call's unsettled text (`ImportTable.text`, map keys included — a key
   written as a template becomes a child resource's `each.key`), and no
   evaluator — conditional, comparison, concatenation, function call,
   `merge` keys, a `var`/`local`/`each` ref to follow — reads it in the
   child's scope, wherever it reaches there (a variable, a resource's own
   `for_each` element, `dynamic` content; 7c gate rounds 3–5). The check is
   by value, except for the child's own text (provenance `own`): a module
   string that reads the same as the call's is the module's, and is
   evaluated. Since 7c gate round 25 every reader knows who wrote what it
   reads (`Writer`): a block's own text is the module's, a `dynamic`
   element's parts are whoever wrote the collection, and the module's own
   call arguments are read with the writer of the text they read — so the
   check by value is left only where the writer truly is not tracked (a
   collection a function built), and there such text may be a constant if
   either reading says so. It is could-not-evaluate where the caller's scope would settle
   it (ROADMAP, "Compound module-call arguments"; a template map key is not
   resolved in the caller yet) — and `denyLiteral` reads such an argument as
   computed, a pass, unless an outcome is text in the file: a conditional
   or directive whose operands are all text is hardcoded, and a conditional
   one of whose operands is (`var.c ? "x" : var.pw`) is could-not-evaluate
   (7c round 24, the user's decision; a `%{if}` directive still passes —
   ROADMAP). So is one with a branch naming a value written in the caller's
   file (`var.c ? local.fallback : var.pw`): the caller reads it, with the
   provenance of whoever wrote it, and records the answer where it reads it
   (`passedConstant` in `call-args.ts`, handed to the child's import table
   as `ImportTable.constant`), since the child never reads the call's
   references. The table asks the caller when the child reads the text, not
   once a call (7c gates round 26: a later instance's record was lost, and
   the verdict turned on how the `for_each` keys sorted); the call's scope
   binds `each.value` as written, so each hop is read with its own writer;
   and a map key of the call's own argument is settled with the call's
   element (`ownKey`), recorded where it may be a constant, as `each.key`
   in the child too (`keyText`). hcl2json writes a templated map key as a
   `%{if}` directive: one with no live `${` is text whichever branch runs,
   so it may be a constant (`settledIn`). An argument naming the call's `each.*` or `count.index` that
   does not settle, with such an operand or branch — keyed or not, and
   `count` too — reaches the child as the unknown that may be a constant
   (`MAYBE_CONSTANT_VALUE`), never the plain unknown (7c gates rounds 24–25,
   the user's decisions). A template built
   from constants (`"${local.a}-${local.b}"`, `upper(local.a)`) is read as
   computed — at the root as well (ROADMAP).
   *As shipped (2.5.0, 7c rounds 20–24):* an argument is converted to the
   child variable's declared type (`declaredValue`), and the conversion its
   value already carries goes with it (`carryConversion`): a child variable
   with no type bound to a caller's typed variable, through locals that only
   name it, to `each.value` of a typed collection (or `toset`/`tolist` of
   one), to a part of a declared object or tuple (`var.cfg.port`, read from
   the type whole, `type-tree.ts`), or to a conditional whose branches unify
   to a type (`conditionalType`), compares as that type, as Terraform's `==`
   does.
   Number text a `number` type kept as written, bound to a `string` variable,
   is the text Terraform writes for it (`decimalText`); text written as a
   string stays as written. The child refuses a comparison on a value
   converted twice that pluvian cannot write; on a number, bool or number
   text a conditional chose beside a branch whose type pluvian cannot tell,
   when the child variable has no type to convert it (written in the call,
   held by a local, or the call's own `for_each` element); and on number text
   (or a number pluvian cannot write) that a conversion on the way kept as
   written (`Carried.kept`, `mayDiffer`) where its type does not go with it
   (text built from it) — where it does (a `number` field of a typed
   `for_each`, read whole), it compares as its number: `"+5" == 5` — never on
   text no number spells, nor
   on a value whose route kept nothing: a `string`, `any` or `set(string)`
   variable, an object's text field and a map's keys keep nothing. Round 20
   recorded the values instead (`inheritKept`), which refused the same text
   in variables no type converted; round 22 refused any argument that named a
   variable, which passed versions and CIDRs under `denyLiteral`; round 23
   counted any declared type as a conversion, which passed card numbers and
   account IDs.
   *As shipped (2.5.0, n4):* a resource ref in an argument
   (`bucket = aws_s3_bucket.this.id`, inside a list or map, through a caller
   `local`, anywhere in the argument's expression, or passed on through
   nested calls) names the resource where it was WRITTEN: each instance
   records, per address, where the call's text names it, the scope keys the
   call bound, and what the module declares (`hcl/imports.ts`). A ref read
   through a bound variable or the call's `each.*` names the caller's
   resource; one in the module's own text (an attribute, a `local`) names
   the module's — also when both declare the address. A module resource's
   own `for_each` element is written by whoever wrote its collection. Only
   text whose writer is not tracked (an element of a collection a function
   built, `dynamic` content) is ambiguous when the module declares the address:
   both are could-not-evaluate (a middle module that declares it and passes
   it on stays ambiguous for its callee). An index on such a ref was written
   in the caller, so only a literal index is read; a list passed whole
   (`var.sgs`) keeps each ref's origin.
4. **Where you point pluvian** — with following, you point it at the **env
   repo** (the `module {}` calls) and it descends into the local module
   dirs. This finally makes the `env/{dev,prd}` layout — the one that gave
   `0 checks` — the *correct* target.

## Honest limits (state these in output/docs)

- Only **local** module sources are followed; remote sources are reported
  as not-followed (could-not-evaluate, ruleId `pluvian.module-following`),
  not silently passed.
- A caller input that can't be resolved leaves the module's `var`
  unresolved → the dependent check stays could-not-evaluate.
- `count` **on a module call** is honored only as a presence gate (`0` →
  skip; anything else, including unresolvable, → follow once); no per-index
  key expansion. (Resource-level `count = N` expands per index since v1.9.1,
  up to 10 000 instances since 2.5.0 — past that it is followed once, as many;
  the integration fixture `module-count-gate` pins the module-call behavior.)
- `for_each` is expanded only for a literal map or a var-resolved
  list/set; `toset(...)` and other compound calls, and var refs with no
  default, are followed once (no `each.*` bindings → degrade honestly).
- Nested module following is bounded by a path-stack of resolved dirs
  (a cycle is surfaced as a could-not-evaluate skip, not infinite
  recursion). Independent diamond paths (two modules calling the same
  module with different inputs) ARE evaluated per-path — the cycle guard
  is a current-path test, not a global visited set.
- `each.value.<field>` resolves when the `for_each` element is an object (a
  map of objects) — as a module argument and inside a resource's own
  `for_each` — since v1.9.1 (fixture `module-for-each-field`). Over scalars
  there are no fields, so the ref degrades to `could-not-evaluate`.
- This introduces **cross-file/cross-directory resolution** — a new class
  of complexity (and bugs). Built test-first, tranche by tranche, holding
  the "degrade to could-not-evaluate, never false-positive" line.

## Implementation tranches

1. **Local single-level following** — resolve `source`, thread literal
   inputs into `var.*`, normalize + evaluate the module's resources.
   (Covers the dogfooding cases: rds/vm/s3 `var.tags` + SG
   `var.allowed_cidrs`.) — **DONE v0.1.0**
2. **Traceable reporting** — `caller › module : resource` paths;
   per-instantiation trace labels `(module-label)` so two calls of one
   module are distinguishable in findings; per-instantiation dedupe. —
   **DONE v0.3.0**
3. **Non-followed modules surfaced** (doc 08 DoD, slice into tranche 2):
   remote/registry/git sources, sources that escape the scanned project,
   and missing module dirs are recorded as `ModuleSkip` notes and surfaced
   as `couldNotEvaluate` under the stable ruleId `pluvian.module-following`
   — never a silent `0 checks`. — **DONE v0.3.0**
4. **`count = 0`** disables a module (literal or var-resolving-to-0);
   followed silently (correct, no resources, no note). An unresolvable
   `count` is followed once (honest; no key expansion in v1). — **DONE v0.3.0**
5. **Bounded nested modules** (module → module), then `for_each` on
   modules (larger; its own effort). — **DONE v0.3.0**
   - Nested: `followModules` recurses; a path-stack of resolved absolute
     dirs bounds it (a self/mutual cycle surfaces as a
     `pluvian.module-following` could-not-evaluate, not infinite recursion).
     The trace accumulates the full chain: `env/prd › modules/outer/main.tf
     (db) › modules/inner/main.tf (inner_db)`.
   - `for_each`: a resolvable literal map or a var-resolved list is
     expanded per element — one module instance per key, `each.value` and
     `each.key` threaded into the module scope (the `SOLE_REF` resolver in
     `normalize.ts` now follows `each.value`/`each.key`). Trace carries
     `(module-label[element-key])`. An unresolvable `for_each` (`toset(...)`
     compound, `var.x` with no default) is followed once honestly — refs to
     `each.*` inside the module degrade to `could-not-evaluate` rather than
     false expansion. An empty resolved collection skips silently.
   - **As shipped (2026-12-04 note):** `each.value.<field>` and resource-level
     `count = N` expansion landed in v1.9.1 (CHANGELOG 1.9.1). Still out of
     scope: `count` per-index expansion on a MODULE call and compound
     caller-input resolution (honest degradation still applies).

## Definition of Done (per doc 07)

Test-first; violating **and** passing fixtures for a real env→module
layout (env calls a local module; caller inputs make a module resource
pass or violate); all gate subagents green; `docs/ROADMAP.md` updated.
