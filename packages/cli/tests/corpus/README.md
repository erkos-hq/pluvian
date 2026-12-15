# Gate corpus

Terraform cases written by the step 7c gates (rounds 22–27), the 2.5.0 gate
round (step 8c, `cases-gate8c.json`) and the 2.5.1 fix for an `Allow` with
`NotPrincipal` (`cases-notprincipal.json`), each checked by the real engine
and compared with a recorded verdict. It is the fixed corpus
of the gate criterion (`docs/DECISIONS.md`, 2026-12-07): **no case may move
toward unsafe** against its expected verdict. A rule that OpenTofu labelled
(below) may move to any verdict its label allows, or a stricter one; for any
other, the expectation is the recorded verdict, and these are moves toward
unsafe:

- a violation becoming a pass or could-not-evaluate, or a could-not-evaluate
  becoming a pass;
- a violation weakening: block → approval → warning;
- fewer checks running than before;
- a case that now errors, or one that errored and now runs without failing;
- a case removed from the corpus.

```sh
npm run test:corpus                        # the CI check
npm run corpus:update                      # record new verdicts, then read the diff
npm run corpus:update -- --allow-unsafe    # also record moves toward unsafe
```

`corpus:update` refuses a move toward unsafe without `--allow-unsafe`. Say
why in the pull request when you use it. With no `baseline.json` it records
nothing unless you pass `--init`.

## Contents

- `fixtures/cases-<set>.json` — one case per line: `id`, `spec`, `root` (the
  folder checked), `files` (paths relative to the case, so modules beside the
  root travel with it).
- `fixtures/specs.json` — the specs the cases share.
- `fixtures/baseline.json` — per case, how many checks passed, and how many
  violations (`v` block, `a` approval, `w` warn) and could-not-evaluate (`c`)
  results each rule, resource and file gave. Recorded from `main` at
  `decac59`, re-recorded with the `denyLiteral` flip (2.5.0), which moved
  1,784 cases (none toward unsafe); the step 8c cases and the `NotPrincipal` ones
  were added on top. Six cases record `ParseFailed`: most look like slips made while
  writing them, so they test only that the parser rejects them.
- `gate.corpus.ts` — the CI test. It has its own Vitest config, so it neither
  counts toward coverage nor runs with the unit suite.
- `labels.corpus.ts` — runs with it: each `P` in `labels.json` must still be one
  the oracle would give, from the engine's tables as they are now. No OpenTofu
  is needed, as the oracle gives `P` without a plan.

- `fixtures/labels.json` — per case and rule, what OpenTofu says the rule
  should give: `V` (a violation), `P` (a pass), `C` (could-not-evaluate) or
  `V|C` (either: it fails for some inputs). Written by `npm run corpus:label`
  (`scripts/oracle/README.md`), which runs by hand, never in CI. A rule it
  cannot answer has no label.
- `fixtures/hand-labels.json` — a label for a rule the oracle cannot answer
  (`scripts/oracle/README.md`, "What it does not label"), per case and rule:
  `{ "label": "V", "why": "…" }`. The reason says what decides the verdict:
  for a rule OpenTofu can plan, what the pinned version planned in the worlds
  that decide it; for a graph rule, the edges the case declares. The gate
  reads it with `labels.json` (`readLabels`), and refuses a label of either
  file that is not `V`, `P`, `C` or `V|C`, a hand label with no reason, and
  one where the oracle gives a label: when the oracle learns a rule, its
  hand label goes.

Some cases carry `want` (the verdict their author expected; `V|C` means
either) or `note`. **These are not verified**, and the gate does not read
them: where a label exists, it is the answer.

## Labels and the gate

A move toward unsafe on a labelled rule is allowed when the rule's verdict
changes to one its label allows, or a stricter one: a violation becoming
could-not-evaluate on a `V|C` rule, a violation becoming a pass on a `P` rule.
`corpus:update` and the CI test print the label beside each move. A move
within one verdict (a block becoming a warning, fewer violations on one
resource) is judged against the baseline, as are rules without a label, the
checks that run, and errors.

So the labels can let a change through: review a change to `labels.json`
or `hand-labels.json` as you would one to `baseline.json`. A pull request
that changes the engine does not change the labels, but for one that changes
its tables of what a rule judges (`src/engine/scope.ts`), which the oracle
reads: run `npm run corpus:label` for it. One that changes the labels says
which moved, and why.

## What is not here

- Most of the engine: the specs use 9 of its condition kinds, besides a few
  step 8c cases that run whole presets. This guards the area steps 7c and 8
  changed; the unit tests and the dogfood run cover the rest.
- Large performance inputs (over 20 KB) are left out, so the corpus does not
  check the gate's time limits. Those are measured separately.
- Duplicates (same spec, root and files) were dropped.
- The raw material is on the maintainer's machine
  (`~/pluvian-gate-corpus/`, not in Git). The security-gate cases (rounds
  24–27) share one spec, the widest of that round's harnesses.

## Adding a case

Add a line to a `cases-*.json` file (and a spec to `specs.json` if none
fits), then `npm run corpus:label -- --only <id prefix>` and
`npm run corpus:update`. Every gate finding becomes a case. Ids
are unique, the checked folder holds at least one `.tf` file, and a spec only
declares rules: CI executes it, so review a spec as code (the test that checks
this is a tripwire, not a sandbox). A new case that does not run or evaluates
nothing — invalid HCL on purpose, say — needs `--allow-unsafe` to be
recorded.
