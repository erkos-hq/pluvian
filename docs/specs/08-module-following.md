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
   `could-not-evaluate` noting the module was not followed). The folder is
   the one that Terraform and OpenTofu plan (see "Which folder is planned").
2. **Find the module's `.tf` and `.tf.json` files** (existing `findTfFiles`).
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
| Local relative `source` | Registry / git / archive sources (surfaced); a path with an expression or an invalid character in it, or into a `.terraform` folder (surfaced) |
| Literal caller inputs → `var.*`; sole-ref caller inputs (`var.y`) | Caller inputs that are unresolved compound expressions |
| One level + **nested modules** (recursive, cycle-bounded) | Re-entering a dir already on the current path (surfaced) |
| `count = 0` skip (literal or var-resolving-to-0) | `count` per-index expansion **on a module call** (followed once, honest — resource-level `count = N` does expand, v1.9.1) |
| `for_each` over a literal map or var-resolved list/set | `for_each` that is a `toset(...)` compound or unresolvable var (followed once, no `each` bindings) |
| `each.value` / `each.key` and `each.value.<field>` (a map-of-objects element) threaded into module scope — as shipped v1.9.1 | `each.value.<field>` on a scalar element (it has no fields); other compound `each` expressions |

Every out-of-scope case degrades to **could-not-evaluate** (or a skip
note) — never a false verdict. Nesting may be extended to a bounded depth
in a later tranche.

## Which folder is planned

pluvian reads for a local module the folder that Terraform and OpenTofu plan. What
is said here was tried with Terraform 1.17.3 and OpenTofu 1.13.11, which agree
unless it says otherwise.

**From the `source`** (`hcl/module-folder.ts`):

- The path starts in the **real folder of the caller**. So `../n`, in a module that
  is called by a link, is beside the module and not beside the link.
- `\` in a source is `/`, on every system.
- A source with an expression in it (`"./${var.name}"`) is could-not-evaluate, also
  if there is a folder with that very name. OpenTofu puts in the value of a
  variable; Terraform does so only for one with `const = true`. An expression with
  only constants in it is worked out by the parser, and is followed. An escaped
  `$${` counts as an expression.
- A source with a character that is no valid text is could-not-evaluate.
- A link by `/proc/self/…` or `/dev/fd/…` leads to another place for each program. And
  where a whole path is longer than the system takes, a link on it cannot be read, but
  the system can still follow it. So it is with a link whose own text has bytes that are
  no valid text. In these cases a module is could-not-evaluate. For a root, or for a
  file that is read, the check stops (`ParseFailed`).

**From what `init` has left** (`hcl/installed-modules.ts`). `init` keeps a list of the
modules of a root in `.terraform/modules/modules.json`, with the folder of each. The
tools go by the folder in that list for as long as the `source` in it is the one in
the call. `init` does not correct such a folder if it exists; `init -upgrade` and
`get -update` do. So for each call that pluvian follows:

| The list has for the module | Then |
|---|---|
| the same source and the same folder, or nothing | it is followed |
| the same source and **another folder**, whether that one is there or not | the check stops |
| another source | it is followed: the entry is from before the call was changed, and `init` writes it anew. It does not count |

What the list has below a module counts only if the module itself is in it with the
same source.

The check also stops for a list that the tools could not read, or that has something
twice, and for a folder that is not written in its shortest form (but for a `/` at the
end): `init` writes no other. Letter case in the names of the fields does not count, as
in the tools.

**From what `init` writes** (`hcl/data-folder.ts`). `init` writes and deletes files in
`.terraform`, also through a link. So the check stops if `init` would write through a link
there to what is read, or delete it: a module, the root, or a `.tf` or `.tfvars` file in
one of them. A link in `modules` with the name of a module does not count, as `init`
deletes the link and not what it leads to. The check stops too:

- if a file that is read is a link into a `.terraform` folder;
- if that cannot be found out: there are too many links on the way, a path is too long or
  no valid text, there are more than 20,000 files in `providers`, or a link in
  `.terraform` goes by `/proc/self/…`.

A `source` that leads into a `.terraform` folder is could-not-evaluate, before `init` and
after it.

To stop is an error of its own (`DataFolderInvalid`, exit code 2), not a finding: no
rule is behind it, and an ignore comment cannot waive it. The message names what is
wrong and what to do: delete `.terraform`, do not commit it, run `init` again, and select
the workspace again, as that choice is kept there too. For a file that is a link into
that folder it says to put the file itself in its place. A project without `.terraform`,
or with one as `init` writes it, gives the same verdicts.

`TF_DATA_DIR` gives `.terraform` another place. It is set outside the project, as
`TF_VAR_*` is, and pluvian does not know it.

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
   expanded) has no `each.*`. Carried: a compound argument that does not
   settle to a plain value (`merge(var.tags, { … })`) is still read in the
   child's scope (ROADMAP, "Compound module-call arguments").
   *As shipped (2.9.0):* an argument that reads a text which the caller
   itself was given is marked (`argumentGiven`, `outside.ts`), and so is the
   element of a `for_each` that reads one. The mark is the argument bound a
   second time, in the caller's scope without such texts (`withoutGiven`,
   `without-given.ts`). What says which environment or region a resource is
   in is worked out in that scope too, so it does not go by what the module
   in between worked out with its own names. The bound value, and so every
   other rule but `denyNonApprovedRegion` (which reads that region), is as
   before.
   *As shipped (2.5.1):* the rules on `terraform` settings do not judge each
   call on its own. A root and the modules it calls are one configuration:
   only the root's backend counts, and a version the root pins counts for its
   modules (the settings rules in `engine/evaluate.ts`). Where the root does not
   pin one, each call is judged on its versions as before. A provider needs a
   version only where it is in use (`hcl/providers.ts`). A root is asked for
   one that a module uses without pinning it, but a root without a `terraform`
   block only if no module with such a block uses it. A module that is off
   (`count = 0`) is read for this too, and for nothing else.
4. **Where you point pluvian** — with following, you point it at the **env
   repo** (the `module {}` calls) and it descends into the local module
   dirs. This finally makes the `env/{dev,prd}` layout — the one that gave
   `0 checks` — the *correct* target.

## Honest limits (state these in output/docs)

- Only **local** module sources are followed; remote sources are reported
  as not-followed (could-not-evaluate, ruleId `pluvian.module-following`),
  not silently passed. So is a local one that does not tell which folder is
  planned ("Which folder is planned", above).
- A caller input that can't be resolved leaves the module's `var`
  unresolved → the dependent check stays could-not-evaluate.
- `count` **on a module call** is honored only as a presence gate (`0` →
  skip; anything else, including unresolvable, → follow once); no per-index
  key expansion. (Resource-level `count = N` expands per index since v1.9.1;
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
