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

~~**KEEP**/**AVOID** as written below~~ — **superseded same day**: the 404 was NOT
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
- Verify the SHIPPED artifact, not its sibling: our smoke gate tested `npm run package`'s VSIX while `--publish` repackaged separately — the Marketplace served a build nothing had verified. Post-publish, install from the Marketplace and inspect (`code --install-extension` + `ls node_modules`). (Still the release flow as of 2026-12-09: the smoke test and the publish build the same closure separately; uploading the smoke-tested bytes was raised, not decided — DECISIONS 2026-12-09 — ci, follow-ups.) (Since 2026-12-10 the release uploads the smoke-tested file itself — DECISIONS 2026-12-10 — release.)

**AVOID** (don't repeat):
- `vsce publish --no-dependencies` does NOT mean "skip npm-list validation" — it EXCLUDES node_modules from the package entirely (the flag assumes a self-contained bundle). For staged-closure VSIXs, publish via `--packagePath <file>`: ship byte-for-byte what was smoke-tested. (corrected 2026-12-09: in the release job, `npm run publish` builds the staged-closure VSIX again from the same commit and uploads that file; the smoke test ran on the `npm run package` build just before it, so what ships is the same closure, not the same bytes; since 2026-12-10 it is the same bytes) Cost of the misreading: 2.2.2 and 2.2.3 shipped engine-less; activation crashed; my 2.2.3 "dormancy" fix addressed a secondary bug while the primary one (module crash) stayed.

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
  (reproduced 2026-12-03; FIXED in the 2.5.0 release PR: the tutorial and the
  how-to put the directive above the block, and the `ignore-docs-examples`
  integration fixture runs their examples, so a page and the engine cannot
  drift apart unnoticed).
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
  run Semgrep — a local check that cannot run counts as unchecked, not clean) (superseded 2026-12-09: Semgrep is installed locally; run it with explicit packs and metrics off as `.claude/agents/security-scan.md` says, never `--config auto` locally).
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
- **KEEP:** run Semgrep locally ~~with the CI command (`uvx semgrep scan --config auto --error
  …`)~~ (superseded 2026-12-09: Semgrep is installed locally; run it with explicit packs and metrics off as `.claude/agents/security-scan.md` says, never `--config auto` locally) before pushing any first-of-its-kind code (`child_process`): "Semgrep clean" was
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

## 2026-12-05 — engine — templates, instances and where a ref was written (P1/P2/n4)

- **AVOID:** deciding "is this a value?" by looking for `${` with a regex or `includes`. The
  parser keeps `$${`/`%%{` escapes, renders an in-string ternary (`"${c ? "a" : "b"}/0"`) as a
  `%{if}` directive, and keeps nested quoted templates inside `${…}` verbatim — each defeats a
  substring test differently. **KEEP:** probe what `@cdktf/hcl2json` actually emits before
  designing, then read the structure in ONE place (`hcl/template.ts`) and keep two questions
  apart: "is it a hardcoded literal?" (a live `${`) and "is it a value?" (plain text).
- **AVOID:** resolving a reference where it is READ. A module argument is written in the
  caller, so its `type.name` names the caller's resource; looked up in the child it was a false
  violation (or a false pass on a same-named child resource). **KEEP:** carry the writer's
  instance with the value, and when two meanings cannot be told apart, report
  could-not-evaluate with a reason that says why.
- **AVOID:** a fixture Terraform itself would reject: `for_each = toset([aws_s3_bucket.x.id])`
  has apply-time keys, and pluvian "expanded" it with the interpolation text as the key.
  **KEEP:** keep fixtures valid Terraform (known `for_each` keys — use a map whose values are
  refs), or the test pins behaviour on input no user can have.
- **AVOID:** reading "the corpus snapshot did not change" as evidence. **KEEP:** count how often
  the corpus contains the pattern you changed (here: two module arguments with resource refs,
  neither read by an association rule) and say so with the result.
- **AVOID:** fixing the place a ref is RESOLVED and forgetting the place a query STARTS. The
  first n4 graph fix marked only the referring node opaque; a `reachableAttr` query starts at
  the bucket, never visits that node, and passed. **KEEP:** for an unknown edge, mark both ends
  (every candidate it may point at), and write the test from the end the rule queries.
- **AVOID:** moving a value to a new home (`attributes` → `lists`) without listing every reader
  of the old one. `mustBeSet` read only `attributes`, so the move would have made a list
  "unset". **KEEP:** grep every evaluator that reads the field before rerouting a value, and pin
  each one that cares with a test.
- **AVOID:** `.sort()` on paths holding `›` in a test expectation written by eye: a space sorts
  before `/`, so `env/prd › m/main.tf` comes before `env/prd/main.tf`. **KEEP:** paste the order
  the run prints, after checking the members are the right ones.
- **AVOID:** widening an unknown to "everything with the same name" to be safe. Round 1 keyed the
  n4 ambiguity by bare `type.name`; `this` is the conventional name in community modules, so one
  ambiguous call turned every unencrypted `aws_s3_bucket.this` in the monorepo into
  could-not-evaluate — true violations lost. **KEEP:** record WHO the candidates are where the
  ambiguity is born (here: the import table knows both instances) and mark exactly those.
- **AVOID:** fixing a false pass in one evaluator path and assuming its siblings agree. The P1
  directive path in the graph skipped structural edges while the n4 path in the same diff marked
  them; `reachableAttr` follows every type, so the directive form passed. **KEEP:** when two
  branches mean the same thing ("an edge to one of several resources"), route them through one
  helper (`unknownAmong`; since round 3, `possible`).
- **AVOID:** saying an uncertain edge by marking the nodes at its ends. Round 2 marked each
  candidate node "conditional"; a query that reached that node over a perfectly definite path
  then lost its verdict too (a bucket with its own CMK became could-not-evaluate because a
  neighbour's SSE *might* use the same key). **KEEP:** model it as a possible edge and search
  twice — definite edges decide a violation, definite + possible edges decide could-not-evaluate.
  The unknown then reaches exactly the queries whose answer depends on it.
- **AVOID:** writing "pluvian cannot tell the two apart" before checking what the resolver
  already knows. The n4 collision was declared indistinguishable in round 1; the resolver reads
  `var.bucket` (bound by the call) or the module's own text, and knows which. **KEEP:** carry
  provenance with the value from the scope key that supplied it; reserve "ambiguous" for text
  whose writer is genuinely not tracked.
- **AVOID:** giving an evaluator more power over text read in the wrong scope. Picking a
  conditional's resource branch (round 3) was right for the module's own text and a false pass
  for the call's carried text, whose `var.c` the module read as its own variable. **KEEP:** when
  an evaluator starts returning more (a ref, not only a literal), re-check every path that feeds
  it text from another scope — and refuse to evaluate text whose scope is not this one.
- **AVOID:** guarding one path by a label the value loses on the way. Round 3 refused to evaluate
  the call's text where its provenance was `caller`; the same text also reached the module as a
  resource's own `for_each` element, as substituted `dynamic` content and as the scope value a bare
  condition reads — all `unknown` — and the module's default still chose the branch. **KEEP:** find
  what every path preserves (here the string itself) and check that at the evaluator, not at one of
  its callers.
- **AVOID:** hand-rolled scanners that know "quotes" but not the language. Each of
  `topLevelIndex`/`listItems`/`unwrapped` took `'` for a quote, read `#` comments and toggled on every
  `"` of a nested template, so a `?` went unseen and both users of a conditional passed. **KEEP:** one
  shared mask of what is code (`codeMask`: string content, comments and heredocs blanked, same
  length) and every reader scans the mask. A fuzzer that writes the same expression with comments,
  apostrophes and nested templates found ~6% of cases wrong in seconds; hand-written probes had not.
- **AVOID:** moving a value to a new home (round 1 routed a held list to `lists`) without asking
  which readers only look in the old one. Every single-value check read `attributes` and found
  nothing: `denyWhenTrue`, `denyAcl` and `denyPlaintextListener` passed, the others reported a
  violation for the wrong reason. **KEEP:** when a value can live in two places, give readers one
  accessor that hands over what is there (round 5: `scalarsOf`, every item) instead of "absent".
- **AVOID:** caches keyed per instance for data that is per call. Each instance of a 300-element
  module call rebuilt the same import strings (seconds); one per-call table shared by the instances
  is linear again. **KEEP:** a stress case per new table — N instances × M refs — in the harness.
- **AVOID:** reading `undefined` as "unset". In a substitution it meant "this element is not
  known" (a `local` named in the `for_each` list) or "the type's `optional(...)` default applies"
  — both a value Terraform sets — and three shipped checks passed. **KEEP:** only an explicit
  `null` is unset; anything else the engine cannot see stays the reference, unresolved.
- **AVOID:** a by-value guard with no exception for text whose writer is known. A module string
  that happened to equal the call's became unresolved, and `denyLiteral` reads unresolved as "a
  reference", so a hardcoded password passed. **KEEP:** check by value only where the writer is
  not known to be the module itself, and before turning a value unresolved, list the checks that
  PASS on unresolved (`denyLiteral`, `denyAcl`, `denyIfAssociated` with no ref).
- **AVOID:** making a whole list "unresolved" because one reader cannot take a list. Two literal
  `setting` blocks lost the ECS container-insights verdict. **KEEP:** judge item by item, as the
  list check already did: a failing literal is a violation, an unknown item could-not-evaluate.
- **AVOID:** fixing one reader of a shape and writing "the shape is handled". Round 4 taught
  `refAtBottom` that `(aws_iam_user.a.name)` is a ref; the `var`/`local` hop (`SOLE_REF`) still
  needed `${local.u}` exactly, so `(local.u)` named nothing. **KEEP:** grep for every matcher of
  the shape and give them one canonical form (`asRef`).
- **AVOID:** re-implementing a lexer's end condition from its surface ("a line that is the
  marker"). HCL's heredoc body has expression islands, Unicode identifiers and Go's whitespace
  set; each difference hid a `?`. **KEEP:** follow the real scanner's states, character classes
  and trim set — and test with the characters where the two languages' `trim` disagree
  (U+0085, U+FEFF).
- **AVOID:** writing a LESSON and not applying it in the same change. Round 5 wrote "give every
  matcher of a shape one canonical form" and then fixed one matcher (`resolveValue`); four others
  (`call-args`, the unresolved-ref check, the graph fallback, `resolveRaw`) still passed
  `(local.u)`. **KEEP:** when the fix is "one form", apply it where the data enters
  (`canonicalValues` after the parser), not where one reader reads it.
- **AVOID:** modelling a generated block as a write into its parent. Each `dynamic` element
  overwrote the last, which is only harmless for blocks Terraform allows once — and repeatable
  ones (`access`, `ingress`, `setting`) are exactly where a policy looks for the bad one.
  **KEEP:** a generated block is a block: join it with the literal ones and aggregate the same way.
- **AVOID:** a placeholder that looks like data. Leaving `ip_configuration.value.pip` as written
  let the ref reader take it for a resource, and the graph drew a definite edge to nothing.
  **KEEP:** what cannot be known becomes the engine's own unknown marker, which every reader
  already treats as unknown.
- **AVOID:** testing a scanner against the source language only, when its input is a converter's
  rendering of it. Round 5's heredoc end followed HCL's scanner exactly, but hcl2json writes an
  expression that ends with a heredoc as `…EOT}` — no line break — so the interpolation never
  closed and a conditional's operands went unread. **KEEP:** derive the cases from the parser's
  real output (`hcl2json` on `.tf` files), not from hand-written strings of what it should emit.
- **AVOID:** a mask that blanks a value's delimiters. `codeMask` turned a whole heredoc into
  spaces, so a reader that trims blanks trimmed the heredoc away and saw an empty operand.
  **KEEP:** blank the content, keep what marks where it starts and ends (quotes, `<<ID`, the
  closing marker), so a value is never mistaken for whitespace.
- **AVOID:** a resolver step that hands its own input back to the resolver. `tryEvalConcat` re-read
  a whole `${…}` one level shallower each time: harmless while each read was cheap, 8–12× once
  the reads became correct (whole-expression scans) — invisible on small fixtures. **KEEP:** when
  a step can only reproduce what the caller is about to do, return early; time a large shared
  value read by many resources, not only many small ones.
- **AVOID:** rebuilding a parser's output from source text and forgetting what the parser does to
  it. hcl2json gives a bare string in NFC and `-0` as `0`; round 6 read `("KMS")` from the source
  and kept a Kelvin sign that Terraform turns into `K` — a pass where `main` honestly said
  could-not-evaluate. **KEEP:** list the parser's normalizations (escapes, NFC, number forms) and
  apply each wherever a value is read from source, with a test per normalization.
- **AVOID:** an absolute time limit in a test CI runs under coverage. 155 ms plain became 1.4–6.6 s
  instrumented beside other test files; the gate failed on a correct build. **KEEP:** time against
  a baseline measured in the same run (interleaved, best of a few), and assert the ratio; give the
  test an explicit timeout, since the ratio is the assertion.

- **AVOID:** a new "could not read this" result that callers must recognise. Round 7 made an
  ambiguous heredoc end leave the template unread, but an unread template looked like an ordinary
  multi-part string to every reader — a conditional inside went unread and both of its users
  passed. **KEEP:** express "unknown" through the flag the readers already treat conservatively
  (`directive`: chosen at apply time), so no reader can miss it.
- **AVOID:** normalizing one side of a comparison. Round 7 read literals in NFC, as Terraform does,
  and the `for_each` keys they are compared with — bare map keys, which hcl2json leaves as written —
  stopped matching: a preset rule passed where it had been a violation. **KEEP:** when a value
  gains a normalization, find everything it is compared with and normalize that in the same change,
  with a test that writes each side differently.
- **AVOID:** comparing a value with source text. P2 read an index as its value but kept a
  `for_each` key as hcl2json gave it — the source text of a template — so no index named the
  instance, and a shipped preset passed what `main`, ignoring the index, had flagged. **KEEP:** both
  sides of a comparison in the same domain (evaluated values), and a scope binding in the scope's
  domain (HCL text, escaped again).
- **AVOID:** making a value unknown by removing its binding. Dropping a whole iteration because its
  keys were unknown also unbound `each.value`, and an unbound reference names nothing — a could-not-
  evaluate became a pass. **KEEP:** mark exactly what is unknown (the key) and keep what is known
  (the value); when something must be unknown, bind the engine's unknown marker, not nothing.
- **AVOID:** following that lesson halfway. Round 9 kept `each.value` for keys it could not
  evaluate but still left `each.key` unbound, so `user = each.key` linked nothing and a shipped
  preset passed again (7c gate round 10). **KEEP:** for every binding a change removes, check what
  each reader does with the unbound reference; bind what Terraform would read (here the key's own
  text, evaluated where it is used) or the unknown marker.
- **AVOID:** changing what a shared predicate means to fix one caller. Round 9 made
  `interpolates()` count an unread template as live for `denyLiteral`'s sake; the env-var and
  `local` secret readers take "live" to mean "a reference, the safe pattern", so a hardcoded secret
  passed. **KEEP:** before changing a shared predicate, list its callers and what each concludes
  from true and from false; when they disagree on the cautious reading, add a field that the
  callers who need it read.
- **AVOID:** calling a result unknown when the platform's rule makes it known. Terraform makes keys
  that evaluate alike one instance; round 9 called the keys unknown and lost the users a set named.
  **KEEP:** model what Terraform does (one instance per evaluated key) and make unknown only what is
  lost (the value, when entries differ and hcl2json's sorted keys hide which one is kept).
- **AVOID:** comparing values that crossed a typed boundary without its conversion. Once links read
  an index, `"1.0"` passed to a `type = number` variable had to be Terraform's `1`. **KEEP:** when
  two values become comparable, apply every conversion Terraform applies on the way (declared
  types, NFC, escapes), with a test that writes each side differently. Round 11 found the reverse
  direction missing: a `string` variable converts `80` to `"80"` too.
- **AVOID:** changing how a value is held without checking every reader of the new form. Round 11
  made a `string` variable hold `true` as `"true"`, as Terraform does, and the bool checks, which
  read only a literal bool, passed a case `main` had flagged. They were already wrong for a quoted
  `"true"`; the conversion made the bug reachable from a configuration that used to be caught.
  **KEEP:** after changing a value's form, re-run the old repro sets and read every changed
  verdict, not only the new tests; and read a value where it is used the way the platform reads it
  there (a provider converts text to its attribute's type), so any form that arrives is read
  alike.
- **AVOID:** reading "this index names no instance" as "this reference links nothing". Terraform
  refuses such an index at plan, so when pluvian sees one, its own key is what differs (`["01"]`
  over `count` is instance `[1]`). **KEEP:** a reference pluvian cannot match to an instance it
  made links to some instance, unknown which: could-not-evaluate.
- **AVOID:** finding the readers of a changed value by memory. Round 11 checked the attribute
  checks it remembered after making a `string` variable hold `0` as `"0"`; `count`, a conditional's
  condition and the list checks read the old form too, and the next gate found them. **KEEP:**
  search the code for every place that tests the old form (`typeof … === 'number'`, `=== 0`,
  `=== true`, `as string`) and decide each one, before the gate does.
- **AVOID:** reaching for the language's text conversion when the platform has its own. Round 12
  compared list items with `String(v)`: JavaScript's text for a number (`1e+21`) or a list (joined
  with commas) is not Terraform's, and `String()` throws on an object whose `toString` is not a
  function — one such item in hcl2json output aborted the whole run. **KEEP:** one helper that
  gives the platform's text (`textOf`), and an explicit "no text" result that the caller turns
  into could-not-evaluate.
- **AVOID:** sending input past a bound down an existing path without checking what that path
  assumes. Round 13 followed a `count` above 10 000 once, as a `count` that does not resolve; that
  path lets an indexed ref cover the whole resource because an unresolved `count` is usually
  `c ? 1 : 0` (at most one), so P2's fix switched off above the cap. **KEEP:** mark capped input
  for what it is (here, many instances pluvian cannot tell apart), and check every reader of the
  path it joins.
- **AVOID:** making one reader honest ("no text → unresolved") without asking what the other
  readers make of that answer. Round 14 left a template with an unwritable number unresolved for
  the text checks; `denyLiteral` reads unresolved as computed, so a hardcoded password passed.
  **KEEP:** say what the value is — here a constant whose text is unknown (closed, empty
  `candidates`) — not only what one reader cannot do with it.
- **AVOID:** adding a new representation for a value without following every path the old one
  took. Round 15 marked "a constant pluvian cannot write" with closed, empty `candidates`; a
  module argument, a local, an enclosing template and the `number` conversion all read only
  literals, dropped the marker, and `denyLiteral` passed a hardcoded password `main` flagged.
  **KEEP:** before changing what a reader returns, list every reader of its output; when the new
  form cannot travel those paths cheaply, keep the old one and record the imprecision.
- **AVOID:** falling back to the whole expression when the part already chosen cannot be read.
  Round 16 read a conditional whose condition it knew as the whole conditional when the chosen
  branch held an escape, so the branch NOT taken decided, and an escaped constant passed
  `denyLiteral`. **KEEP:** once a choice is known, judge only what was chosen; to read a nested
  piece of source as the parser reads it alone, apply the parser's own steps to it (decode the
  escapes, NFC) rather than special-casing what the nested copy lacks.
- **AVOID:** letting a limit you stop at report the same answer as a value you read. Round 18's
  candidates said `open` both for "names a `var`" and for "nested past the depth followed", and
  `denyLiteral` reads `open` as "not a literal", so a deeply nested constant passed. Likewise,
  decoding an escape that spells `${` without writing it back escaped turned text into a live
  reference. **KEEP:** a value pluvian did not read says so (`unread`), and a value it decoded is
  stored in the form every later reader expects (`asTemplateText`) — then check each reader.
- **AVOID:** converting a value to a stored form without knowing every form it arrives in, and
  making a value unknown "to be safe" without asking what unknown means downstream. Round 18
  escaped every settled module argument, but a list a function builds holds items still as
  written next to decoded ones, so a live CIDR became text and SSH open to the world passed; and
  it refused every comparison on number text, but an unknown condition with a `var` operand
  passes `denyLiteral`, so a conditional `main` flagged passed. **KEEP:** convert only what is
  known to be in the form the conversion expects, and refuse exactly where the answer would be
  wrong (here: where a declared type converted the value) — an unknown is not neutral.
- **AVOID:** dropping a fact at a boundary, and then patching it by recording values. Rounds
  18–19 keyed a declared type's conversion to the variable's name, and the name stayed behind
  when the value crossed into a module; round 20 recorded the values instead, which refused the
  same text in variables no type had touched. **KEEP:** carry the fact across the boundary by
  the route the value takes (a module argument's text names the caller's variable; `each.value`
  names the `for_each`), and where the route is not traced, refuse only values the fact could
  have changed.
- **AVOID:** refusing an answer the engine can compute. Every refused comparison made a
  conditional undecided, and `denyLiteral` passes an undecided conditional with a reference
  branch — so each "safe" refusal was a silent pass. **KEEP:** compute the source language's
  answer (`==` converting neither side, exact decimals, a conditional's unified type) and refuse
  only where it is truly unknowable; then list what each refusal turns into downstream.
- **AVOID:** a refusal keyed on what text looks like or what an expression names. Round 22
  refused any argument that named a variable and held text starting with a digit, so versions,
  CIDRs, dates and card numbers passed through a template or `each.value.<field>` — the
  everyday inputs — became silent passes under `denyLiteral`; and it rescanned the whole
  `for_each` collection for each instance and argument (33 s for 8000 instances). **KEEP:** key a
  refusal on the route a value took and on whether a conversion on that route could change this
  value (`mayDiffer`); probe every new refusal with the ordinary values that resemble its target;
  compute a per-collection fact once per call.
- **AVOID:** standing in a proxy for the fact a refusal needs, and remembering work where no copy
  shares it. Round 23 took "the variable declares a `type`" for "a conversion could have changed
  this text", so a `string`, `any` or `set(string)` variable, an object's text field and a map's
  keys refused card numbers and account IDs — silent passes under `denyLiteral` again. Its memos
  were keyed on a scope that every `count`/`for_each` instance copies, so a long conditional was
  typed again per instance (up to 500× slower than `main`), and its route memo ignored the depth,
  so a route cut short by the limit was reused at full depth. **KEEP:** record the fact itself
  (`Carried.kept`: the value holds text a number conversion kept as written, read from the
  declared type whole); put a memo where the copies share it and key it on everything the result
  depends on, depth included; compute only what a decision can use (a route only for a value a
  route could make refused).
- **AVOID:** moving only the scope-dependent work out of the per-instance path. Round 24's first
  pass remembered typing per scope, yet every instance still re-read the text of a long value it
  shares — the template scan, unwrapping, its tokens, a conditional's split and operands — so a
  100 KB conditional local read by 5000 instances stayed 14× slower than `main`. Also: checking a
  fix with the targeted tests only (the e30 fix changed four verdicts in `call-args.test.ts`, seen
  only at the next full run), and timing against a yardstick the change makes cheaper (the
  template-scan ratio test measured a cache hit). **KEEP:** what depends on the text alone is
  remembered by the text (`readOnce`), and mixed work is split into a text-only shape plus the
  scope's part (`operandShape` / `candidatesOf`); run the whole suite after every source change;
  time against work that is redone every time (`interpolationBodies`), and compare long against
  short text at the same instance count.
- **AVOID:** testing a new flag on one spelling of each case. Round 24's `constant` flag on a
  plain quoted operand survived a mutant that dropped it for written text, because plain text
  (`"S3cret"`) is a scalar and only escaped text (`"S3\tcret"`) reaches `writtenText`; and a first
  rule that let any splice's constant make its template one turned `"x-${var.pw}-${"y"}"` from a
  pass into could-not-evaluate, seen only at the full run. **KEEP:** a case for each route the
  code has, not each idea (plain and escaped text, a splice beside a reference); a template is a
  constant only when every splice may be one.
- **AVOID:** reading a value in a scope that did not write it, or dropping what a marker cannot
  carry. Round 24's gates found the call's text read as the plain unknown in the module (a
  hardcoded caller `local` passed `denyLiteral`), and the first design for a branch naming a
  constant replaced such text with the unknown that may be a constant — which drops the resources
  the text names (`var.use_random ? random_password.p.result : local.fallback`). A test of my own
  also tested nothing: a nested conditional built with its `:` inside the parentheses read as no
  conditional at all, and passed for the wrong reason until a mutant showed it. **KEEP:** read a
  value where it was written and carry the answer with it (`ImportTable.constant`, read in the
  caller by `settledIn`), keeping the text itself; when a mutant survives, first check that the
  test's input means what its name says.
- **AVOID:** deciding who wrote a value by comparing its text with text known to be someone else's.
  Round 24 marked the call's text by value (`writtenByCall`) and applied it to every reader that
  did not say whose text it read; a module that wrote exactly what its caller passed — a wrapper
  repeating `var.override != null ? var.override : local.default_pw`, `dynamic` content, an
  inline `ingress` — had its own text refused and took the caller's answer, and violations `main`
  flagged passed. One decision applied in some paths only did the same: Q1–Q2 read branches in
  scope for a keyed call and a resource, while an unkeyed call, `count` and `dynamic` content read
  them as text alone. **KEEP:** carry who wrote each value with the value (`Writer` per block and
  per `dynamic` part, `markOwnIteration` on every scope that binds `each.*`), record a reading
  where it is made (`passedConstant`) rather than redo it elsewhere with less context, and use
  text equality only where the writer truly is not tracked — then with the cautious reading
  (either writer's). When a decision lands, list every path that reads the same thing (keyed,
  unkeyed, `count`, `dynamic`, module argument) and test each.

- **AVOID:** a cache shared by a call's instances that answers a question whose answer an instance
  can change, and resolving a value before binding the name that reads it. Round 26's gates found
  `ImportTable.constant` asked once a call, at its first instance — a later instance's record was
  lost, and the verdict turned on how the `for_each` keys sorted — and the call's scope binding
  `each.value` already resolved, then marked the module's own, so the root's text was read with
  the module's names. A depth bound and a walk repeated for every attribute in `textsOf` gave a
  silent pass six blocks down and a 54× slowdown. And the mutation pass found a key form no test
  had reached: hcl2json writes a templated map key (and any conditional inside a longer template)
  as a `%{if}` directive, which a `${`-only check passed on unread. **KEEP:** ask a lookup when it
  is read (`{ has }`), bind names to the value as written and let each hop resolve with its own
  writer, remember a walk per object rather than bound its depth, and write each key test in every
  form hcl2json produces for it (quoted, in parentheses, spliced) — a check for `${` alone misses
  `%{`.

## 2026-12-07 — process — step 7c: a gate loop that cannot pass, and an API nobody read

- **AVOID:** a gate round that passes only when adversarial reviewers find nothing anywhere in
  Terraform, gaps `main` shares included. Over unbounded inputs that never happens: step 7c ran
  27 rounds, grew `normalize.ts` from 3,122 to 6,048 lines, and round 26 broke round 25. **KEEP:**
  judge a change against a fixed corpus with expected verdicts (no case may move toward unsafe),
  block only on findings in code the change touched, and send gaps `main` shares to the ROADMAP.
- **AVOID:** an inverted rule (`denyLiteral`: a literal is the violation) that passes whatever it
  cannot read. Every path that forgets to say "may be a constant" is then a silent pass, and the
  gates find one path at a time. **KEEP:** for an inverted rule, pass only what is shown not to
  be written in the file; everything else is could-not-evaluate. Before trusting an existing
  field as that proof, check how it is made — `main`'s `resolvedRef` comes from an unanchored
  regex and is also set on `"S3cret-${aws_kms_key.k.id}"`.
- **AVOID:** writing a reader for a format before reading the whole API of the parser already
  shipped. `@cdktf/hcl2json` exports `getExpressionAst` (the official parser's tree for one
  expression); pluvian imported only `parse` and wrote `template.ts` (682 lines) by hand.
  **KEEP:** list a dependency's exports (`lib/index.d.ts`) before designing around it.
- **AVOID:** calling a measurement "real code" without checking what is in it: 58 of the
  "60-project snapshot" folders are pluvian's own integration fixtures. **KEEP:** say what a
  corpus contains next to every number it produces; only the dogfood repos measure real code.

## 2026-12-07 — testing — a converted corpus can pass while testing something else

- **AVOID:** importing test cases by copying only the folder that is checked. The gate cases kept
  their modules in a sibling `modules/` folder; dropping it still ran every case, with module
  calls reported as "not followed" — a baseline of could-not-evaluate that looked like engine
  behaviour. **KEEP:** after a conversion, check the baseline for the failure the loss would
  produce (module-following skips, parse errors) before recording it, and verify a gate can fail
  at all by breaking a rule once (step 8a: 878 cases moved toward unsafe).
- **AVOID:** treating "same as the baseline" as "tested". 21 imported cases had no `.tf` in the
  folder checked (copies of repository fixtures, inputs missing their root file): the engine
  ran an empty project and they matched their own empty baseline. **KEEP:** assert per case that
  it checks something, and compare the number of checks run as well as the findings.

## 2026-12-10 — release — an OIDC sign-in is not one credential for one service

- **AVOID:** replacing a stored token with `id-token: write` as a like-for-like swap. The
  permission lets the job ask GitHub for a statement addressed to any service, so a job that
  should reach one store can sign in everywhere the same workflow file is trusted (here, npm).
  **KEEP:** give each service that matters its own GitHub environment, register that environment
  at the service, and let a test say which job may use it.

## 2026-12-11 — release — "fewer checks run" needs the commit that did it

- **AVOID:** explaining a drop in checks run from the dogfood results alone. They keep every
  violation and could-not-evaluate, but passes only as a total per repository, so a check that
  passed and stopped running leaves no trace of its rule.
  **KEEP:** run the dogfood at each merge since the last release in a scratch worktree (one
  `npm ci` serves while the lockfile does not change) and compare neighbours: each move then has
  its fix, and its CHANGELOG entry gives the reason.

## 2026-12-11 — engine — what a note says a rule reads is a lead, not a fact

- **AVOID:** writing a test from what a ROADMAP item says a rule reads. The item on a `Principal`
  text by itself said `requireSslOnlyPolicy` reads a `Deny` with it as not for everyone; that rule
  reads no principal, and the test written from the note failed for that reason.
  **KEEP:** find every reader of the field in the evaluator first (`isForEveryone` has one user,
  `denyPublicPrincipal`), then write the test and the note.
- **AVOID:** a test helper that writes one value into two fields (`Action = x, Principal = x`).
  With `"s3:GetObject"`, its "closed" policy had a `Principal` text by itself, which the provider
  makes `*`, so tests leaned on a reading that Terraform does not make.
  **KEEP:** write each field as real code writes it (`Principal = { AWS = x }`).

## 2026-12-14 — shell — zsh does not split an unquoted variable into words

- **AVOID:** `for id in $ids` in zsh with `ids="1 2"`. The loop runs once with the whole string,
  `gh run watch "1 2"` fails with HTTP 404, and a script that waits for CI returns at once
  having watched nothing.
  **KEEP:** name each run ID in the loop, or use an array, and check that a wait script really
  waited before reading its result.

## 2026-12-14 — deps — Renovate PRs that share lockfiles go in one at a time

- **KEEP:** merge one, wait for CI on its merge commit, then for Renovate to rebase the next
  onto it (its merge-base is the new `main`) and for that PR's checks to pass, and only then
  merge it (#138, #137, #134 and #141 on 2026-12-13; Renovate rebased within minutes each time).
  **AVOID:** merging the next one on checks that ran against the old `main`: no CI run has seen
  the two lockfile changes together.

## 2026-12-14 — tests — a test that makes a temp folder deletes it

- **AVOID:** `fs.mkdtempSync(path.join(os.tmpdir(), …))` with nothing that removes the folder.
  Two test files left 31 and 8 folders per run, and the system temp folder held 105,416
  `pluvian-*` folders before #142.
  **KEEP:** record each folder the helper makes and remove it in `afterEach`, which runs after a
  failing test too; count the folders before and after one run of the file.

## 2026-12-14 — release — check a release against the skill on disk, not an earlier read of it

- **AVOID:** quoting the release skill from a copy read earlier in a long session. At the 2.5.3
  tag checks I said the `extension-stores` environment should still allow `branch main`; #128
  had removed that entry, and the skill on disk already said so.
  **KEEP:** read the skill's "Pushing the release" section from the file right before running
  its checks.

## 2026-12-14 — corpus — the oracle: an unknown of any type is not every value a user can give

- **AVOID:** giving an untyped root variable to OpenTofu as an unknown of any type
  (`jsondecode(<unknown text>)`) and reading the plan as the answer for every input. A root
  variable is never unknown in a real run: the user gives a text, a number or a bool, and
  `var.x ? … : …` or `var.x == "y"` plans differently for each. Two cases of gate22 got the
  wrong label this way (t20, b20).
  **KEEP:** give an untyped variable each kind it may have (an unknown text, an unknown number,
  `true`, `false`), one world each, and drop the worlds OpenTofu refuses as a user's
  configuration would be refused.

## 2026-12-14 — corpus — hcl2json writes a conditional in a template as a directive

- **AVOID:** finding the variables an expression uses as a condition by `var.x ?` alone.
  `@cdktf/hcl2json` gives `"${var.d ? "a" : "b"}"` inside a longer template as
  `%{if var.d}a%{else}b%{endif}`, so 1,929 + 936 sentinel runs gave a text to a variable used
  as a condition and OpenTofu refused them ("Incorrect condition type").
  **KEEP:** read `%{if var.x}` and `%{~ if !var.x ~}` too, and look at what hcl2json gives for
  an expression before writing a pattern over it.

## 2026-12-14 — corpus — `tofu init` wants an installation source for a provider that `dev_overrides` replaces

- **AVOID:** `tofu init` in an offline workspace whose providers are all replaced by
  `dev_overrides`: it fails with "Could not resolve provider hashicorp/aws: no available
  releases".
  **KEEP:** `tofu get` installs the modules, which is all a plan then needs; `plan` uses the
  overridden providers with a warning.

## 2026-12-14 — corpus — a plan that times out is not a world OpenTofu refused

- **AVOID:** reading every failed `tofu plan` as a refusal. With a 120 s timeout, a world whose
  plan was killed was left out like one OpenTofu refused, and the label came from the other
  worlds: a label nothing had shown.
  **KEEP:** a world is refused only when the plan ends with an error diagnostic; a timeout, a
  crash or a full buffer stops the case, and its rules get no label.

## 2026-12-14 — corpus — one sentinel is one input: a pass it gives needs a case that does not look at it

- **AVOID:** reading a P from the sentinel runs as true for every input.
  `coalesce(var.pw, "S3cret")` gives the sentinel, a reference, but `""` gives the literal;
  `var.env == "prod" ? "S3cret" : var.pw` passes for every text but `"prod"`. And a world
  refused for the sentinel's own value (an invalid index, a validation rule) hides the inputs a
  real user would give.
  **KEEP:** ask which label can be wrong in the direction the consumer trusts (for the gate, only
  P), and give that label only from runs that stand for every input; review a sample of the
  labels below the engine's verdict before trusting any of them.

## 2026-12-14 — corpus — an override file changes a declaration in another file

- **AVOID:** reading a variable from the file that declares it alone. `a_override.tf` with
  `variable "pw" { default = "S3cret" }` gives `main.tf`'s `variable "pw" {}` a default; the
  oracle took it as free, gave it a sentinel, and labelled P where Terraform plans the literal.
  **KEEP:** merge `override.tf` and `*_override.tf` last, in name order, as Terraform does,
  wherever the oracle reads HCL itself.

## 2026-12-14 — corpus — `execFile` does not take `detached`, and a killed `tofu` leaves its providers

- **AVOID:** stopping `tofu` with `execFile`'s `timeout`, or passing `detached: true` to
  `execFile`: it is not one of its options, so the child stays in the parent's process group, and
  the signal reaches `tofu` alone. Its providers ran on with no parent: 21 of them, about 270 MB,
  for half an hour after the labelling runs.
  **KEEP:** `spawn` with `detached: true`, and kill the process group (`process.kill(-pid)`) when the
  program exits or its time is up (`scripts/oracle/proc.ts`); test it with a shell that starts a
  child in the background, and check `ps` for what a run leaves behind.

## 2026-12-14 — corpus — a pattern on a call does not find every call: OpenTofu skips a comment before the `(`

- **AVOID:** refusing a function by a pattern on its call, such as `file\s*\(`. hcl2json gives an
  expression as its source text, comments in it, and OpenTofu skips a comment between the name and
  its `(`: `file /* c */ ("/etc/hosts")` passed the oracle's check, and OpenTofu read the file.
  **KEEP:** refuse on the name alone, anywhere in the case's text, comments and strings included
  (`unsupported` in `scripts/oracle/run.ts`), and count what that costs before choosing a narrower
  check: here, no case of the corpus.

## 2026-12-14 — corpus — a test that waits a fixed time before it checks a kill fails on a loaded machine

- **AVOID:** a fixed wait (100 ms) before reading a child's pid or checking that it is gone. The
  `stopAll` test passed alone and failed once in the full suite: on a loaded machine the shell may
  not have written the pid yet, and a killed process stays until it is reaped.
  **KEEP:** wait for the condition itself, with a limit (`until` in `tests/oracle/proc.test.ts`):
  the pid in a file the shell writes, then the process gone; and check the pid is above 0, since
  `kill(0, 0)` asks about the test's own process group.

## 2026-12-14 — corpus — a module source is an expression: OpenTofu evaluates it, hcl2json does not

- **AVOID:** judging where a module source leads from the text hcl2json gives. It leaves
  `"./${local.p}"` as written, the check saw a path inside the case, and OpenTofu 1.13 evaluated the
  local and loaded a folder thirty `../` away, where none of the oracle's refusals applied (round 4
  of the security gate, which found it after the round-3 fix of the file functions).
  **KEEP:** accept only a plain literal (`LOCAL_SOURCE` in `scripts/oracle/run.ts`), and check what
  OpenTofu did as well as what the text says: after each `tofu get`, every folder in
  `.terraform/modules/modules.json` must be in the case's (`moduleOutside`), and a list that cannot
  be read counts as outside.

## 2026-12-14 — corpus — CodeQL in CI judges a download the local gate passed: check before writing, install by one rename

- **AVOID:** writing a download to disk and hashing the file after, and writing an install's files
  to the paths an earlier `existsSync` checked. Semgrep, gitleaks and the three local gates passed
  the oracle's `tools.ts`; CodeQL, which runs only in CI, raised `js/http-to-file-access` (medium)
  and `js/file-system-race` (high) on PR #146.
  **KEEP:** hash the bytes in memory and write them only when they match the pin (`wx`, `0600`);
  build the install whole in a private temporary folder, its marker file last, and move it into
  place with one `rename`. CodeQL knows no checksum: a download of pinned bytes may still raise
  `js/http-to-file-access`, to be dismissed with the reason, not hidden.

## 2026-12-14 — corpus — "the oracle cannot answer this" was said of a kind of rule, not checked per case

- **AVOID:** starting hand labels for a whole kind of condition because a plan said OpenTofu cannot
  answer it. Associations were left to hand labels as a kind, but of the 246 pairs that had
  something to judge, 199 were conditionals that pick the user a policy names, a value OpenTofu
  plans; and 1,100 of the 1,346 pairs had no resource of the rule's types at all.
  **KEEP:** before writing a hand label, survey the pairs (what the case declares, what the rule
  reads) and plan a few with the pinned tool. Teach the oracle what it can read; label by hand only
  what is left (8 here), each with the worlds that decide it, planned (`hand-labels.json`).

## 2026-12-14 — corpus — "nothing to judge" is the engine's scope, not the rule's types

- **AVOID:** deciding that a rule has nothing to judge from its `.resource(...)` types. The engine
  checks a condition on the project (outputs, variables, settings, module calls, `requireResource`)
  whatever the rule is on, and a rule on security groups or buckets also judges the separate
  resources that replace their blocks (`inScope`). The oracle's first shortcut gave P to both, the
  one label that lets a change through (quality gate round 1; no corpus case had one yet).
  **KEEP:** read the engine's own scope (`PROJECT_KINDS` and `CHILD_SCOPES` in
  `src/engine/scope.ts`, which `evaluate.ts` and `scripts/oracle/scope.ts` both read), not a copy:
  a copy drifts when the engine gains a child. A case with a child the oracle does not read gets no
  label. (Amended 2026-12-15: the engine's table alone cannot question the engine; see "a check
  that reads the engine's table cannot question the engine".)

## 2026-12-14 — corpus — a sentinel stands for an unknown value, and a provider's ID may be a name

- **AVOID:** reading a child's text that holds a computed attribute's sentinel, and names no parent,
  as naming none. The sentinel is unique, but the value it stands for is not: a login profile's ID
  is its user's name, so `user = aws_iam_user_login_profile.lp.id` puts the policy on that user, and
  the oracle labelled the user P (security gate round 1, with the oracle's own functions).
  **KEEP:** a text the provider makes that names no parent leaves every parent `?`
  (`madeByProvider` in `scripts/oracle/verdicts.ts`); only a free variable's sentinel is "what a
  user gives", and only a text equal to a parent's is a link. The same doubt holds for names: AWS
  does not tell IAM names apart by case, and a name in another provider configuration names
  nothing here.

## 2026-12-14 — corpus — a guard that must see through every function is a list no one closes

- **AVOID:** closing a wrong P by teaching the oracle one more function. `madeByProvider` (round 1)
  saw a provider's ID in a child's text by its sentinel; round 2 hid it with `urlencode`, and
  `trimprefix`, `lower` or `substr` make a text that names a parent in AWS but not in the plan.
  Each fix was right, and the next bypass was one function away (security gate rounds 1 and 2).
  **KEEP:** when a verdict rests on text equal in the plan, give no P from it at all
  (`withholdPass` with `links`): a wrong V or C only makes the gate stricter. Ask which label can be
  wrong in the direction the gate trusts, and withhold that label, before patching the reader.

## 2026-12-14 — corpus — a marker the case can predict, the case can write

- **AVOID:** refusing a marker by its characters in the files. The oracle refused `⟦` and `⟧`, but
  `"\u27e6"` or `base64decode` writes one in the plan, and the numbers were in order: a written
  password read as a reference (security gate round 2; on `main` since the oracle began).
  **KEEP:** make each sentinel at random per run, and make the two runs' sentinels differ at every
  position and in length (`sentinel` in `scripts/oracle/classify.ts`): then neither a forged one
  nor a piece of a given one put back with written text reads as a reference in both runs. Key
  anything built from markers so written text cannot take a marker's key (`pairKey`).

## 2026-12-14 — corpus — the oracle's disk is not the gate's disk

- **AVOID:** writing a case's files to disk as if every name were its own. macOS's disk ignores
  case and Unicode form, so `b.tf` and `B.tf` became one file and its resources vanished before
  the plan, while the gate on Linux reads both (security gate round 2; no case had one).
  **KEEP:** refuse a case with two paths, or two folders, one name under case and Unicode folding
  (`foldedTwice` in `scripts/oracle/run.ts`); folding more than the disk does only leaves a case
  out.

## 2026-12-14 — corpus — where a label is worth keeping, list what is safe, not what is not

- **AVOID:** a list of the functions that look at a value. `denyLiteral`'s (`coalesce`, `lookup`,
  `length`…) missed `sort`, `merge`, `zipmap` and the set functions, which pick by what a value
  says: `element(sort(["hunter2", var.pw]), 1)` gave P for the sentinel and the literal for `"a"`
  (round 3 of #147's security gate; on `main` since the oracle began, in no corpus case).
  **KEEP:** list what passes a value through (the scan of rounds 3 to 5 let seven functions
  through; it was removed after round 5, below), read only the code of a text (`${…}`, `%{…}`),
  and measure the cost on the labels before choosing: the list cost none of the 499 planned
  `denyLiteral` P labels; the stricter reading the gate asked for in round 1 cost 13, and the
  scan of the source that replaced it in round 3 cost 59, each a P its text alone cannot show
  safe. (2026-12-15: the scan is gone and `denyLiteral` gets no P from its plans, so all 499 are
  withheld; listing what is safe still holds for a reader that gives a P back, such as the parser
  of DECISIONS' Not done (a).)

## 2026-12-14 — corpus — the kinds tried are not every value a user can give either

- **AVOID:** taking an untyped variable's text, number and bools as all it can be. A list or a
  map is one too: `length(flatten([var.x])) == 1` is true for any text, and the oracle gave
  P where a list of two opens the port (round 3 of #147's security gate).
  ~~**KEEP:** check a P against each untyped variable as an unknown of any type (the check run in
  `scripts/oracle/run.ts`), without letting that run make a label (the entry above on an unknown
  of any type still holds).~~ (superseded 2026-12-15: the check run missed `list(any)` and the
  functions that leave an unknown no type; no plan gives a value rule a P now, the entries of
  2026-12-15 below.)

## 2026-12-14 — corpus — the oracle's own file among the case's

- **AVOID:** writing a file into the case's folders under a name the case may use. A case file
  named `zzzz_pluvian_oracle_override.tf` was replaced by the oracle's override file, and the
  written password it set vanished before the plan (round 3 of #147's security gate).
  **KEEP:** refuse a case with a file or folder of that name under case and Unicode folding
  (`unsupported` in `scripts/oracle/run.ts`).

## 2026-12-14 — corpus — breaking the code on purpose, where no test ran, reads as caught

- **AVOID:** taking a failed test run after a deliberate break of the code as the break caught. A
  helper took the test files as `$T`, which zsh does not split: vitest got one path with spaces,
  found no test file and exited 1, so every break read as caught, the uncaught ones too (two in
  this branch, and `pairKey`'s boundary in round 3 of the one before, whose PR said all eleven
  were caught).
  **KEEP:** read the breaks from a file and apply them with no shell quoting; tell a run with no
  test, and a file the break left unreadable, from a test that failed; and run one harmless change
  first, which must come back as not caught.

## 2026-12-14 — corpus — a second reader of HCL, written without the first one's lessons

- **AVOID:** writing a new reader of HCL source without reading what the old one learned. The
  oracle's first reader (round 1 of this branch) knew quotes and braces but not comments or
  heredocs, the very lessons of the engine's `codeMask` above; a `"` or `}` in either threw it out
  of step, and the security gate found six ways a comparison went unseen (`main`'s cruder pattern
  had caught five of them).
  **KEEP:** search LESSONS for `heredoc` and `comment` before any reader of HCL; follow HCL's own
  rule (a heredoc ends only at the start of one of its lines, trimmed the way Go trims), read what
  OpenTofu reads (the entry on a converter's rendering below), and stop where the scan cannot
  follow: unsure is looking.

## 2026-12-14 — corpus — a case with no input is given values too

- **AVOID:** a shortcut for a case with no free variable ("both runs plan the same values").
  `terraform.workspace == "default" ? null : "S3cret"` planned the same in both runs and gave P,
  and a user in workspace `prod` gets the written password; `plantimestamp()` the same.
  **KEEP:** ask what a run is given, not what the oracle replaced: the workspace and the time are
  inputs no sentinel stands for.

## 2026-12-14 — corpus — a scan that looks when unsure hides its own breaks

- **AVOID:** testing a scan that looks when unsure only with cases that must look. A scan that
  loses its place looks anyway, so breaking its escape rule, its trim set or its heredoc end on
  purpose still passed every such test (no test caught those breaks until cases that must not
  look were added). And a break that loops for ever hung the helper that runs the breaks, which
  had no time limit.
  **KEEP:** for each rule of the scan, a case that must not look and that the rule's absence makes
  look; give the helper a time limit and read a hang as caught.

## 2026-12-14 — corpus — characters no one can see

- **AVOID:** writing a set of Unicode spaces as the characters themselves. One edit put the raw
  spaces in `world.ts`, invisible in review and in a diff.
  **KEEP:** write them as `\u` escapes, or build them from code points (`String.fromCodePoint`):
  an edit tool turned `\u` escapes into the raw characters three times in this branch. Check a
  change's added lines for non-ASCII before the gate (only typography, the sentinels' brackets and
  test data should show).

