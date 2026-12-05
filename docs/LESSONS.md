# Lessons — append-only log

> Two-sided memory: **KEEP** (what went right, do again) and **AVOID** (what went wrong, don't repeat). Append a new entry per non-trivial session/release. Never rewrite history — mark `superseded YYYY-MM-DD` instead of deleting.
>
> Related: `docs/SESSION_HANDOFF.md` (current state), `docs/ROADMAP.md` (backlog + dogfood log), `docs/specs/00-architecture-decision-record.md` (locked decisions).

## How to use

- **Author:** at the end of a release or non-trivial session, append one entry. Tag with topic (`release`, `normalize`, `cis`, `ci`, `parser`, etc.).
- **Reader:** at session start, grep this file for the topic you're about to touch. The `AGENTS.md` Session bootstrap rule instructs the agent to do this automatically.

## Entry shape

```markdown
## YYYY-MM-DD — <topic> — <short title>

**KEEP** (do again):
- ...

**AVOID** (don't repeat):
- ...
```

---

## 2026-08-05 — release — v1.9.37 publish gate

**KEEP** (do again):
- `publish needs: [gate]` in `release.yml` — a `gate` job (Node 24) runs the full correctness suite before `npm publish --provenance` can start. Caught the Quick Start order regression before it hit npm.
- Node 24 / npm 11 pin on the release workflow — trusted publishing OIDC token exchange silently fails on Node 20 / npm 10.x. Don't lower it.
- `prepack` copies root `README.md` → `./README.md` so the npm tarball ships the current README. Removes the historical npm/GitHub README drift.
- Absolute README links + ASCII diagrams — npmjs doesn't render mermaid, and relative links 404. Stay absolute, stay ASCII.

**AVOID** (don't repeat):
- **npm no-republish.** Once a version number is published (even if unpublished), npm blocks republishing it. Always use a fresh version number after any publish, no matter how small the fix.
- Quick Start order matters on npm — `check` before `init` is broken because `check` needs a spec. Verify the order in the rendered tarball, not just in the repo.
- Tag-triggered `ci.yml` runs duplicate work that `release.yml` owns — `ci.yml` should not fire on tags.

## 2026-07-30 → 2026-08-08 — parser — HCL `${...}` interpolation strings

**KEEP** (do again):
- Pure-JS WASM parser boundary (`@cdktf/hcl2json`) — no native binary, no Gatekeeper dialog, no SmartScreen. Adoption-friction win.
- Build HCL `${...}` interpolation strings via **string concatenation**, not via regex/template-string assembly that interpolates user-controlled content. CodeQL #1-3 flagged the old form; concatenation is the safe shape.

**AVOID** (don't repeat):
- Don't construct `${...}` strings via regex substitution over untrusted HCL — CodeQL flags it as a tainted-template form even when exploitation requires the engine's own input. Refactor to concatenation, don't disable the rule.
- The upstream parser source repo (`hashicorp/terraform-cdk`) is archived. Documented in `docs/specs/00-architecture-decision-record.md`. Future mitigation: compile `hashicorp/hcl/v2` to WASM and vendor the `.wasm`. Don't act like the dependency is actively maintained.

## 2026-08-06 — ci — CodeQL semantic analysis rollout

**KEEP** (do again):
- CodeQL `security-and-quality` query suite on JS/TS caught 5 real findings on first run (3 tainted-template, 1 missing-regexp-anchor, 1 formatting). Worth the CI minutes.
- `workflow_dispatch` on both `ci.yml` and `codeql.yml` — manual/on-demand reruns without pushing a no-op commit. Add it to every workflow that gates releases.
- Anchor regexes — `$schema` matching in SARIF tests was unanchored; CodeQL #5 flagged it. Anchoring is the right form for identifier validation.

**AVOID** (don't repeat):
- Don't bump `codeql-action` major without checking the changelog — v3 → v4 had behavioral changes that needed a separate commit. Bundle the bump with verification, not as a drive-by.
- Probing GitHub Actions push-event delivery with an empty commit (`1f3a6c1`) works but pollutes history. Use `workflow_dispatch` instead — that's what it's for.

## 2026-07-29 → 2026-08-05 — engine — graph layer + module-following

**KEEP** (do again):
- Resource-type-aware edge classification (`classifyEdge(attr, resourceType)` + `STRUCTURAL_REF_BY_TYPE`) — fixed the NAT false chain via `aws_nat_gateway.subnet_id` → structural. Without the type override, `denyIfReachable` chained through every resource with a `subnet_id` attribute.
- `couldNotEvaluate` for unresolved graph edges — partially-unresolvable reachability chains degrade honestly, never a false pass. The principle "a false positive is worse than an honest gap" is the right framing for a governance tool.
- Per-instantiation trace labels (`env/prd › modules/rds/main.tf (db_bad)`) — distinguish two calls of one module. Without them, findings on `for_each` modules are ambiguous.

**AVOID** (don't repeat):
- Don't treat `google_service_account.*.{member,email,name}` as opaque — the provider type-system guarantees they can't equal a public-principal scalar. Returning `couldNotEvaluate` for them is wrong; it's a definite PASS. (Fixed in v1.9.31 via `denyValueExcludedByResourceAttr`.)
- Don't skip graph edges silently when a list-valued attribute is involved — `buildGraph` must scan `res.lists` too, or SG-shared rules miss real `.tf` patterns.
- Don't disable Stryker mutation clusters without a documented equivalent-mutant reason. The skip-optimization block in `evaluate.ts` L2403-2413 has `// Stryker disable` comments explaining why — keep that pattern for any future disables.

## 2026-08-11 — process — session memory bootstrap

**KEEP** (do again):
- Persistent memory harness: `SESSION_HANDOFF.md` (state) + `LESSONS.md` (this file, two-sided) + `ROADMAP.md` (backlog) + AGENTS.md bootstrap rule that forces the agent to read them at session start. Closes the "agent didn't proactively pull context" gap.
- `npm run context` emits a deterministic bootstrap blob (last tag, commits since, npm version, drift). No LLM reasoning needed for state that git already knows.
- Append-only logs. Never rewrite history — supersede with a date stamp.

**AVOID** (don't repeat):
- Don't put "delete this file after absorbing" in a handoff doc — it fights persistence and the file stays anyway. Rolling-append is the right model.
- Don't bury bootstrap instructions in 26K-char CLAUDE.md — agents skim long files. Top of `AGENTS.md`, short and explicit.
- Don't capture only failures. Wins rot fastest because success feels self-explanatory in the moment. Two-sided log or none.

## 2026-08-18 — brand — rebrand recovery + naming sprint

**KEEP** (do again):
- Screen names against npm + GitHub + common-law BEFORE falling in love — killed ~60% of candidates in minutes (all common animal names npm-taken; Tagma/Styx/Nomos/Lorica too).
- Capture brand decisions to disk the session they're made. Original rebrand discussion was lost with its session; this sprint's conclusions now live in `docs/REBRAND.md`. The harness already paid for itself.
- Trade-off tables + blunt recommendation + wait. User holds under pressure; presenting cleanly and waiting worked.
- Positioning split by audience: "NixOS for governance" (devs) vs "control plane for AI-generated infrastructure" (buyers). Same product, two framings.

**AVOID** (don't repeat):
- Mythological/commercial-collision names without a TM budget — Sobek (Smite/Hi-Rez) + 4 live USPTO applications forced a retreat after emotional investment.
- Common animal words as npm package names — namespace exhausted; `croc` additionally collides with schollz/croc file-transfer CLI.
- Personal names as package names (Sotiris etc.) — weak trademarks (need secondary meaning), reads wrong as a CLI.
- `krokodil` — Russian street drug. Never.
- Declaring "OS" at launch. Earn the platform framing via a second domain adapter; ship the wedge.

## 2026-08-26 — ci/security — audit-gate blind spot + transitive pin override

**KEEP** (do again):
- Full-project security review surfaced zero engine-code findings (all dynamic regexes escaped, no child_process/eval, OIDC trusted publishing, scoped workflow permissions).
- `overrides` in package.json for exact-pinned transitive deps — `typed-rest-client@2.3.1` pins `qs: '6.15.1'` (exact, no caret), so `npm audit fix` silently does nothing ("up to date") while audit still reports the GHSA. Scoped override `{"typed-rest-client": {"qs": "6.15.3"}}` fixed it; verify with `npm ls qs` → "overridden".

**AVOID** (don't repeat):
- Trusting `--audit-level=high` as the whole dependency story — it lets moderates linger indefinitely in dev-only chains. Run a bare `npm audit` (no level floor) periodically; when audit says "fix available" but `audit fix` reports "up to date", suspect an exact transitive pin and go straight to an override.

## 2026-09-01 — ci — owner push bypasses required checks

**KEEP** (do again):
- Pull/rebase before push — origin had Renovate #9 the local clone didn't; rebased clean because commits were separated per concern (docs vs deps).

**AVOID** (don't repeat):
- Pushing straight to main as owner bypasses the required-checks ruleset ("Bypassed rule violations: 8 of 8"). CI ran afterward, but the protection record shows bypasses. For version-bearing changes prefer a PR; accept the bypass consciously only for docs/dev-dep-only commits.

## 2026-09-02 — release — v2.0.0 rebrand ship (org-transfer landmines + demo GIF)

**KEEP** (do again):
- Squashing the rebrand branch to ONE commit before the PR made the red CI diagnosable — failures had to be lockfile/action, not history or content.
- Reproduce CI scanner failures locally before touching anything (`brew install gitleaks` + repo config, scan diff AND full history) — proved the code clean in minutes and redirected diagnosis to the workflow gate.
- `script -q /tmp/out.txt zsh -c '<cmd>'` pseudo-TTY runs to ground-truth what a command ACTUALLY prints on a TTY — settled the npx-prompt question instantly after two rounds of contradictory evidence.
- `--yes` on the visible command is the ONLY reliable npx prompt suppressor: npm 11's interactive "Ok to proceed?" honors the flag, not `npm_config_yes`, and pre-warming does not reliably silence it.

**AVOID** (don't repeat):
- **`gitleaks-action` on an ORG repo requires a per-org `GITLEAKS_LICENSE`** (free from gitleaks.io, but issued for the org name typed in their form — must match the GitHub owner EXACTLY). A personal→org repo transfer turns the job red with zero findings. Fallback shipped in `ci.yml`: direct checksum-pinned binary.
- **Classic PATs need the `workflow` scope** to push commits touching `.github/workflows/`. Scope-up the existing token (the value survives scope edits — no keychain update).
- **Org rulesets don't inherit the owner bypass** — after transfer, direct pushes to main are DECLINED (the personal-repo "bypass with warning" behavior is gone). Everything goes through PRs now (or add an explicit bypass list in the org ruleset).
- Asking vision models leading questions when verifying screenshots ("is X visible?") — they parrot the quoted strings back. Transcribe neutrally, then grep the transcript yourself.
- `git add -A` from the repo root on a long-lived clone — it sweeps the untracked tooling dirs into the commit. Add by path.

## 2026-09-01 — docs — hand-written user docs rotted behind the generated catalog

**KEEP** (do again):
- Cross-reading hand-written user docs against the shipped engine caught contradictions the `check-docs` gate can't — the gate keeps the auto-generated catalog fresh, but `what-it-does.md` / `dsl.md` only update by hand.
- Verify a stale claim against source before rewriting it (grep'd `classifyEdge`/`STRUCTURAL_REF_BY_TYPE` in `evaluate.ts`, counted the generated catalog's 144 rules) so the fix cites shipped code, not memory.

**AVOID** (don't repeat):
- Shipping an engine feature without sweeping hand-written docs for claims it invalidates — "no multi-hop dependency graph (yet)" sat in `what-it-does.md` for ~10 releases while the graph layer was the README's headline differentiator. Engine-release checklist: grep `docs/user/` (hand-written pages only — the catalog regenerates itself) for the feature's keywords.

## 2026-09-03 — packaging — vsce + file:-linked engine dependency

**KEEP** (do again):
- Stage-and-pack (`packages/vscode/scripts/package.mjs`): copy the runtime closure into `.vsce-pack/` with REAL pinned dependency specs and run `vsce package` THERE — a self-consistent tree passes vsce's `npm list` and packs exactly the closure (185-file, 2.3 MB VSIX).
- Smoke-test the artifact, not the source tree: unzip the VSIX and run the bundled engine against `demo/` (`scripts/smoke.mjs`, wired into CI). Proves the shipped closure — engine dist, jiti alias, hcl2json WASM — works end-to-end before any human installs it.
- Probe ground truth instead of deriving from doc comments: a 10-line jiti script settled the module-trace file format (`env/prd › modules/rds/main.tf (db_bad)`) that three different comments described three different ways.

**AVOID** (don't repeat):
- `vsce package --no-dependencies` when node_modules must ship — vsce's built-in ignore list drops node_modules wholesale (silent 6-file VSIX).
- Mirroring an `overrides` entry into a dependent package's package.json to satisfy `npm list` — npm does not apply a foreign root's overrides to a file:-linked, already-installed tree (still ELSPROBLEMS).
- `.vscodeignore` `!` re-includes under `node_modules/` — vsce's default exclusion wins.
- `grep -c` inside an `&&` chain when zero matches is the GOOD outcome — grep exits 1 and silently kills the rest of the chain (cost a phantom "module not found").

## 2026-09-03 — ci — repo-ruleset writes need admin authorization the gh token lacks

~~**KEEP**/​**AVOID** as written below~~ — **superseded same day**: the 404 was NOT
authorization. Ruleset updates use **PUT**, not PATCH — GitHub returns 404 for
an unregistered method on a valid path, so PATCH failed even after
`gh auth refresh -s admin:org`. KEEP: check `source_type` on
`GET /repos/{o}/{r}/rulesets` to tell repo- from org-level. AVOID: assume
REST update verbs — the rulesets API is PUT-based.

**KEEP** (do again):
- `gh api /repos/{o}/{r}/rulesets` reads fine with `repo` scope — and check `source_type` ("Repository" vs "Organization") before assuming where a ruleset lives.

**AVOID** (don't repeat):
- Expecting `PATCH /repos/{o}/{r}/rulesets/{id}` to work because the user is repo ADMIN and the token has `repo` — GitHub 404s the write when the browser-issued gh OAuth token lacks effective admin-write authorization. Either change it in the UI, or `gh auth refresh -h github.com -s admin:org` first and retry the API.

## 2026-09-16 — audit — no-fix advisories + the unpackaged vscode audit surface

**KEEP** (do again):
- When one package's audit fails, run `npm audit` (no level floor) in BOTH packages — `packages/vscode` carried 10 more findings the cli-only `audit` CI job never sees.
- Grep the affected chain against the staged VSIX closure before reacting — vsce/eslint/vitest toolchain vulns never reach the shipped runtime (closure is jiti/@cdktf/hcl2json/fs-extra only).
- `git pull` (not just `git fetch`) before branching fix work — a stale local main made this branch born-behind under the strict up-to-date ruleset, and the lockfile fix had to be redone on real main.

**AVOID** (don't repeat):
- Trusting npm's "fix available via `npm audit fix`" on an advisory whose range is `*` — that means NO fixed release exists (braces GHSA-vfj7-8cjw-p6xm, latest 3.0.3 is still in range). Only `audit fix --force` would "fix" it by ripping @vscode/vsce/secretlint majors out of the packaging toolchain. Wait for upstream; the `vscode` CI job deliberately has NO audit step until that chain is clean.

## 2026-11-06 — packaging — dev-dep majors broke path-assumed VSIX staging

**KEEP** (do again):
- Resolve staged runtime deps the way the ENGINE resolves them (`createRequire` from `packages/cli/dist` + package-root walk-up, in `package.mjs`) — staging now survives any npm dedupe/nesting layout.
- The VSIX smoke gate caught the break in CI before anything shipped — the artifact-level test paid for itself.
- Merge Renovate branches carrying MANUAL commits before pure Renovate ones: `@renovate rebase` recreates the branch from its own commits and silently drops the manual fix.

**AVOID** (don't repeat):
- Building `node_modules` copy paths from a dev machine's layout — hoisting is not a contract. The dev-deps majors re-nested `fs-extra` under `@cdktf/hcl2json` (both locally and on CI), and the path-built copy ENOENT'd only after the bump.

## 2026-11-12 — release — v2.2.0: Node 26 publish verified + version-string gotcha

**KEEP** (do again):
- Trusted publishing + provenance WORKS on the Node 26/npm 12 runner (v2.2.0, SLSA provenance signed to the sigstore log) — the Node-24-pin concern from the majors bump is closed.
- `npm view` can 404 for ~2 minutes AFTER a successful publish ("being processed"). Read the publish job log first (`+ @erkos/pluvian@X` + the provenance line) before diagnosing a silent failure.

**AVOID** (don't repeat):
- Hardcoding version strings in scripts — smoke.mjs's `pluvian-2.1.0.vsix` broke on the first bump; the lockstep test only guards package-to-package versions, not strings baked into scripts. Derive from package.json.

## 2026-11-12 — process — handoff sections skipped across four sessions

**KEEP** (do again):
- The `/handoff` skill port (2026-09-03) made this pass mechanical — run it when a working session ends, even chat-heavy ones that shipped PRs.

**AVOID** (don't repeat):
- Ending working sessions without appending the SESSION_HANDOFF section — N+9 had to reconstruct four sessions (Sep 16 → Nov 12) from `git log` + conversation memory. The rolling log's value decays with every skipped session; a two-line stub per session beats a reconstructed epic.

## 2026-11-12 — docs — the README hero command was broken for ~3 months

**KEEP** (do again):
- Verify copy-paste commands by RUNNING them against a real fixture (`node packages/cli/bin/pluvian.js check …` in `demo/`) — the user caught `check ./terraform/` failing with `pluvian config not found` in the README hero; the v1.9.35 README verification checked rendering and ordering, never execution.

**AVOID** (don't repeat):
- Writing `check <path>` examples from memory of the intended UX — the CLI positional is the PROJECT ROOT (where pluvian.json lives), not a Terraform path; `init`'s own output, the tutorial, and the demo tape all correctly use the no-arg form. Grep the tree for a command shape before enshrining it in the hero.

## 2026-11-23 — audit — advisory-DB drift + the November no-fix set

**KEEP** (do again):
- When a Renovate PR's audit job fails but local main shows no high, RE-RUN the failed job before diagnosing — npm's advisory severity/data moves (picomatch was HIGH on Nov 18, moderate by Nov 23; the branch-only failure evaporated).
- `npm audit fix` still cleared 8 of 11 fixable moderates; both packages audit 0 high.

**AVOID** (don't repeat):
- Don't `--force` the no-fix set (minimatch GHSA-g3hv-75wg-m249, picomatch GHSA-fc5q-39xc-vjpf — ranges cover the latest releases; dev-only glob chains). Wait for upstream, same policy as the September braces advisory (which upstream eventually fixed).

## 2026-11-23 — vscode — contributed commands must register unconditionally

**KEEP** (do again):
- Dogfooding found the first extension bug within hours of publishing — real usage in real folders beats every staged test.

**AVOID** (don't repeat):
- Leaving a `contributes.commands` entry unregistered when activation bails (dormancy): VS Code still renders it in the palette, and invoking it surfaces the raw "command 'x' not found". Always register; dormant handlers should explain, not error.

## 2026-11-23 — vscode — marketplace builds shipped without the engine (two rounds)

**KEEP** (do again):
- The on-disk Extension Host log had the answer from the FIRST report: `~/Library/Application Support/Code/logs/<session>/window*/exthost/exthost.log` — "Activating extension failed: Cannot find module '@erkos/pluvian'". Diagnose from logs on disk before theorizing.
- Verify the SHIPPED artifact, not its sibling: our smoke gate tested `npm run package`'s VSIX while `--publish` repackaged separately — the Marketplace served a build nothing had verified. Post-publish, install from the Marketplace and inspect (`code --install-extension` + `ls node_modules`).

**AVOID** (don't repeat):
- `vsce publish --no-dependencies` does NOT mean "skip npm-list validation" — it EXCLUDES node_modules from the package entirely (the flag assumes a self-contained bundle). For staged-closure VSIXs, publish via `--packagePath <file>`: ship byte-for-byte what was smoke-tested. Cost of the misreading: 2.2.2 and 2.2.3 shipped engine-less; activation crashed; my 2.2.3 "dormancy" fix addressed a secondary bug while the primary one (module crash) stayed.

## 2026-11-23 — process — pipes swallow test failures

**KEEP** (do again):
- Run gates UNPIPED (or with `pipefail`) when the exit code gates the next step.

**AVOID** (don't repeat):
- `npm test 2>&1 | grep 'Tests '` in an `&&` chain — the chain sees grep's exit code, not the tests'. Today that shipped a branch with 1 failing test past a printed "ALL GATES GREEN"; only CI caught it. Same family as the `grep -c` zero-match trap.
- `localeCompare` for anything order-stable across machines — it is locale-dependent (macOS vs Linux CI). Bytewise `<`/`>` comparison when determinism matters.

## 2026-11-25 — naming — "mal" prefix and phonetic negative screening

**KEEP** (do again):
- Screen for NEGATIVE PHONETIC PREFIXES across the user's native language AND English: "mal" (disease/defect), "adeu" (farewell), "salmo" (psalm) each killed a leading candidate late in the process.

**AVOID** (don't repeat):
- Falling in love with a story and missing that the name starts with a disease prefix. "Malurus" (fairy-wren, password story) was nearly locked before the user caught "mal" → malaria/malware/malfunction. For a SECURITY tool, "mal-" is disqualifying in every Latin-derived language. Add "negative prefix screen" to the naming checklist alongside npm/GitHub/common-law.

## 2026-11-27 — brand assets — opentype.js NaN cache poisons SVG paths

- **KEEP**: `Path.toPathData`/`toSVG` from opentype.js is NOT safe for glyph runs at accumulated float offsets. Its `roundDecimal` builds scientific notation by string concat (`decimalPart + "e+2"`) and caches per-decimal-part in a GLOBAL map; a coordinate with denormal decimal noise (e.g. `101.00000000000001`) makes the string unparsable → `Math.round` = NaN → **NaN cached forever for that decimal part**. Later coordinates sharing the noise inherit NaN into the `d` attribute, and librsvg (sharp) silently drops the path — mid-word ("Governanc", "Prose a"). Fix: serialize commands with a local `Math.round(v*100)/100` formatter, one `<path>` per glyph so one bad element can't eat a line. Lives in erkos-dev `brand/generate.mjs` with the full writeup.
- **KEEP**: ink-extent checks (min/max pixel) do NOT catch interior missing glyphs — a mid-word dropout doesn't move the extremes. Verify rendered text with per-column ink profiles (longest internal gap ≤ space width) and/or full transcription, not just extents.
- **AVOID**: trusting a visual pass that doesn't transcribe every line — the first social-preview review "passed" a truncated subtitle it never read out.

## 2026-12-01 — release — npm freezes the README per version

- **KEEP:** docs changes that must appear on npmjs ship as a version bump
  (2.4.4 pattern): bump lockstep, CHANGELOG one-liner, PR, tag — pipeline
  publishes and the page updates in minutes. Repo README renders at merge;
  npm README only at publish.
- **KEEP:** `mergeStateStatus` is the merge truth — a stuck-pending check-run
  (gitleaks, job green) left `gh pr checks` exit≠0 while GitHub said CLEAN.
- **AVOID:** plain-text H1s for branded products in READMEs — a wordmark PNG
  (transparent, brand color, absolute raw.githubusercontent URL so npm
  renders it) matches the site and survives GitHub light/dark themes.

## 2026-12-02 — audit — a fresh critical advisory blocks every open PR

- **KEEP:** when a required check fails on an unrelated PR, read the
  failing job's log before touching the PR — `audit` had tripped on a
  same-day critical (cross-spawn GHSA-ghv9-86vm-4v8m, a transitive dev
  dep under eslint + stryker). Fix it from `main` as its own
  lockfile-only PR (`npm audit fix`, 3 changed lines), merge, then
  `gh pr update-branch <n>` on the blocked PR: CI re-runs green and the
  docs PR stays docs-only.
- **AVOID:** reading `gh pr checks` exit 1 + "no checks reported" as a
  lost webhook. GitHub Actions was in major outage; #70's runs appeared
  ~25 min after the push with no retrigger at all, and the empty "ci:
  retrigger" commit pushed on #71 proved nothing. Check
  `githubstatus.com/api/v2/summary.json`, poll `gh run list --branch <b>`
  from a background loop, and trust `mergeStateStatus` (the merge truth).
- **AVOID:** fixing one package's lockfile and calling the advisory done.
  The cross-spawn fix (#71) touched `packages/cli` only, although the
  09-16 entry above already says to audit BOTH packages. Nine hours later
  Dependabot reported the same critical in
  `packages/vscode/package-lock.json`, which the `vscode` CI job never
  audits by that entry's own decision. Grep LESSONS for the topic before
  fixing, not after.

## 2026-12-02 — vscode — staged VSIX must carry LICENSE and a .vscodeignore

- **KEEP:** `package.mjs` copies the repo-root LICENSE into `.vsce-pack/`
  (packed as `extension/LICENSE.txt`) and writes a one-line
  `.vscodeignore` — the staged tree is already an explicit closure, so
  the file changes nothing. CI job annotations: 2 → 0; smoke still green.
- **AVOID:** letting `vsce package` warnings ride as "harmless" — they
  show up as annotations on every PR, which trains everyone to ignore the
  annotations panel.

## 2026-12-02 — Renovate — "All repositories" installs are born Silent

- **KEEP:** for any new erkos repo, the first Renovate check is the Mend
  dashboard's "Dependency Updates (Renovate)" setting, not the Dependency
  Dashboard issue. Full entry: erkos-dev `docs/LESSONS.md` 2026-12-02.
- **AVOID:** assuming all-repositories mode means "nothing needs
  activating per repo" — Mend defaults those installs to Silent (no PRs,
  no issues). pluvian delivers PRs because it was a selected-repo
  install.

## 2026-12-02 — security — a Renovate rule with nothing to read

- **KEEP:** when a config consumes a platform feed, check the feed is on:
  `gh api repos/<r>/vulnerability-alerts -i` answers 404 = Dependabot
  alerts off, 204 = on; the same path with `-X PUT` enables them and does
  not turn on Dependabot's own PRs (`dependabot_security_updates` stays
  as it was — re-read it after).
- **AVOID:** copying `vulnerabilityAlerts` into `renovate.json` and
  assuming it works. With Dependabot alerts off on pluvian the rule had
  nothing to act on; the gap surfaced only when a critical advisory
  failed `npm audit` on an unrelated PR.

## 2026-12-03 — engine — a module is a directory, not a file

- **KEEP:** check the equivalence "same Terraform in one file vs split across
  files" — it must give identical verdicts. Doing exactly that exposed a
  bug three dogfood rounds missed; the `multi-file` integration fixture
  (a split root + a split followed module) now guards it.
- **KEEP:** derive scope keys from one tested helper (`hcl/trace.ts`
  `moduleInstance`) and make tests import the engine's key function
  (`scopeKey`) instead of rebuilding the key format by hand —
  `graph.test.ts` had hard-coded `${file}\0…` and would have kept
  asserting the old scope.
- **AVOID:** using `res.file` as a proxy for "module instance". v1.9.21
  did, to stop cross-module aliasing; it also cut every link between `.tf`
  files of one module (false violation on `mustHaveAssociated`, silent
  false pass on `denyIfReachable`). Dogfood repos missed it because
  module repos often keep each module in one `main.tf` — fixture corpora
  must include the split-file layout.

## 2026-12-03 — ignores — a feature is done when the whole loop closes

- **KEEP:** test the loop end to end, not the halves: the extension's Quick
  Fix inserted a directive the engine had never honored for module files,
  and each half passed its own tests. The `ignore-module` fixture runs one
  module called twice with scoped, unscoped and wrong-rule directives.
- **KEEP:** when a code comment says two things "must not be unified", write
  down what proves they differ. The extension's "different job from the
  CLI's split" comment papered over the CLI's bug for three months.
- **AVOID:** documenting a directive placement without running it. The
  how-to put `# pluvian:ignore` INSIDE the block, but an own-line directive
  targets the NEXT block-start line — so the documented form suppresses the
  following, unrelated resource and leaves the intended one flagged
  (reproduced 2026-12-03; open, see SESSION_HANDOFF).
- **AVOID:** recovering structured data by parsing a display string that embeds
  user-controlled text. The first module-ignore fix parsed the trace back
  into a file path; the security gate forged a match with a module label
  (`module "a › modules/victim/main.tf (z"`). Record the key where the string
  is built and compare for equality — suppression logic must be unforgeable.
- **KEEP:** "compare strings for equality" is only as safe as the strings are
  INJECTIVE. After the redesign the gate found the same hole one level down:
  a label, a `for_each` key or a directory named `env/prd › modules` could
  print the same trace as another call chain. The fix is to escape the
  delimiters (`%`, `›`, `()`, `[]`) where the trace is built, with red
  regression fixtures first (`ignore-collide-*`) — and to test injectivity
  directly (`traceLabel('a%29') !== traceLabel('a)')`).
- **KEEP:** escaping only makes strings injective WITHIN one producer. The
  third gate pass found the seams BETWEEN producers: a bare directory name
  (root settings entry) equal to a module trace, and a root dir `foo (bar)`
  equal to module `foo` called `bar`. Make the key spaces disjoint by
  construction (a delimiter no producer can emit — NUL) instead of hoping each
  producer's escaping lines up, and pin each seam with a fixture whose names
  collide. Don't trust marker values inside free text either: "no key" must be
  a flag (`unkeyed`), not the key `""`/`"?"` — and when a marker becomes a
  flag, move EVERY consumer of the old convention in the same change (the
  module-level `each.*` binding still tested `key !== ''`).
- **AVOID:** changing the shape of an internal key without grepping every
  consumer of it. The module-instance key gained a second NUL and
  `cleanAddr`'s `split('\0')[1]` started printing the call label instead of the
  address in every graph violation inside a followed module; the verdict was
  right, so no test noticed — the existing test asserted only `toHaveLength(1)`.
  Assert on the RENDERED output of anything you re-key.
- **AVOID:** writing hostile characters literally in a test. CI's Semgrep
  (`bidi.contains-bidirectional-characters`, blocking) scans test files too: a
  raw U+202E/U+2066/U+2028 in a string literal failed PR #78 after four green
  local gates, because Semgrep is not installed locally. Write them as `\uXXXX`
  escape TEXT, and before pushing scan `packages/cli/src` for raw
  `[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]` (the local gate cannot
  run Semgrep — a local check that cannot run counts as unchecked, not clean).
- **KEEP:** feed the security gate the question "how could this suppress
  something it shouldn't?" for any change to suppression/ignore logic; it
  found what the green tests could not.

## 2026-12-03 — cli — a wrapper cannot read its child's exit code as a diagnosis
(Final form: no `npx` at all — an `npm install` that fails is "could not fetch", the engine's exit code is only ever its own; see DECISIONS "not npx".)

- **AVOID:** deciding "the tool failed" from a child's exit status when the child's own
  success codes overlap with the launcher's failure codes. `npx` exits 1 for "could not
  fetch" and pluvian exits 1 for "violations found": a fallback keyed on exit 1 would
  have silently re-run a refusal over a real result. Probe availability separately
  (`npm view`) so a non-zero code from the child almost always means the child — "almost":
  a failure after a successful probe still exits 1, so say "narrows", never "never".
- **KEEP:** a fake `npm`/`npx` on PATH plus the real `main.ts` as a subprocess (jiti) pins
  the whole contract — forwarded args, stdout passthrough, exit code, guard env, every
  fallback — without a network; then ONE real run against the published package
  confirms the fakes' assumptions (`npm view` hit prints the version / miss exits 1).
- **AVOID:** testing "does the repo's `.npmrc` apply?" from a cwd that is not the project
  (npm never reads it there) or with a version already in npm's cache (`--prefer-offline`
  never consults a registry): the check passes for the wrong reason. `cd` into the
  project and use a version nobody has fetched. And npm's per-flow trust differs:
  `npm_command` is `exec` under npx, `run` under `npm run`, unset in a plain shell — but
  `exec` also appears when npx merely RUNS an installed engine (no fetch), so "started via
  npx" needs the engine's own path (`_npx/<hash>/node_modules`) as well.
- **AVOID:** assuming a CLI flag overrides config: npm's ENVIRONMENT (`npm_config_*`, which
  `npm run` fills with the merged project config) outranks `--prefix`. Isolation = flag AND
  scrubbed env, and a test that plants `npm_config_registry` in the env proves it.
- **AVOID:** `npx`/`npm exec` to run a package inside a trust boundary, even with a cleaned
  PATH: npm prepends `<cwd>/node_modules/.bin` and every ancestor's AFTER yours (so `sh -c`
  and the bin's `#!/usr/bin/env node` resolve a committed `node`/`sh`), and `--prefix` does
  not stop it. Install into an empty `--prefix` (`--ignore-scripts`), then run
  `process.execPath <installed bin>` yourself — which also turns "npx failed" vs "the tool
  reported violations" (both exit 1) into a failed install vs an exit code. (A bare
  `npx <pkg>@<ver>` is also first tried as a local bin of that literal name in every ancestor.)
- **AVOID:** spawning `npm`/`npx`/any tool by bare name from inside an npm-launched process:
  npm prepends `<cwd>/node_modules/.bin` and every ancestor's to PATH, so a file COMMITTED
  there wins — silently (the preflight's stderr is ignored). A feature that spawns is new
  attack surface for a tool that never did. Strip repo-controlled PATH entries
  (`trustedPath`) and plant a fake `node_modules/.bin/npm` in an e2e test (cwd = the repo).
- **AVOID:** letting the project directory be npm's local tree for a fetch: a committed
  `node_modules/@erkos/pluvian` (or a root package.json of that name) short-circuits it.
  Always `--prefix <empty dir>`; what npm exports to children as `npm_config_*` is NOT the
  whole config (no `@scope:registry`, no auth) — carry the `.npmrc` file itself.
- **AVOID:** fakes that lean on commands missing from their own restricted PATH. The fake `npm`
  ran with `PATH=<fakes only>`, so `$(ls -A dir)` was empty and "the --prefix dir is empty"
  passed vacuously for rounds; builtins only (`[ -e ]`, `read`), and break the code on
  purpose (mutation) to prove each assertion can fail.
- **KEEP:** run Semgrep locally with the CI command (`uvx semgrep scan --config auto --error
  …`) before pushing any first-of-its-kind code (`child_process`): "Semgrep clean" was
  asserted for three rounds and never measured; the `nosemgrep` comments live on the line
  BEFORE the match, one rule id each, with a one-line why.
- **KEEP:** when a value from the repo reaches a package manager (`pluvian.json` →
  `npx`), validate it against the narrowest grammar that works (exact semver), not
  against a blocklist.
- **AVOID:** `--prefer-offline` on an install whose version was published recently: it serves
  the cached packument without revalidating, so a pin newer than the cache entry fails with
  `ETARGET` and no network request is made (real npm 11; the registry's own
  `max-age=300` makes this the normal case on a warm laptop or persistent runner). Tarballs
  come from the cache by integrity without it, so the flag buys almost nothing here.
- **KEEP:** state what a trust boundary does NOT cover. "This first hop never trusted the
  repo's npm config" was false: `npm run` and `npx` apply the project `.npmrc`
  (`script-shell`, `node-options`) before our code starts. Docs now say the boundary governs
  only what the re-run adds.
- **AVOID:** typing `\uXXXX` escapes for invisible characters (bidi U+202E, zero-width, U+2028/2029)
  in a file written through the shell/editor tools: some were decoded into the RAW character on
  the way in (the Semgrep bidi rule blocks exactly that, and a raw U+2028 inside a regex literal
  is a syntax error — Prettier said "Unterminated regular expression literal"). **KEEP:** build
  them in test code with `String.fromCodePoint(0x202e)`, and after writing run a scan that lists
  every Cc/Cf/Zl/Zp character in the file (Python `unicodedata`), converting any hit back to
  visible escape text.
- **AVOID:** `grep -P` and `timeout` on macOS — neither exists. A `grep -lP … 2>/dev/null` bidi
  scan silently checked nothing for hours, and a `timeout N cmd` mutation run printed no output
  (exit 127). Use Python for character scans and `perl -e 'alarm N; exec @ARGV'` as the killer
  (also the only way to stop a synchronous FIFO `open` that vitest's own timeout cannot
  interrupt). A mutation check whose output you did not read proves nothing: print the exit code.
- **KEEP:** a template/hint that names a version must take it from ONE constant and a test must
  compare it with `package.json` — `@1` shipped in the CI templates for a whole major because
  nothing tied the string to reality.
- **AVOID:** trusting a green scanner you have never seen fail. `.gitleaks.toml` had only an
  `[allowlist]`; in gitleaks a `--config` file without `[extend] useDefault = true` REPLACES the
  built-in rules, so CI reported "no leaks found" with zero rules loaded — for as long as the
  file existed. **KEEP:** prove a gate can fail (plant a fake token, expect a finding) when you
  add or change it, and guard the config shape with a test, because the broken state is
  indistinguishable from the working one in CI output.
- **AVOID:** repeating a number by hand. "~3,200 recognized resource types" appeared in about a dozen
  places (README, CLAUDE.md, user docs, ROADMAP, handoff, launch post) and was wrong in all of
  them: counting the four vocabulary enums gives 1,106. The same drift hit the condition count (44
  written, 42 real). **KEEP:** measure once, in code, and generate every copy (`readme-stats.ts` →
  `gen-docs`), with a test that fails when a copy differs; in hand-written prose, point at the
  generated index instead of restating the figure.
- **AVOID:** starting a markdown line with an HTML comment that closes on the same line
  (`> <!-- start -->**bold**…<!-- end -->`). CommonMark reads it as a raw HTML block, so the `**`
  renders literally on GitHub/npm and Prettier rewrites the blockquote. **KEEP:** put visible text
  before an inline marker, and check the rendered output with a real renderer, not by eye in the
  editor.
- **AVOID:** taking a handoff's "fix direction" as the design. E1's note said "rebind `each.*` in a
  clone of the caller scope"; that would have broken an enclosing call's value passed down
  through a variable, because the caller scope legitimately holds the ENCLOSING element for
  values that came from the enclosing call. **KEEP:** write the "this already works" guard tests
  before the fix and run them — two of mine were red, which showed the reported bug was one
  symptom of a wider one (arguments read in the wrong scope). A guard you never saw pass proves
  nothing.
