# 11 — VS Code Extension (in-editor findings)

Status: **BUILT, and published on the Marketplace and Open VSX** (P1
2026-09-03, P2 2026-11-24, P3 since). `packages/vscode` has diagnostics,
watchers, command, status bar, staged-closure VSIX packaging + smoke gate in
CI. ~~Designed, not built.~~
~~Build is gated on the rebrand name decision~~ (superseded 2026-09-01 —
pluvian locked; manifest name `pluvian-vscode`, publisher `erkos`,
marketplace id `erkos.pluvian-vscode`). Everything below is the as-built
design; deviations from the original text are marked inline.

## The problem

pluvian today has two surfaces: the CLI (`npx @erkos/pluvian@2 init/check`) and CI
(SARIF in GitHub/GitLab). Both are pipeline-shaped — findings arrive after a
commit or a push. The gap is the edit loop: the moment an LLM (or a human)
writes `publicly_accessible = true`, there should be a squiggle in the editor,
not a red CI job an hour later. The extension closes that loop with zero new
concepts — same engine, same spec, same verdicts.

## Non-goals

- **Not a spec editor.** `.pluvian/spec.ts` stays authored in TypeScript with
  existing tooling; the extension does not validate rule DSL as you type
  (beyond what a TS language server already gives for free).
- **Not a Terraform language server.** No completion, no formatting, no
  `terraform validate` — Terraform's own extension owns that. We only produce
  diagnostics.