## 2026-12-14 — corpus — read what OpenTofu reads, not a converter's rendering of it

- **AVOID:** judging what OpenTofu runs by hcl2json's JSON. hcl2json writes `"\u0024${var.p}"` as
  `$${var.p}`, an escape, where OpenTofu runs the code after a `$`: the scan read written text,
  and a key made by code went unseen (security gate round 2). The engine's lesson above (derive
  the cases from hcl2json's real output) holds for the engine, which reads that output; the oracle
  hands OpenTofu the source.
  **KEEP:** read the `.tf` source as OpenTofu reads it, count what is not read (a `.tf.json`
  file) as looking, and refuse a file OpenTofu skips (a
  name that starts with a dot), which the oracle would read for the variables' types.

## 2026-12-14 — corpus — list what is safe for syntax too

- **AVOID:** listing the shapes that look, one round after choosing to list the functions that do
  not. Round 2 caught a key made by code by its shapes (`(…)` or `"${…}"` before `=`) and an index
  by what it was not; the gate found a key made by a bare conditional, `.0`, `["0"]` (OpenTofu
  turns a text index into a number on a list) and a name that is not ASCII, each still P.
  **KEEP:** a scan that knows only what it accepts: a written key is a name or a text at the
  start of its element, an index one text with no digit, a step a name; anything else looks.
  Give each rule that lets code through a case that must not look, and break the rule on purpose
  to see that case fail.

