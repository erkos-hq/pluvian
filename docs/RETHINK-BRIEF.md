# Rethink brief — step 7c (2026-12-07)

Read this first in the next session. It replaces the "Next:" line of step 7c
in `docs/SESSION_HANDOFF.md`. The user stopped the gate loop after round 27:
there is no round 28 until a new path is decided.

## Where things stand

- Branch `fix/false-pass-p1-p2-n4`, one work-in-progress commit on top of
  `main` (`6042be9`, 2.5.0 step 7b). Not pushed, not merged.
- Step 7c began as three fixes the 7b gates found: P1 (template directives
  and escapes), P2 (instance-aware associations), n4 (resource refs passed
  into modules), plus Azure NSG `access`/`direction`. Over 27 gate rounds it
  grew to +11,166/−1,009 lines. `hcl/normalize.ts` went from 3,122 to 6,048
  lines; `hcl/imports.ts`, `template.ts`, `scalar.ts` and `type-tree.ts` are
  new.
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

- The branch's tests (113 test files) and integration fixtures.
- The 7c decision entries (`docs/DECISIONS.md`), `docs/LESSONS.md`, and the
  ROADMAP's OPEN items.
- Gate corpora and harnesses, saved outside the repository in
  `~/pluvian-gate-corpus/` (on the maintainer's machine; not in git). Its
  `README.md` explains the layout and how to run the harnesses.
  `scratchpad.tar.gz` holds all of it (about 167,000 files); the parts below
  are already unpacked under `scratchpad/`:
  - `diff7b/snap.ts` — the 60-project snapshot (project list in
    `fix17/dirs.txt`).
  - `fix24/rerun.sh` and `fix24/vdiff2.py` — the 850 cases from gate
    rounds 22–23 (their case folders are only in the archive).
  - `gate25`, `gate26` and `gate27` — the security gates' batches and
    harnesses (`h/`).
  - `r26` and `r27` — the test gates' probe cases.

## How to work in the next session

- Plan first, with Opus. No code until the user has decided the questions
  above; the `grilling` skill fits.
- Prototype the chosen direction against the 60-project snapshot and the
  850 cases before running any gate round.
