# Gate corpus

Terraform cases written by the step 7c gates (rounds 22–27), the 2.5.0 gate
round (step 8c, `cases-gate8c.json`) and the 2.5.1 fix for an `Allow` with
`NotPrincipal` (`cases-notprincipal.json`), each checked by the real engine
and compared with a recorded verdict. It is the fixed corpus
of the gate criterion (`docs/DECISIONS.md`, 2026-12-07): **no case may move
toward unsafe**:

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

Some cases carry `want` (the verdict their author expected; `V|C` means
either) or `note`. **These are not verified.** `main` disagrees with `want` on
about 40% of the cases that have one, many of them gaps in the ROADMAP.
Labelling the corpus against OpenTofu is step 10; until then the recorded
`main` verdict is the expectation.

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
fits), then `npm run corpus:update`. Every gate finding becomes a case. Ids
are unique, the checked folder holds at least one `.tf` file, and a spec only
declares rules: CI executes it, so review a spec as code (the test that checks
this is a tripwire, not a sandbox). A new case that does not run or evaluates
nothing — invalid HCL on purpose, say — needs `--allow-unsafe` to be
recorded.