## 2026-12-14 — corpus — a null is an input too

- **AVOID:** trying a variable's kinds and never null. `nullable = false`, or an attribute typed
  `optional(string, "hunter2")`, turns a null given into the written default, which no run gave
  (security gate round 2).
  ~~**KEEP:** count either as looking (it cost no label), and take a setting as written
  only when the scan reads all of it: `nullable = true ? false : true` is false (breaking that
  check on purpose failed no test, which is how it was found).~~ (superseded 2026-12-15: the scan
  is gone, and `denyLiteral` gets no P from its plans.)

## 2026-12-14 — corpus — a scan that lets through only what it lists still makes choices

- **AVOID:** trusting a scan because it lets through only the keys and indexes it lists as safe.
  Where it decided what a piece of code was, two choices let code through unchecked: `=>` read as
  a plain operator, so a `for` object's key went unread (`{for x in ["a"] : var.k => "hunter2"}`),
  and a `[` after a text read as a new list, though `"${local.m}"` is the value itself
  (`"${local.m}"[var.k]`). Both reviewers of gate round 3 found the same two.
  **KEEP:** list every place the scan lets code through without a check (each operator, each
  bracket, each kind of name) and say why each is safe; when one hole is found, check them all,
  not only the one found.

## 2026-12-14 — corpus — a line break does not mean the same everywhere in HCL