- **Not an auto-fixer.** The engine is a judge, not a rewriter. The one
  mutation offered is the `# pluvian:ignore` directive (a deliberate human
  decision, which is the product's thesis).

## Architecture

One monorepo package:

```
packages/vscode/
  src/extension.ts       # activate: watchers, command, status bar
  src/engine-bridge.ts   # import { check } from the engine package
  src/diagnostics.ts     # CheckReport → vscode.Diagnostic[]
  src/codeactions.ts     # quick-fix: insert `# pluvian:ignore <ruleId>`
  esbuild.js             # bundle extension host code
```

### Engine delivery: bundled, in-process

The extension runs the engine **in-process in the extension host** by importing
the same library the CLI uses:

- `check(projectRoot, engineVersion)` (`packages/cli/src/cli/check.ts`) is a
  clean async `Result<CheckReport, EngineError>` with no process-state —
  directly callable from the extension host (Node runtime).
- Dependencies are Node-compatible already: `jiti` for spec loading,
  `@cdktf/hcl2json` (WASM) for parsing. No subprocess, no `npx` spawn, no
  user-side Node/npm requirement.
- **Prerequisite change:** the engine package's `exports` currently surfaces
  only the DSL (`src/index.ts`). The extension needs `check` (and the
  `CheckReport` / finding types) exported from the package index — a small,
  additive public-API change, itself version-bearing (its own release).

Rejected alternatives:

- **Spawn the user-installed CLI** (`pluvian check --format json`) — respects
  the pin exactly, but requires local install (breaks the zero-friction
  thesis), adds process plumbing, and introduces CLI/extension version skew as
  a failure mode.
- **LSP server** — overkill for a push-diagnostics linter; VS Code is the only
  targeted editor. Revisit only if a second editor (Neovim/Helix) becomes a
  real request; the bridge layer keeps that door open by isolating
  `CheckReport → Diagnostic` mapping.

### Coexistence with the CLI

Not either/or — both are faces of one engine package:

```
@pluvian/<name> (npm)
   ├── bin/<name>            # CLI: npx init/check — CI, terminal, pipelines
   └── library export        # VS Code extension imports the same check()
contract shared by both: pluvian.json pin + .pluvian/spec.ts + # pluvian:ignore
```

CI keeps `npx … check`; developers get squiggles in-editor. The engine is
identical, so the same files give the same verdicts. A `.tfvars` file that is
not committed is not there in CI, and then the two can differ.

## Behavior

| Trigger | Action |
|---|---|
| `.tf` or `.tf.json` file save/open (debounced ~500ms) | full `check()` run on the workspace project; diagnostics pushed to all open editors of such files |
| `.tfvars` or `.tfvars.json` file change | re-run (it can set the variables of a root) |
| Change of a `.terraform` folder, of what is directly in it, or of its list of modules | re-run (it can stop the check, and deleting the folder helps) |
| `.pluvian/spec.ts` or `pluvian.json` change | re-run (spec edits must reflect immediately) |
| Command: `<name>: Check Project` | force run; summary in output channel |

- Full-project runs (not single-file): module-following, graph conditions, and
  project-level conditions (`requireResource`) are only correct over the whole
  root set. Debounce + the engine's measured speed (~195ms / 1200 resources)
  make this cheap enough for save-triggered runs.
- Findings carry `file:line` (block start) — maps 1:1 to `vscode.Diagnostic`
  ranges. Project-level findings (`<project>:0`) surface only in the output
  channel / status bar, mirroring the SARIF zero-location convention.
- Trace suffixes (`env/prd › modules/rds/main.tf (db_bad)`) ride in the
  diagnostic `source`/`relatedInformation`, not the range.

### Severity mapping

| Engine outcome | VS Code severity |
|---|---|
| violation, `block` | Error |
| violation, `warn` | Warning |
| `require_approval` | Information (+ approvers in message) |
| couldNotEvaluate | Hint (`?` — visibility discipline preserved); a second line says which value is missing, if that is known |
| couldNotEvaluate, the rule has `onCouldNotEvaluate` | Error for `block`, Information for `require_approval` (+ approvers in message); shown also if `pluvian.showCouldNotEvaluate` is off, as it changes what CI does |
| ungoverned | Hint, behind an off-by-default toggle |
| waived by an ignore comment | none: the number is in the status bar's tooltip, and the output channel lists each with its reason |

Status bar item: `✓ n · ✗ n · ? n` (passed / violations / could-not-evaluate),
clicking checks the project again. The report of each project goes to an output
channel — the terminal renderer's information model. `⚠ n` is appended (on a warning
background) when `n` projects failed to run — see the next section.

### When a check cannot run

A check that fails operationally — a `.tf` that does not parse (the usual case:
a half-typed line), an invalid `pluvian.json`, a spec that does not load — is
not "no findings", and must not look like it. State is kept per project
(`project-state.ts`); the failing check:

- **keeps the last successful findings** on screen (their lines can drift while
  the file is being edited), so one broken file never blanks the workspace;
- puts an **Error on the file to fix** (`errors.ts`): the failing `.tf` at the
  range HCL reports (`file:line,col-line,col`), or `pluvian.json` / the spec file
  for config and spec failures, or what is wrong in a `.terraform` folder. Its `source` is `pluvian (check failed)` — not
  `pluvian`, so the ignore Quick Fix (which acts only on `pluvian` findings and
  rule ids) never offers to ignore a syntax error;
- shows `⚠ n` on the status bar, with the project and reason in the tooltip and
  whether earlier results are still shown;
- **interrupts only a check the person asked for**: the `Check Project` command
  gets a popup; startup and file-change runs never do (a half-typed file would
  otherwise raise one per save). The popup has **fixed wording** — no repository
  text — because a notification renders `[text](command:…)` as a clickable link
  and a file or directory name can spell one (the pin-mismatch notice quotes the
  pin only when it is an exact version, for the same reason). The reason is on the
  file and in the output channel, behind a "Show output" button;
- **shows repository text inert and short** everywhere else (`inert.ts`) —
  failure messages, finding messages, the output channel, the tooltip:
  terminal/bidi/invisible characters become visible escapes, a name or first
  line cannot forge a second line, and a message is cut at a bound, so a 2 MB
  one-line parse error cannot reach the diagnostic, the tooltip or the log;
- **withholds the ignore Quick Fix** while any failing project contains the
  file: the findings on screen predate the edit that broke it, so an ignore
  inserted at their line could land on a different block;
- **never shows a stale result as current**: an unexpected exception inside a
  check (a bug, not a verdict) becomes the same failed state — Error on
  `pluvian.json`, `⚠` in the status bar, the stack in the output channel — and
  the sweep carries on with the other projects (`project-run.ts`).

Checks are serialized (`serial-runner.ts`): a save that arrives while one is
running queues exactly one more run — otherwise the save that *fixes* the file
could be dropped and leave the Error on screen. Diagnostics are redrawn after
every project, so the screen never lags the state the Quick Fix guard reads. A missing spec file is reported
on `pluvian.json` (its `"spec"` names it), not on the file that is not there.

The next check that runs replaces the kept findings and clears the error. The
engine's `ParseFailed` carries only the first failing file, so a second broken
file shows up once the first is fixed.

### Version pinning

`pluvian.json` pins an engine version (`enforceVersion`). The extension knows
both the pin and its bundled engine version:

- pin satisfied by bundled engine → run, silent.
- pin ≠ bundled → **run anyway**, and say so for as long as the two differ (2.7.0):
  "pluvian.json pins 2.5.8, the editor checks with 2.7.0", and what to do: the `update`
  command of the bundled version if the pin is older or not exact, an update of the
  extension if it is newer (`pin.ts`). Never silently diverge; never refuse to run.

It is said in three places:

- **the tooltip of the status bar**, which is there also without a finding. With
  several projects it names the first five that differ;
- **the hover on a finding**, by a hover provider and not in the diagnostic's message:
  the Problems panel would have it once for each finding. It is for the project whose
  finding it is (`pinOfFinding`). It is Markdown, with each version and the command as
  code: as plain text, VS Code makes a mail link of `pluvian@2.7.0`;
- **a notification**, once for each project and pair of versions. What was shown is kept in
  the state of the workspace, so it does not come back with each start or each
  change of the branch.

### Quick fix: ignore directive

The only code action: on a finding, offer *Insert `# pluvian:ignore`* — inserts
`# pluvian:ignore <ruleId>: <reason placeholder>` on the block, which the
engine already honors on the next run (matched by the exact file or module
trace and the block-start line). The reason placeholder forces the human to justify —
the directive is a decision, not a dismiss button. Several findings on one
block take one directive each. An ungoverned hint gets no Quick Fix: it is no
rule's finding, so there is nothing to ignore. `quick-fix.test.ts` applies the
fix to violations, could-not-evaluate findings, a finding in a module file and a
module that was not read, and runs the engine again: the finding must be gone.
One block has commented-out copies above it: the fix must land on the real one.

## Versioning

**Lockstep with the engine.** Extension version == bundled engine version,
cut from the same tag. One product, one number; `pluvian.json` pin semantics
stay coherent ("extension bundles 1.9.38, your pin ≥1.9.30 ✓"). Cost: an
extension-only UI fix bumps a number that *looks* like an engine change —
the changelog entry says "extension-only". (Independent extension semver was
considered and rejected: two numbers to juggle, more frequent pin-mismatch
warnings, no upside for a single-engine product.)

## Deployment / distribution

1. **Build:** `vsce package` (esbuild-bundled, `.vscodeignore`-trimmed VSIX).
2. **Publish (CI):** `release.yml`, lockstep with the npm release tag. One job
   builds and smoke-tests the VSIX with no credential; `publish-marketplace`
   (`vsce publish --oidc`) and `publish-open-vsx`
   (`ovsx publish --trusted-publishing`, with the store's address fixed by
   `--oidcAudience`) wait for the gate and upload that same file. They use no
   stored token: each store trusts `release.yml` run in the `extension-stores`
   environment.
3. **Marketplace + Open VSX** (`ovsx publish`, its own registration) — covers
   VSCodium, Cursor, and Windsurf users, which is where AI-Terraform authors
   disproportionately are.
4. **VSIX attached to the GitHub release** for manual/sideloading.

## Phasing

- **P1 (MVP): ✅ DONE (2026-09-03).** export `check` + finding types from
  the engine package index (PR #14, version-bearing 2.1.0); `packages/vscode`
  (esbuild glue-bundle, staged-closure packaging via `scripts/package.mjs`,
  smoke gate via `scripts/smoke.mjs`); diagnostics + command + status bar;
  bridge proven in-process against `demo/`. *Deviation from plan: engine
  delivery is "staged real files in the VSIX", not a single esbuild bundle —
  see the packaging scripts; the jiti alias and hcl2json WASM require real
  files.*
- **P2:** ignore Quick Fix; ~~ungoverned/couldNotEvaluate visibility toggles
  *(the toggles shipped in P1 via settings; the Quick Fix and multi-root
  remain)*~~; ~~multi-root workspaces~~ (**DONE 2026-11-23, v2.3.0**: multi-root
  AND nested discovery — `discoverProjects()` finds projects per workspace
  folder or nested under an opened parent, activation via
  `workspaceContains:**/pluvian.json`, per-project isolated runs with
  aggregated diagnostics/status; pure discovery module unit-tested). The
  ignore Quick Fix ~~remains the open P2 item~~ (**DONE 2026-11-24,
  v2.4.0**: `Cmd+.` on a finding inserts a rule-scoped
  `# pluvian:ignore <ruleId>: <reason>` above the block — pure
  `codeactions.ts` + provider wiring; never the suppress-everything form;
  the reason placeholder is mandatory by design). **P2 is complete.**
- **P3: ✅ DONE.** CI publish pipeline (Marketplace + Open VSX), listing
  icon/README. `README.md` is the store page; `readme.test.ts` ties it to the
  manifest's commands and settings.

## Open decisions (at build time)

- ~~Placeholder publisher/id if rebrand still unresolved when P1 starts~~
  (resolved: `erkos` / `pluvian-vscode`).
- Whether couldNotEvaluate diagnostics default-on in-editor or output-channel
  only — **resolved 2026-09-03: default-on, severity Hint** (setting
  `pluvian.showCouldNotEvaluate`), per the "gaps must be visible" discipline.
