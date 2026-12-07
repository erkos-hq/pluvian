# Rethink brief — step 7c (2026-12-07)

Read this first in the next session. It replaces the "Next:" line of step 7c
in `docs/SESSION_HANDOFF.md`. The user stopped the gate loop after round 27:
there is no round 28 until a new path is decided.

**Update 2026-12-07.** The branch is archived and work restarts from `main`
(the user's decision; `DECISIONS.md`). The analysis below was reviewed the
same day, and every open question was decided ("Decisions" at the end).
Read that section before the directions above it, which it overrides.

## Where things stand

- Branch `fix/false-pass-p1-p2-n4`, one work-in-progress commit (`226fa85`)
  on top of `main` (`6042be9`, 2.5.0 step 7b). Pushed, not merged. Since
  2026-12-07 it is kept as the tag `archive/step-7c-round-27`; its docs were
  carried to `main`, its code, specs and CHANGELOG were not.
- Step 7c began as three fixes the 7b gates found: P1 (template directives
  and escapes), P2 (instance-aware associations), n4 (resource refs passed
  into modules), plus Azure NSG `access`/`direction`. Over 27 gate rounds it
  grew to +20,922/−1,009 lines over 191 files (source without tests:
  +6,112/−927). `hcl/normalize.ts` went from 3,122 to 6,048 lines;
  `hcl/imports.ts`, `template.ts`, `scalar.ts` and `type-tree.ts` are new.
- 2,226 tests pass; tsc, eslint, prettier, check-docs and Semgrep are clean.
  All three round-27 gates FAILED (findings below). They are recorded only
  here, not in `DECISIONS.md` or the ROADMAP.

## What keeps happening

- Rounds 1–23 were mostly about how a value reads: directives, heredocs,
  NFC, type conversion, `==`, `count`. Each round's fixes held, and the next
  round found another shape (`DECISIONS.md`, the 7c entries).
- Rounds 24–27 were about who wrote a value and whether it may be a
  constant once it crosses a module boundary. Each fix covered some readers
  (attributes, `dynamic` content, map keys, `each.value`, `count`, unkeyed
  calls, nested calls), and the next round found a reader it missed. Round
  26's fixes broke round 25's behaviour and added a quadratic slowdown.
- Many findings in each round were gaps `main` has too.

Round 27's open findings (`denyLiteral` silent passes unless noted):

- Two keys of a call argument that settle to the same text are kept as
  written and recorded as nothing, so the next call passes them (test
  HIGH-1, security HIGH-1; `main` flags it by accident).
- `each.value.<field>` over an element written as a reference
  (`{ k = local.obj }`) no longer resolves, so
  `var.c ? each.value.pw : var.pw` passes (a round-26 regression; quality
  HIGH, test MEDIUM-1).
- A key recorded as one that may be a constant is lost after the next call
  (test MEDIUM-2), and a key whose condition names no `var`/`local`
  (`terraform.workspace == "prod" ? "S3cret" : "x"`) passes through a call
  made inside a module (quality MEDIUM). `main` passes both too.
- Performance: `substituted` scans every inserted part on every read (a
  70 KB file takes 57 s, `main` 3.6 s); a shared element list is serialized
  once per instance (7.9 s, `main` 1.2 s).
- Gaps `main` shares, not yet in the ROADMAP:
  `for_each = toset([var.c ? local.fb : var.pw])` is never expanded; a
  `dynamic` iterator's `.key` over constant keys passes at the root;
  `var.c ? each.value[0] : var.other` passes.

## Diagnosis — to test, not settled

1. **Text crosses scopes.** Module arguments and `for_each` elements travel
   as HCL text and are read again wherever they land. Who wrote the text and
   what it means there has to be rebuilt by each reader: import tables, text
   sets, memos keyed by text, reserved variable names used as markers. Every
   reader is its own path, so a fix to one path leaves the others open.
2. **An unknown passes by default.** A value pluvian cannot read is taken
   as a reference, and references pass. "May be a constant" is opted in path
   by path, so any path that was missed is a silent pass: an allow-by-default
   design patched with exceptions.
3. **The gate criterion does not converge.** The gates search all of
   Terraform adversarially, and a round passes only when all three find
   nothing, gaps `main` shares included. With unbounded inputs that is never
   reached.

## Directions to evaluate

1. **Flip the default.** For `denyLiteral`-style rules, a value passes only
   when pluvian can show it is not written in the file (a resource
   attribute, a variable with no value, a data source). Anything it cannot
   classify is could-not-evaluate. Silent passes become a precision cost;
   measure that cost on the 60-project snapshot before deciding.
2. **Evaluate where the value is written.** Evaluate a module argument in
   the caller into an abstract value (known, or unknown with "may be a
   constant" and the resources it names) and bind that in the child, never
   text. This is how Terraform works, and it removes provenance by text. It
   needs a parser for the expressions inside `${…}` — pure TypeScript, within
   the ADR.
3. **Change the gate criterion.** A round passes when there is no regression
   against `main` on a fixed, growing corpus whose expected verdicts are
   checked against Terraform. New gaps `main` shares go to the ROADMAP.
4. **Decide what to do with the branch.** Restart from `main` with the new
   design, keeping the parts that stand alone (likely `template.ts`,
   `scalar.ts`, P2's per-instance associations) and the tests; or refactor
   the branch in place.

## Decisions for the user, before any design

- Which directions, and does 2.5.0's scope change?
- How many more could-not-evaluate findings on real code are acceptable?
- What must a gate round show to pass?
- Keep the branch or restart from `main`?

## Assets

- The branch's tests (113 test files) and integration fixtures, on the tag
  `archive/step-7c-round-27`.
- The 7c decision entries (`docs/DECISIONS.md`), `docs/LESSONS.md`, and the
  ROADMAP's section "Gaps recorded by the step 7c gates (archived branch)",
  all carried to `main`.
- Gate corpora and harnesses, saved outside the repository in
  `~/pluvian-gate-corpus/` (on the maintainer's machine; not in git). Its
  `README.md` explains the layout and how to run the harnesses.
  `scratchpad.tar.gz` holds all of it (about 167,000 files); the parts below
  are already unpacked under `scratchpad/`:
  - `diff7b/snap.ts` — the 60-project snapshot (project list in
    `fix17/dirs.txt`). 58 of the 60 are pluvian's own integration
    fixtures, plus `demo` and the example: it catches regressions, but it
    is not real code. Only the step 8 dogfood repos measure real code.
  - `fix24/rerun.sh` and `fix24/vdiff2.py` — the 850 cases from gate
    rounds 22–23 (their case folders are only in the archive).
  - `gate25`, `gate26` and `gate27` — the security gates' batches and
    harnesses (`h/`).
  - `r26` and `r27` — the test gates' probe cases.

## How to work in the next session

- The open questions were decided on 2026-12-07 ("Decisions" below); the
  plan is step 8 onward in `docs/SESSION_HANDOFF.md`.
- Prototype the chosen direction against the dogfood repos, the 60-project
  snapshot and the 850 cases before running any gate round.

## Review and revised recommendation (2026-12-07)

An Opus session analysed this brief and an independent Fable 5.2 agent
checked that analysis against the repository (read-only; probe scripts were
in the session scratchpad, not kept). What came out:

- **The official parser already reads expressions.** `@cdktf/hcl2json`
  0.21.0 exports `getExpressionAst`, the official HCL parser's typed tree for
  one expression. pluvian imports only `parse`. Directives come back as
  conditionals, heredocs parse, after the first call it takes about 0.1 ms.
  The route that works is to wrap `parse()`'s rendered string as a heredoc
  (quote-wrapping fails: `parse()` has already decoded escapes); about 55
  shapes then gave the same tree as the source. `parse()`'s string is the
  better input, since it has already applied escapes, `<<-` indentation and
  `~`. Still hand-written, about 50–100 lines: a delimiter that cannot
  collide, `$${`/`%%{` decoding, escapes and NFC for strings nested in
  `${…}`, untyped nodes (parentheses, object keys) as unknown, a depth guard
  (2,000 nested parentheses throw; once the Go runtime then crashed the
  process). The function is async, so trees are built in the parse stage.
  Objects and tuples reach pluvian as JSON, so duplicate keys and number
  precision are lost before any tree. The upstream project is archived
  (ADR), and this deepens reliance on it. So Direction 2 does not need a
  parser of its own; its hard part is the abstract evaluator and the scope
  binding.
- **Direction 1 as first proposed was unsound.** "A `resolvedRef` passes"
  fails: `main` sets it with an unanchored regex (`normalize.ts`,
  `RESOURCE_REF_AT_BOTTOM`), also on `terraform.workspace == "prod" ?
  "S3cret" : "x"`, `"S3cret-${aws_kms_key.k.id}"` and the escaped literal
  `"$${aws_db_instance.y.password}"`. The flip must match the whole
  expression against one anchored resource or data reference. Through a
  module, `main` gives a legitimate `pw = var.rootpw` and an unknowable
  `pw = each.value` the same placeholder variable, so both pass or both
  become could-not-evaluate unless `call-args.ts` changes. Also: values
  routed to `lists`, `default = null`, and `.tfvars` (not read; `main`
  shares that hole, so the rule reads "not written in the `.tf` files").
  Estimate: 150–300 lines plus the `call-args.ts` change, not 50–100. A
  could-not-evaluate result still exits 0, so the flip makes these values
  visible but does not block them.
- **Step 7d was missing from the first analysis** (functions of constants
  for `denyLiteral`, scheduled before step 8; the user's round-24 decision).
- **A floor for P1 on `main`:** treat any string containing a live `%{` as
  unresolved. It errs only toward could-not-evaluate.
- **The gate criterion (Direction 3) needs an oracle** for expected verdicts
  (no `terraform` or `tofu` binary is installed) and absolute time budgets,
  not only a factor of `main`.

Revised recommendation (not decided):

1. Ship 2.5.0 from `main`. Run step 8 (dogfood) first: it is the only
   measurement on real code.
2. Prototype the strict flip for `denyLiteral` (anchored single reference,
   with the `call-args.ts` change) and the `%{` floor; measure them on the
   dogfood repos. They join 2.5.0 only if the cost is acceptable and they
   pass one bounded gate round under the new criterion; otherwise 2.6.0.
3. Move P1, P2, n4 and 7d to 2.6.0. Under the flip a function of constants
   is could-not-evaluate, not a pass; 7d's exclusions (`uuid()`,
   `timestamp()`, `file()`) are an evaluation problem Direction 2 solves.
4. 2.6.0: Direction 2 on `getExpressionAst`, designed first and prototyped
   against the corpus before any gate round.
5. Gate: a fixed corpus; no case moves toward unsafe; an oracle for
   expected verdicts; absolute time budgets; only findings in code the
   change touched block; gaps `main` shares go to the ROADMAP; every
   finding becomes a corpus case.
6. Possible 2.6.0 item: an opt-in setting that fails the build on
   could-not-evaluate for secret rules.

## Decisions (2026-12-07, all taken)

Each is recorded in full in `docs/DECISIONS.md` (2026-12-07 entries); the
plan that follows from them is step 8 onward in `docs/SESSION_HANDOFF.md`.

1. **Restart from `main`.** The branch is archived as the tag
   `archive/step-7c-round-27`; its docs were carried over (#85).
2. **Scope.** P1, P2, n4 and the general 7d move to 2.6.0, on the redesign.
   A narrow 7d (`jsonencode({…})` with a literal under a secret-like key is a
   violation) is a 2.5.0 candidate, with the `denyLiteral` flip and the `%{`
   stopgap.
3. **Order.** Dogfood baseline on `main` first; the three candidates are
   prototyped and measured against it; accepted ones get one gate round; a
   candidate that does not pass goes to 2.5.1 and 2.5.0 ships without it.
4. **The bar for more could-not-evaluate.** Zero false violations; a
   could-not-evaluate that hid a real literal or is genuinely ambiguous is
   fine in any number; one on a plainly safe value at most 1 in 10 secret
   attributes, and never a shape found in 3 or more repos.
5. **The gate.** The standard gate, plus: no unsafe move on a fixed corpus;
   absolute time limits; only regressions and silent passes in the change's
   own code block; at most 3 rounds, then re-plan. Expected verdicts come
   from OpenTofu (labelling only, never shipped) or, where it cannot answer,
   from hand labels with a reason. The labelled corpus is committed under
   `packages/cli/tests/corpus/`.