- **AVOID:** deciding at a line break what comes next. In a block's body or a plain object a line
  break ends an element, but OpenTofu reads none inside a `for` object, so `coalesce` with its `(`
  on the next line is a call there: the scan stopped at the break and gave P where `main` had
  withheld it (security gate round 4). And `digits`, a new kind of piece added for indexes, was
  not added where the kinds also decide a block from an object, so a block whose label has a digit
  (`variable "pw1"`) was read as an object and its `nullable = false` went unread (quality gate
  round 4). Round 4's draft of the DECISIONS entry said it checked every such choice, but wrote
  no reasons down, so no reviewer could check the claim.
  **KEEP:** look for what follows a word past line breaks: for a scan that looks when unsure, it
  can only mean looking more often; when a new kind of piece is added, search the code for every
  place that reads the kinds; write the reason for each thing the scan lets through beside the
  code, and check each one that rests on what OpenTofu refuses with the pinned OpenTofu.

## 2026-12-14 — corpus — five rounds patching a reader, where the answer was to withhold the label

- **AVOID:** patching a reader of HCL written by hand, round after round. Each of the five gate
  rounds of this branch found code it let through that OpenTofu runs: comments and heredocs, keys
  made by code, an escape hcl2json renders as another, line breaks in a `for` object, and in round
  5 a `for` variable named `in` (`in[terraform.workspace]` read as a new list). Each fix was right
  for what it fixed, and the next round found another. #147 had learned the answer for
  associations (above: withhold the label that can be wrong in the direction the gate trusts,
  before patching the reader), and the limit of three rounds was stretched to five.
  **KEEP:** when a second review finds a hole of the same kind in a reader of a language, withhold
  the label the reader guards and build the reader on the language's own parser (`@cdktf/hcl2json`'s
  `getExpressionAst` gives the official tree of one expression, and it read the six cases tried
  from rounds 2 to 5 as OpenTofu does); keep the reviewers' cases as the test set for it.

## 2026-12-14 — corpus — a name a tool looks up matches in any case, and its own folders are not data

- **AVOID:** refusing a `.tfvars` file by a lowercase ending only, and taking a case's dot
  folders as the case's own. On a disk that ignores case, `terraform.TFVARS` is found by the name
  OpenTofu looks up and sets the root's variables; and OpenTofu keeps its own working files in
  `.terraform`, which the oracle does not model (security gate round 7).
  **KEEP:** match a name a tool looks up as the disk does (in any case on macOS), and refuse a
  case with a folder the tool keeps for itself, here any folder whose name starts with a dot,
  rather than reading past it.

## 2026-12-15 — corpus — the plan of an unknown is not the plan of every value

- **AVOID:** taking a pass in a plan with an unknown input as a pass for every input. OpenTofu
  converts a real value where it keeps an unknown as it is: `try`, `jsondecode` or a `for` over an
  unknown can leave a value with no type, so a conditional keeps the other branch's type and a
  comparison goes the other way for a real value. In round 8 of this branch's security gate, six
  probes got P where a user's value opens SSH, past the check run (it skipped `list(any)`) and
  with no variable at all (an attribute the provider computes).
  ~~**KEEP:** withhold a P from any run with an unknown input, and ask OpenTofu what is unknown
  rather than reading the source: the plan lists the resource attributes its changes read
  (`relevant_attributes`, through locals, modules and functions), where a pattern on the source
  missed a whole resource read. Measure the labels it costs before choosing.~~ (superseded
  2026-12-15: the list does not follow a module call's `for_each`, and round 9 found other plans
  the oracle's run is not; no plan gives a value rule P now, below.)

## 2026-12-15 — corpus — a value left out is not the oracle's to decide

- **AVOID:** labelling a value the case leaves out. The oracle models no provider's defaults,
  and its `denyWhenTrue` verdict gave P for one (round 8). And a
  block left out is an empty list in the plan, which a walk through its elements reads as no
  value at all: `mustBeTrue` and `mustBeAtLeast` passed it, though they read an attribute left
  out as a violation (or, where the rule gives a reason, as C).
  **KEEP:** where the oracle does not know a default, give no label; read a path with no value as
  left out, and test a block left out beside an attribute left out.

## 2026-12-15 — corpus — the oracle's run is a model of a plan, not the plan

- **AVOID:** patching what the oracle's run misses, one round at a time, after a second round
  finds the same kind of gap. Round 8 withheld a P from a run with an unknown input; round 9
  found three more ways the oracle's run is not a plan of the root itself: a value the provider
  computes reached a rule through a module call's `for_each`, which OpenTofu's list of what a
  plan reads does not follow, and a later plan knew it; `path.module` is `.` only in a root (the
  oracle calls the root as a module); and `plantimestamp()` moves.
  **KEEP:** when two rounds find a label wrong for the same reason, withhold that label and record
  what giving it back would need (here a plan of the root itself, as a root, in each workspace,
  and again after apply); a rule without a label is judged against the baseline, which is
  stricter.

## 2026-12-15 — corpus — a check that reads the engine's table cannot question the engine

- **AVOID:** taking the engine's own scope as the only source for the oracle's "nothing to judge".
  The 2026-12-14 lesson chose the engine's table of children (`CHILD_SCOPES`) so that the oracle
  would not drift from the engine; but then the oracle cannot question that table, and its P
  holds the engine's scope as the truth (round 11).
  **KEEP:** read the engine's table to follow it, and add a sign that does not come from the engine:
  here a type the case declares that is named as the rule's type is, all but its last word
  (`namedLike`), withholds the P. Measure what such a sign costs before choosing it (133 of 17,394
  P here; any other type of the provider would have withheld 13,797).

## 2026-12-15 — process — a gate round reviews what changed, not the whole branch again

- **AVOID:** running the full quality and security review on the whole branch in every round. On
  #149 a round took about 48 minutes, and the gate alone about 14 (the security agent's median,
  about 100 tool calls), though each round's change was small; every quality failure in rounds 8
  to 11 was doc wording, read again each round.
  **KEEP:** after the first full review, review only the change since the last round and whether
  the last findings are fixed, time-boxed (round 12 took about 5 minutes); write the prose once
  the code stops changing and review it once; run one full review of the whole branch before the
  PR. The test agent always runs the whole suite. Measure where the time goes before changing a
  process: each agent's own transcript gives its start and end.

## 2026-12-15 — process — a disclosure check reads the added text beside what is public

- **AVOID:** checking a change to a public repository for disclosure with keyword searches alone.
  Delta reviews passed lines that, read beside files already public, said more than the change
  meant to say; the full read before the PR found them.
  **KEEP:** before the PR, read every added line as an outside reader would, beside what `main`
  already shows, and rate each pointer: it names the item, a reader could infer it, or only
  expert work beside public code finds it. Check what `main` already shows before deciding what a
  change must not say.

## 2026-12-15 — corpus — a committed label is checked again when what it was read from changes

- **AVOID:** committing an answer read from a table in the engine with nothing that looks at it
  again when the table changes. The oracle runs by hand, so a label could stay as it was while
  the engine moved, and a P that no longer holds lets a regression through.
  **KEEP:** where an answer needs no outside tool, derive it again in CI by calling the code that
  gave it (`tests/corpus/labels.corpus.ts`, about 5 s for 17,261 labels). Prove such a test by
  breaking the table for something the corpus has: the first break here named a pair of types no
  case has together, and the test rightly passed, which reads like a hole in it.

## 2026-12-15 — process — a follow-up note is as old as the round that wrote it

- **AVOID:** taking what a follow-up note says of `main` as still true. A note written in one gate
  round can be overtaken by the next: one asked for a change to a committed label that a later
  round of the same branch had already made.
  **KEEP:** check each claim of a note against `main` before planning from it (here one look at
  `labels.json`), and correct the note.

## 2026-12-15 — cis — a preset rule is done when the rule as shipped is tested, not its parts

- **AVOID:** marking a check done from tests of the parts it is made of. The ROADMAP listed the
  standalone Azure security rule as covered: the normalizer read it, and the engine's tests judged
  it, but each with a rule written for the test that named both types. `cisAzure`'s own rule names
  the group only, so it never saw the resource, up to 2.5.3.
  **KEEP:** for each form a resource can be written in, a test that takes the rule from the
  preset by its ID and runs it on literal Terraform that must fail, with passing cases beside
  them (`src/presets/cis-azure.test.ts`).

## 2026-12-15 — release — probe each promise of a CHANGELOG with a case meant to break it

- **AVOID:** checking release text only against what the change was built for. The draft of 2.5.4
  said that a source, direction or access that is not known gives "could not evaluate". Each
  example tried did; a `%{if}` directive passes, which `docs/ROADMAP.md` lists as OPEN ("Template
  directives and escapes"). The security gate found it before the PR.
  **KEEP:** for each promise in release text, run the case most likely to make it false on the
  built CLI, starting from the ROADMAP's OPEN items that touch the same fields, and say in the
  text what still passes.

## 2026-12-15 — dogfood — one address in the findings may be several blocks

- **AVOID:** reading findings that share an address as one block. Seven findings on
  `azurerm_network_security_rule.vm` were written up as one rule; they were two, the module's own
  and one in its example, with different reasons (a computed port, an unknown source).
  **KEEP:** group findings by file and line (`dogfood/results/latest.json` has both) before saying
  how many blocks they come from or why.

## 2026-12-15 — ci — wait on the workflow run, not on a check's status

- **AVOID:** waiting on `gh pr checks --watch` alone. On #151 the `audit` check stayed "pending"
  after its run had ended: its job said `in_progress` with the conclusion `success` and every step
  done, so the watch never returned.
  **KEEP:** wait for the runs of the commit (`gh run list --commit <sha>`: each `completed`), then
  read each check's conclusion. If a check and its run disagree, read the job's steps before merging.

## 2026-12-15 — engine — only a whole value may be ruled out by the text around its `${…}`

- **AVOID:** handing part of a value, or a value wrapped in another text, to a check that passes by
  what surrounds the `${…}`. Drafts of the GCP grants did so three times: the name of a canned list
  (`"public${var.x}"` cannot be `allUsers`, but it can be `publicRead`), a list of members behind
  `each.value`, which comes as its JSON text, and the same for the pairs of an access control list.
  Each was a silent pass, and the tests written with each draft did not see it.
  **KEEP:** one reader for all the texts of a new field, which gives the whole value or "not known"
  (`grantTexts` in `src/hcl/normalize.ts`), instead of a guard at each use.

## 2026-12-15 — engine — fix a new field in its own reader, not in a helper that other rules share

- **AVOID:** mending the reading of one new field in a shared helper. A change to `resolveCidrList`,
  made for GCP members, also reached the source ranges of firewall rules, and in a module it could
  have turned a could-not-evaluate into a pass. No test failed; the quality gate saw it.
  **KEEP:** before changing a helper, list who calls it. If it has to change, run the rules of its
  other callers on `main` and on the branch and compare the verdicts.

## 2026-12-15 — dogfood — run it before the first gate round, not after

- **KEEP:** the dogfood compare on the first version that passes its tests. It found a false
  violation that no fixture had: `terraform-example-foundation` removes the Editor role from a
  project with a binding whose `members` is `[]`. A fixture says what its author thought of; a
  public module says what people write.

## 2026-12-15 — engine — a resource judged under another's names must have its values in the same form too

- **AVOID:** giving a new resource the names an existing rule uses and taking its values as they are.
  The access control lists of a bucket were read as `member`, and tested with the shipped rules,
  whose two members are written the same everywhere. IAM writes any other as `group:…`, these lists as
  `group-…`, so a rule of one's own that denies one counts a pass on the other. Two agents on the
  release text found it; the three rounds and the full review of the code had not.
  **KEEP:** when a rule on one resource starts to judge another, test it with a value of each kind the
  attribute takes, in a rule of one's own, beside the preset's.

## 2026-12-15 — release — look for the exception to each "the other", "every" and "whole"

- **AVOID:** running release text against cases chosen to show that it is right. Each main claim of
  the 2.5.5 draft was run on both versions before its gate, and all of them held. The gate still found
  false sentences, most of them on a word that covers everything: "the other ways" to write a grant,
  "every list", a policy "read whole or not at all", "a binding type".
  **KEEP:** mark the words in the text that claim all of something. For each, name what it covers (a
  list of types, one method), or look for the one case outside it and say so.

## 2026-12-15 — dogfood — no change means nothing until the run has judged the shape that changed

- **AVOID:** reading "0 changed" as "no effect on real code". After `cisGcp`'s public-address rule
  began to flag a Cloud SQL instance that leaves the attribute out, the dogfood run was the same to
  the last finding: its five instances all take the value from a variable.
  **KEEP:** count the resources in the run that have the shape the change is about. If there are
  none, look for public Terraform that has it (Google's own samples gave 128 new violations and the
  11 copies that needed another verdict).

## 2026-12-15 — cis — a provider's default is in how it makes the resource, not only in its schema

- **AVOID:** taking `Default: true` in the schema as the value of every resource that leaves the
  attribute out. It holds only where the block around it is written. Without the block the service
  decides, and a clone takes what its source has.
  **KEEP:** before a rule goes by a default, read the provider's create function for each way to
  make the resource (new, replica, clone, restore), and the oldest versions still in use.

## 2026-12-15 — tests — a case for one check must differ from the others in that check only

- **AVOID:** a negative case that differs in two ways. "Another type is left as it was" used another
  type and another attribute, so the test passed with the check on the type removed. The test gate
  found it by taking out one check at a time.
  **KEEP:** for each `&&` of a condition, a case that fails that part and no other.

## 2026-12-15 — engine — where the file and the rule spell a thing differently, translate the rule

- **AVOID:** turning a value from the file into the form the rule has, when the file's form says
  less. An access control list has `user-…` for a user and for a service account, and the plan was to
  read it as IAM writes it, which needs a guess at which of the two it is. It would also have made a
  rule that names the list's own form find nothing, and put a text in the finding that is not in the
  file.
  **KEEP:** put what the rule denies into the file's form, and compare there. What is still unclear
  (a project's number, a group's ID) is then a list of cases to name, each could-not-evaluate.

## 2026-12-15 — dogfood — count each choice on public code before asking which one to take

- **KEEP:** when a choice trades silent passes for could-not-evaluate results, run each option on
  public Terraform that has the shape, and put the numbers in the question. None of the 26 dogfood
  repositories has an access control list; a code search gave 292 directories with 426 of them, so
  "it may be noisy" became a number for each kind of member, from none to 38. Say what the sample
  is: it has many copies of the provider's own examples.

## 2026-12-15 — engine — a rule's values can be no text at all

- **AVOID:** calling a method of a text on a value a rule gives, because its type says `string`. A
  spec is loaded without its types, so a value may be another thing. Splitting the denied members at
  their `:` made the check end with a `TypeError` on one that was no text. No test had one; the
  security gate did.
  **KEEP:** read a rule's values through `String(…)`, as `denyValue` did before, and test a new reader
  with `undefined` in the list.

## 2026-12-15 — spec — a name in our own examples that the vocabulary does not have

- **AVOID:** counting on the compiler for a file it does not read. Release 1.5.2 removed
  `AzureResource.MysqlServer` and called it a compile error for a spec that names it. `npx` compiles
  no spec, and neither `npm run typecheck` nor a test read the one in
  `packages/cli/examples/ai-generated`, which named it until now. Two examples in the user docs named
  members that do not exist.
  **KEEP:** load each spec we ship in a test (`src/spec/examples.test.ts`), and check the members that
  the user docs name (`tests/docs/vocabulary.test.ts`).
- **AVOID:** checking the arguments of a call inside the method. An argument that it does not declare
  never gets there. Both the security and the quality gate found that.
  **KEEP:** one check around all methods, from a table that does not compile without a new one.

## 2026-12-15 — release — read what the old version printed, not only its exit code

- **AVOID:** saying what a published version did from its exit code and one case. The draft of 2.5.8
  said that a rule with a misspelled effect "reported its violations": exit 0 and a count of 1 fit
  that, but the output did not say which. It also said that a rule without a port passed everything,
  and that rule still flagged one for all traffic.
  **KEEP:** for each row of such a table, install the published version, read its whole output in the
  text and in JSON, and try more than one shape of Terraform, the broadest one too.

## 2026-12-16 — engine — what a path leads to depends on who asks

- **AVOID:** taking any error of a lookup for "not there". A fix on this branch counted `ELOOP` (too
  many links on the way) as such. The system counts the links from where a program starts, so
  pluvian found nothing where the tools, which start in the root, still read a file. The security gate
  found it one round after the quality gate had passed the line.
  The same mistake was left in one more place, for a path that is too long (`ENAMETOOLONG`): the system
  gets to such a file by the short text of a link. It took two more rounds to find.
  **KEEP:** only `ENOENT` and `ENOTDIR` mean "not there". For any other error, stop, unless the tools
  would meet it too (`EACCES`). When one `catch` turns out wrong, read every other one for the same
  mistake, and ask the next reviewer that question: it found three more places.
- **AVOID:** comparing two paths as texts, or by `realpath` alone. `realpath` fails for a file that is
  not there yet, which is the case that counts for what `init` is about to write. macOS has a second name
  for a folder (`/System/Volumes/Data/…`), a disk may ignore letter case, and `/proc/self/cwd` is another
  folder for each program.
  **KEEP:** go through the links one by one (`follow` in `hcl/paths.ts`), and compare each real place on
  the way as well as the end.
- **AVOID:** stopping a search at the depth that a layout has on paper. `init` unpacks a provider below
  the last folder of `<host>/<namespace>/<name>/<version>/<system>`, through a link that is there.
  **KEEP:** look through all of it, with a limit on the number of files, and stop the check at the limit.
- **KEEP:** run both tools for each claim on what they do, in each order (`plan` alone, `init` and
  `plan`, `get`), and keep the scripts: after each fix, replay those of the earlier rounds too.
- **AVOID:** telling people to delete a folder of another tool because "it can be made again". `.terraform`
  also keeps which workspace is selected, so the next `plan` would have been for `default`. The review of
  the docs found it by running it, after several gate rounds that had read the message.
  **KEEP:** before a message says to delete something, do it on a project that uses all of it, and say what
  has to be set again.

## 2026-12-16 — release — a fix can also take findings away, and a command in the text is run elsewhere

- **AVOID:** writing "Before you upgrade" only for builds that can now fail. 2.5.9 reads another folder for
  some modules, so a violation in the old one is gone. The draft said that a build that failed can pass in
  one case; there were several.
  **KEEP:** if a fix changes what is read, go through each case both ways: what is found now, and what is not
  found any more.
- **AVOID:** giving a command that was tried in the top folder only. `git ls-files` lists what is below the
  folder it runs in, so in `app/` it shows nothing of `infra/.terraform`.
  **KEEP:** run such a command in a subfolder too, and on names that Git puts in quotes (`größe/`) or that
  differ in letter case. `git ls-files ':/'` looks in the whole repository.

## 2026-12-16 — report — a shorter form of a finding must still tell two of them apart

- **AVOID:** leaving a part out of a second view because one example reads well without it. The list of
  waived findings had no detail, so a rule on SSH and RDP gave the same two lines twice, and neither said
  which port. The quality gate found it by running a rule with two conditions.
  **KEEP:** show a new view two findings of one rule on one block, and all sections at once. A test that
  reads only the last line let the whole list go missing from a build that fails; the test gate showed that
  by taking the section out.
- **AVOID:** taking a format's own property as the place for a thing before reading what its readers do with
  it. SARIF has `suppressions`, and GitHub's page on SARIF does not list it and makes an alert of each result.
  **KEEP:** read the page of each tool that takes the file, and say what was not tried.

## 2026-12-16 — report — who reads the output

- **KEEP:** for each place that text goes to (terminal, CI log, JSON, a dashboard), ask what reads it there, and
  look in the source of that reader for what it looks for.
- **AVOID:** a guard that wants the whole form before it acts. The first draft of the fix broke `::name::` only with both
  pairs of colons in the line. The reader has its own idea of the second pair (.NET compares by culture, and ignores
  about 490 characters there). All three reviews found that, by running the runner's parser or its calls.
  **KEEP:** act on the first part that the reader cannot do without, and judge the result with the reader's own
  code, not with a pattern written from reading it: the test had the same blind spot as the fix.
- **KEEP:** one way out for all that is printed, and a test that finds a second one. There were 18 calls that
  print, and a rule for each of them is one that the next call forgets.

## 2026-12-16 — cli — files that pluvian writes

- **KEEP:** for each file that pluvian writes, ask who else can decide what is at that path. `lstat` says what is at
  the path itself, and the flag `wx` makes a file only if nothing is there.
- **KEEP:** go by where the file is, not by where the program runs. Two drafts of this rule went by the working
  directory: the first missed a job that does `cd terraform`, the second one that runs beside the repository, and
  it also took `/dev/stdout` for a file of the project in a container that starts in `/`.

## 2026-12-16 — tests — a limit that looks too high may be there for CI

- **AVOID:** taking out a raised test limit because the tests are quick on your machine. #176 did, and the `test`
  job in CI failed at Vitest's 5 seconds: each end-to-end test starts a process that compiles the engine's
  TypeScript, and a CI runner is slower.
  **KEEP:** before lowering a limit, look at how long the tests take in the CI log, and write next to the limit why
  it is there.

## 2026-12-16 — engine — measure a cache where it is used most, and on what users have

- **AVOID:** judging the cost of a cache by one run of the CLI. Without jiti's cache one check took 0.1 seconds
  more, but the corpus test, with more than 3,000 checks in one process, took over 15 minutes (80 seconds now, with
  a copy in memory).
  **KEEP:** before turning a cache off, find the process that uses it most (the corpus test, the editor) and time
  that one too.
- **AVOID:** measuring on an example of this repository without looking at what it loads. The spec of
  `examples/ai-generated` made the engine's TypeScript compile as well, which no user's project does, so the first
  numbers were too high.
  **KEEP:** measure the built package on a project as `init` makes it.

## 2026-12-16 — shell — a command that is not there, before a pipe, looks like an answer

- **AVOID:** `timeout 900 gh pr checks … | tail`. macOS has no `timeout`, the pipe gave the exit code of `tail`, and
  CI was reported as finished while it still ran.
  **KEEP:** no pipe behind a command whose exit code counts (or `set -o pipefail`), and read the conclusion of each
  check before saying that CI is green.

## 2026-12-16 — engine — ask a tool what it does, and list only what is normal

- **AVOID:** writing down where another program looks for a file, to find out which one it takes. The first draft
  of the import check did that from jiti's list of extensions, and the review found places that were not in it.
  **KEEP:** ask the program itself, with the same options as the real call, and compare its answer with the few
  places that are normal. Stop at anything else. The list of normal places is short, and what is missing in it
  stops a check, and passes none.
- **AVOID:** giving a way out in an error message without trying it in the reader's editor. The message said to write
  `./rules.ts`, which TypeScript reports as an error unless `allowImportingTsExtensions` is on.
- **KEEP:** a test that adds one file to each of many layouts and compares what runs before and after. With 22
  layouts and about 2,000 files it found those places, and showed that the next draft had closed them.
- **AVOID:** a page that says which files to protect, written from the files that the code reads. The first draft left
  out `node_modules/`, which decides which pluvian `npx` runs, and on GitLab a `CODEOWNERS` file at the top would have
  replaced the one in the example.
  **KEEP:** follow such a page to the letter, and then try to get past it.

## 2026-12-16 — cli — try the command that a text gives, in the state that the reader is in

- **AVOID:** naming `npx @erkos/pluvian@2 update` as the way to raise a pin. With an older 2.x in npm's cache or in
  the project, that starts the older one, which has no `update`, or would write its own version.
  **KEEP:** run the command with an old version in the cache, with one installed in the project, and on the npm
  versions that people have.
- **AVOID:** ending with 0 and "skipped" when a command did not do what it was asked for. Who reads only the exit
  code takes it as done.
- **KEEP:** `appendText` in a VS Code hover is no plain text: spaces become `&nbsp;`, so a copied command does not
  run, and `pluvian@2.7.0` becomes a mail link. Put versions and commands in code spans, and check what can be in them.
- **AVOID:** looking at a file by its name and then opening it. It can be another file by then. The first draft did
  that for `pluvian.json`, and only CodeQL saw it, which runs in CI and not in the local gate.
  **KEEP:** open it first, without waiting (`O_NONBLOCK`), and look at what was opened (`readTextFile`,
  `version/config.ts`).

## 2026-12-17 — cli — output through a pipe

- **AVOID:** `process.exit()` right after a write. Node writes to a pipe in the background on macOS and Linux, and
  what is not written yet is lost. In a terminal and in a file nothing is missing, so it is easy to miss.
  **KEEP:** test the output of a CLI through a pipe, with a report that is larger than the pipe holds (64 KB).
- **AVOID:** taking the first version of such a fix for harmless. Once the report was whole, it was written in pieces,
  and a late line on stderr landed inside one of its lines. The old code hid that, as it dropped the rest.
  **KEEP:** after a fix, ask what the old fault kept from happening. Two reviewers found this one, and one of them a
  second way to it: a file (`/dev/stdout`) that is written past the queue.
- **KEEP:** try a full disk with a small one (`docker run --tmpfs /small:size=100k`), and not with `/dev/full` alone.
  If the disk is full in the middle of a text, Node's stream for stdout gives no error at all.
- **KEEP:** for a test that needs a full file, `ulimit -f` in bash works on macOS and Linux, without a special disk.
- **AVOID:** starting on a fault without looking for it in the ROADMAP. This one had been there as an open item since
  `.tf.json` support, with the cause and the fix, and with a wrong note that Linux was safe.
  **KEEP:** `grep` the ROADMAP first, and measure what it says about other systems.

## 2026-12-17 — spec — an object can outlive the load that made it

- **AVOID:** a check that counts calls on an object, with the thought that each load makes a new one. A rule in a `.cjs`
  or `.mjs` file that the spec imports is the same object in each check of one process, so the second check in an editor
  saw every call "twice". All tests passed, as they loaded the spec once, or with `.ts` files only.
  **KEEP:** for anything that the spec loader touches, test two loads in one process, with a file that Node keeps too.
  The comment on `loaderFor` (`packages/cli/src/spec/load.ts`) says which files those are.
- **KEEP:** before a check refuses something, look for who does it on purpose. "Refuse every second call" was the first
  idea, and a count over the presets showed that it would stop `cisAws.map((r) => r.onViolation(Effect.Warn))`.
- **KEEP:** find the methods that a check is for by what they do, in the test. The list in the code can miss a new one;
  the test then fails.

## 2026-12-17 — report — a line that says why must never be false

- **KEEP:** before pluvian prints a claim about someone's code, such as "not declared", count how often it is wrong on
  the dogfood repositories. The plain check was wrong 546 times in their roots and 8,209 times in their modules; the
  narrow rule in DECISIONS (2026-12-17, report) was wrong 0 times in 344 roots.
- **AVOID:** printing an expression to explain a finding. It can hold a secret (`lookup(var.map, "…")`), and CI logs are
  often public. **KEEP:** print the names of references only.

## 2026-12-17 — engine — a value in one piece is not the same as blocks

- **AVOID:** reading a field that an element leaves out as "not set" when the list is a value. The type of a variable
  can fill it: `optional(string, "-1")` opens every port. The first version of #195 did so for three resource types,
  and the gate found it. **KEEP:** for each new shape that the engine reads, list what Terraform fills in by itself
  (types, defaults, `null`) before deciding what "not there" means.
- **AVOID:** dropping the known part of a list when one part is not known. A route table with `[local.one, var.u]` lost
  its known route to the internet. **KEEP:** keep what is known, and add one item that is not known.
- **KEEP:** key a table of such attributes by resource type, not by name. The `egress` of an `aws_network_acl_rule` is a
  flag for the direction, not a list, and three tests failed when it was read as one.

## 2026-12-17 — tests — check each surviving mutant yourself

- **KEEP:** when the test-runner lists surviving mutants, apply each one with a script that puts the file back in a
  `finally`, run the one test file, and check that `git diff` is empty afterwards. Three rounds of #195 (7, 6 and 6
  survivors) were closed that way in minutes, each with a test that a mutant failed.

## 2026-12-17 — release — `check-docs` reads the index

- **AVOID:** taking a failed `check-docs` during release prep for stale docs. It compares the work tree with the index
  (`git diff` without `--cached`), so the version lines of the READMEs, edited by hand, count as different until they
  are staged. `npm run gen-docs` is the wrong fix. **KEEP:** stage the release edits by name, then run it again.

## 2026-12-19 — engine — do not handle each form of a value by hand

- **AVOID:** marking what came from the caller with code of its own for each form of an argument. In rounds 3 to 5 of
  #201 each version missed a form or took one too widely. **KEEP:** let the engine's own resolver do it: work the value
  out a second time, in a scope without what the caller gave, and take it only where both give the same
  (`packages/cli/src/hcl/without-given.ts`).

## 2026-12-19 — tests — a case that cannot fail proves nothing

- **AVOID:** taking a row of equal results for "all forms work". In one probe table a whole block was right only because
  the answer came by another way. **KEEP:** give each case a default that is wrong (another region, another environment),
  so that a lookup which fails shows.

## 2026-12-19 — docs — run each sentence of "Before you upgrade"

- **AVOID:** describing a change by the one form that started it. Three sentences of the 2.9.0 notes named only
  `merge(...)`, and the change held for every tag map that is not known as a whole. **KEEP:** for each sentence, make one
  project that it covers and one that it leaves out, and run both on the old version and on the new one.

## 2026-12-20 — engine — write a value in one form once, and not in each reader

- **KEEP:** where Terraform takes many forms for one thing, write it in one form right after parsing, once for each file
  (`provider-names.ts`, `references.ts`). About 25 places compare the text of a reference, and one that is missed, or
  written later, is a silent pass.
- **AVOID:** a quick check that spares the slow reading and knows fewer forms than it. In #206 it looked for a space, so
  `aws_subnet.#` with a line end after it was never read. **KEEP:** such a check may let too much through, never too
  little; give each form that the reading knows a test that goes through the check.

## 2026-12-20 — tests — the same project in another form has the same report

- **KEEP:** when a change says "these forms mean the same", rewrite every fixture in each form and compare the reports
  (`tests/integration/reference-forms.test.ts`). A reader that is written later is then covered too. Also count what was
  rewritten, so that the test cannot pass with nothing to compare.
- **KEEP:** do the same once with the dogfood repositories, on the old version and on the new one. On 2.9.1 the copies
  gave 180 to 382 of the 455 violations, which said how large the mistake was.

## 2026-12-20 — tests — take the type of a file from the folder's listing

- **AVOID:** `lstat` on a path, and then a read or a write of it, in a test too. CodeQL reports a file system race with
  high severity (#206), and Semgrep and ESLint do not, so the gate on this machine passed. **KEEP:**
  `readdirSync(dir, { recursive: true, withFileTypes: true })`, then `entry.isFile()` and `entry.parentPath`.

## 2026-12-21 — engine — list what is understood, and let the rest be unknown

- **AVOID:** a pattern that looks for a reference anywhere in a text. It misses what it does not know, and says nothing.
  **KEEP:** a reader with a list of the forms that it works out, where all else is "not known". A form that nobody
  thought of is then a could-not-evaluate that a user sees.
- **KEEP:** three answers, and not two: it is this one, it may be one of these, it can be anything. "It may be" is what
  lets a rule pass when both sides of a conditional are fine.
- **AVOID:** to keep one flag ("there is a map in here") after the step that used it up. The next step is read as the
  same thing again: `lookup({ a = x }, "a").subnet_id` was `x`.

## 2026-12-21 — engine — when a search depends on the way it came, search from the other end

- **AVOID:** a memo of "found nothing from here" when a step can be ruled out by the one before it. The answer holds for
  one way in, so the memo has to be left empty in just the cases that are slow.
- **KEEP:** check whether each rule about steps reads the same backwards. If so, one walk from the target answers for
  all, and is also the simplest code.

## 2026-12-21 — tests — random input with a slow, simple model beside it

- **KEEP:** for a reader or a graph, a small evaluator that tries each possible world, and random input for both. It
  found what reading the code had not, and it is the first thing to run after a redesign.
- **KEEP:** change the order of the resources and of the attributes in a graph test. Two of the 20 changes that no test
  noticed showed only in the other order.
- **AVOID:** a time limit of 700 ms for something that takes 80. On a slow machine it fails. Make the input larger
  instead, so that the slow version takes ten times the limit.
- **AVOID:** the same value in two fields of a test's input, when the test is about where a value came from. A set of
  texts then holds it by the other field, and the test passes without the fix.

## 2026-12-21 — engine — before a new mechanism, look for the one that answers the question already

- **AVOID:** to follow a value through each step to know where it came from. The first build told a callback about each
  text that was put in a block. It was more code, and still wrong for a list with a given field beside an own one.
- **KEEP:** `withoutGiven`: work the value out again without what the call gave, and compare. It holds for a `for_each`, a
  local and a `dynamic` block alike, as it asks the resolver itself. `scopingValueOf` had done so since 2.9.0.

## 2026-12-21 — design — measure the cost of a change on code that uses what it changes

- **AVOID:** "0 of 711 values change in the 26 repositories" as the cost of a change. Those are published modules, whose
  authors write plain references. Folders that people wrote for their own project use `data`, `each` and variables there.
- **KEEP:** a sample that is chosen by the resources that the rule asks about, fetched before the decision and not
  after the build. It takes five minutes, and it changed the cost from none to 4%.
- **KEEP:** read the code behind each finding that moves, and count how many were right. "47 moved" does not say it: 6 were
  false and 41 were not.

## 2026-12-21 — testing — a random test only finds the forms that its author thought of

- **AVOID:** "22,600 random projects, no silent pass" as a proof. The same person wrote the reader and the generator, so
  both left out a `for` over an empty list, a `join` of texts, an index after a splat, and the `id` of a companion
  resource. Two reviewers who read the code found them in twenty minutes.
- **KEEP:** a second check on real code, in the other direction: each link that `main` is certain of, and what became of it.
  It found `master_user_secret[0].secret_arn`, that no random test had.
- **KEEP:** add each form that a review finds to the generator, and run it on the code *before* the fix as well: 352 silent
  passes there show that it can see them. With the new forms it then found one more by itself.

## 2026-12-21 — engine — look at the way behind each new finding, not at how many there are

- **AVOID:** to take a count near the expected one as a proof. The first build found 106 databases in a public subnet,
  about what two earlier counts had said. Seven of them were false.
- **KEEP:** print the way that each new finding goes, and read them by the type of each step. Those seven went through a
  NAT machine or a peering, which takes a minute to see in a list and does not show in a number.
- **KEEP:** when a new edge makes a finding false, look for the same mistake without the new edge. It was in the released
  version as well.
- **AVOID:** to turn a false violation into a pass because the examples at hand are all harmless. The same files describe a
  NAT machine and a firewall. What the tool cannot tell apart is could-not-evaluate.
- **AVOID:** a second exception of the same shape. An endpoint in two route tables, one in two subnets and a machine with
  two interfaces came one after the other from the review. They are one rule, and as one rule there is no fourth.
- **KEEP:** when one thing is split in two, ask what the two had in common by being one, before the first fix, and look
  for the question that covers all of it. The instances of a block were split, and what they share came back in three
  review rounds, one case at a time: an association, the main route table, a gateway behind their routes, a firewall in
  both. The question was one: can one resource join several of them?
- **KEEP:** measure a change like this one against the released version by its worst result: a finding that was right and
  is gone. The random comparison that asks only this found 20,000 of them in 1.5 million answers, in a build that all
  other comparisons had passed.

## 2026-12-21 — testing — break the code on purpose before the review does

- **KEEP:** a list of small changes to the new lines (a condition turned round, an entry left out), each run against the
  tests for that part. It takes 30 seconds, and 21 of the first 53 were not noticed by a test. Two of them showed code
  that was not needed.
- **KEEP:** write the same input in two ways that mean the same, and ask for the same answers. A random network with
  separate subnets, and with these as instances of one block, needs no second opinion on what is right. It found in 20
  seconds a silent pass that no test and no review had named.
- **AVOID:** to trust 33 million answers without a look at what was asked. That comparison had no association with
  `[count.index]`, the form that most projects have, and the review found a silent pass there. The next one had all of its
  resources in one file, and the review found another in a called module. Take the forms for a random test from real
  projects, not from the code that it tests.

## 2026-12-21 — docs — a figure in a document comes from a run, and is run again when the code changes

- **AVOID:** to write a figure from memory. Two in the text for this change were not those of the last build, and both
  looked right.
- **KEEP:** the command behind a figure, so that it can be run on the last build before the text is handed over.

## 2026-12-21 — testing — a random test needs a second way to get the answer

- **KEEP:** a generator that works out what each random expression really is, beside the expression itself, and asks the
  reader only what it cannot get wrong: a value with a secret in it may not pass. It found three kinds of silent pass in a
  reader that 141 written forms had passed, since the forms came from the same person as the reader.
- **KEEP:** run it also without what the reader may not have (here which resources have a `count`): that found a fourth kind,
  which the run with everything known could not reach.
- **AVOID:** a generator whose random numbers come round again: the first one gave the same few cases a million times.

## 2026-12-22 — release — check the published package from a folder outside the repository

- **AVOID:** to take the `violating-project` and `clean-project` fixtures as the whole check of a published version. Their
  specs import the DSL from `packages/cli/src`, so `npx @erkos/pluvian@x.y.z` runs the published engine with the
  repository's DSL. A DSL that is missing from the package, or broken in it, would not show.
- **KEEP:** copy the fixtures out of the repository, let their specs import `@erkos/pluvian`, and compare the whole
  report with that of the local build, not only the counts. The fixtures of the release itself belong to it, on the
  version before as well: they show that the fix is in the package.

## 2026-12-23 — testing — several changes, one release: compare with the last release too

- **AVOID:** to compare only with `main` while a release is built from several pull requests. #216 was merged with a silent
  pass that 2.10.0 does not have: through a module between two others, a block that may be there counted as switched off.
  For #217 `main` was the measure, so the mistake was on both sides of each comparison. A reviewer found it in the 13th
  round of the gate. No release has it.
- **KEEP:** a build of the last release's tag beside the one of `main`, and both in each comparison, from the second pull
  request on.

## 2026-12-23 — testing — count the different cases of a random test, and mix who writes what

- **AVOID:** a random generator written by hand, once more (see 2026-12-21). One came round again after 10,466 numbers, and
  so "7,500 cases" in a text for a pull request were fewer. The script for the next change had the same mistake.
  **KEEP:** a generator that is known to be good (`mulberry32` is five lines), and a script that prints how many
  *different* cases it had.
- **AVOID:** to let the engine say what is true of a part of a case. One script did, so it could not find a mistake there.
- **KEEP:** in one case, values from each place that can write one: the block itself, the element of its `for_each`, the
  module, the caller, and a module between the two that has *other* values for the same names. Such a table found two
  wrong answers that eight rounds of review had not, and the later rounds found theirs in the same mix.

## 2026-12-28 — testing — a new setting of a rule: look for who reads the others

- **AVOID:** to count on the compiler to show each place that has to know a new field of `Rule`. The field is optional, so
  `scripts/oracle/run.ts` and `scripts/gen-rule-docs.ts` compiled without it. The oracle would have given a label for
  resources that the rule leaves out, and the rule catalog would not have said that there are any.
- **KEEP:** a search for a field of the same kind (`git grep -l providerAlias -- packages/cli`), the scripts included, before
  the first test is written. The design had named one of the two scripts.

## 2026-12-28 — testing — a mutation check starts with a copy that passes

- **AVOID:** to change a line in a copy of the code whose tests were never run there unchanged. The copy had no `examples/`
  and no `demo/`, so tests failed in it anyway, and any change would have looked caught.
- **KEEP:** the whole suite in the copy first, without a change. It has to pass, or the run says nothing.

## 2026-12-28 — process — "needs no new design" is a claim to check too

- **AVOID:** to write in a handoff that a step needs no design because it is small. N+28 said so of a fix for two rules, but no
  rule could say "unless", so it took a new public method and six decisions.
- **KEEP:** write down the rule as it would read after the fix. If the DSL cannot say it, the step needs a design.
