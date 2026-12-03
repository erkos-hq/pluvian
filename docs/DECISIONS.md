# Decisions — rolling log

> One line per non-trivial choice. Append-only. For locked architectural decisions see `docs/specs/00-architecture-decision-record.md`. For two-sided lessons (KEEP/AVOID) see `docs/LESSONS.md`.
>
> Shape: `YYYY-MM-DD — <topic> — <choice>. Why: <reason>. Rejected: <alternative>.`

## 2026-08-05 — release — `publish needs: [gate]` in release.yml
Choice: gate job runs full correctness suite before `npm publish --provenance` can start. Why: caught Quick Start order regression pre-publish. Rejected: trust CI on push — CI is non-blocking on tag pushes.

## 2026-08-05 — release — Node 24 / npm 11 pin on release workflow
Choice: pin release workflow to Node 24 / npm 11. Why: trusted-publishing OIDC token exchange silently fails on Node 20 / npm 10.x. Rejected: match ci.yml's matrix — release is single-target.

## 2026-08-06 — ci — CodeQL semantic analysis added
Choice: add CodeQL `security-and-quality` suite on JS/TS, with `workflow_dispatch` on every gating workflow. Why: 5 real findings on first run (3 tainted-template, 1 unanchored regex, 1 formatting). Rejected: Semgrep-only — already in gate, but CodeQL catches different shapes.

## 2026-08-08 — parser — HCL `${...}` built via concatenation, not template strings
Choice: build interpolation strings via concatenation in `normalize.ts`. Why: CodeQL #1-3 flagged template forms as tainted-template even though exploitation requires engine input. Concatenation is the safe shape. Rejected: disable the rule with `// nosec` — would hide future regressions.

## 2026-08-11 — process — session memory harness
Choice: add `SESSION_HANDOFF.md` (rolling) + `LESSONS.md` (KEEP/AVOID) + `DECISIONS.md` (this file) + `npm run context` + opencode compaction plugin + `.githooks/post-commit` writing `.session/state.md`. Why: agent didn't proactively pull context at session start — auto-injection closes that gap. Rejected: a single big CLAUDE.md — too long to skim, agent skips sections.

## 2026-08-18 — brand — Pattern C (mascot + coined technical name)
Choice: package/CLI gets a coined technical name; beast + character name live in marketing/docs only. Why: character-as-package (B) is weak trademark + enterprise-tone risk; marketing-only beast (A) loses narrative integration. Rejected: B (Sotiris-as-package), A (no character).

## 2026-08-18 — brand — tafros stays umbrella; erkos demoted to tool-name candidate
Choice: keep tafros (moat) as the umbrella brand. Why: beast-in-moat narrative only works with the moat; erkos-as-umbrella breaks the crocodile story and costs a mental-model rebuild. Erkos survives only as a first-tool name option. Rejected: erkos as umbrella (identity-tie with gharial was poetic but not worth losing the moat).

## 2026-09-01 — vscode-ext — engine delivery
Choice: bundle engine in-process (import `check()` in the extension host). Why: zero user setup, no version-skew subprocess surface; prereq = export `check` + finding types from the package index. Rejected: spawning user-installed CLI (breaks zero-friction thesis); LSP server (overkill, single editor).

## 2026-09-01 — vscode-ext — versioning
Choice: extension version lockstep with engine, cut from the same tag. Why: one number, coherent `dotzen.json` pin semantics. Rejected: independent extension semver (two numbers to juggle, more pin-mismatch warnings).

## 2026-09-01 — vscode-ext — build timing
Choice: park build until rebrand name locked; design captured in `docs/specs/11-vscode-extension.md`. Why: extension id/publisher/icon/README are brand-bearing; marketplace renames painful. Rejected: placeholder-id build now.

## 2026-09-01 — vscode-ext — distribution
Choice: Marketplace + Open VSX at publish time. Why: covers Cursor/Windsurf/VSCodium where AI-Terraform authors disproportionately are. Rejected: Marketplace-only.

## 2026-09-01 — deps — qs override vs wait
Choice: scoped `overrides` forcing qs 6.15.3. Why: `typed-rest-client@2.3.1` pins qs exact so no semver-compatible fix exists; dev-only chain, zero runtime risk. Rejected: waiting for upstream; leaving the moderate (CI gate is high-level).

## 2026-09-01 — brand — umbrella flipped tafros → erkos
Choice: erkos (ἔρκος, enclosure/rampart) is the umbrella brand. Why: user decision — perimeter/fortification semantics fit governance directly; supersedes the 2026-08-18 tafros-umbrella entry (beast-in-moat narrative consciously given up; crocodile mascot survives). Derived handles follow: GH org erkos-hq (github.com/erkos taken by an inactive 2011 account — verified), npm @erkos-hq/<tool>, domain erkos.dev. Rejected: keeping tafros; bare `erkos` GitHub handle (unavailable).

## 2026-09-01 — brand — tool name locked: pluvian; npm scope @erkos
Choice: pluvian (Pluvianus aegyptius, Herodotus's crocodile bird); package @erkos/pluvian, repo erkos-hq/pluvian. Why: the only candidate that partners with the locked crocodile mascot — the bird that cleans the beast's teeth = the check running inside the AI agent's loop; purest Pattern C (coined technical name, beast stays in marketing); low risk (npm free; DDG: French marketing agency + academic GUI in other industries/forms). npm keeps the clean `erkos` scope (npx command = #1 adoption surface; scope ownership = squat protection) while GitHub keeps the forced `-hq` — asymmetry accepted. Rejected: squama (safe but story-less), gharial (narrative but pronunciation drift), agger (terra-pun but Dagger-adjacent), scute/sphragis/erne/numida/tutela (prior use / friction), @erkos-hq npm scope (mirrors a forced fallback).

## 2026-09-03 — engine — check(opts.enforcePin) for the extension's notify-and-run policy
Choice: `enforcePin: false` runs the check despite a pluvian.json `version`-pin mismatch (default `true` = refuse, unchanged for CLI/CI). Why: an editor must never refuse to show what it can — the extension surfaces the mismatch itself (any difference → one notification, per spec 11). Rejected: extension stripping the `version` field before calling (mutates user config); a separate unchecked-check entry point (API duplication).

## 2026-09-03 — vscode-ext — engine ships as real files via staged closure, not bundled
Choice: `packages/vscode/scripts/package.mjs` stages the runtime closure (engine `dist`+`package.json`, jiti, @cdktf/hcl2json, fs-extra chain) into `.vsce-pack/` with real pinned dep specs, then runs `vsce package` there. Why: the engine's jiti spec-loader aliases `@erkos/pluvian` via a `__dirname`-relative path and hcl2json carries WASM assets — neither survives being esbuild-inlined; the `file:../cli` link breaks vsce's `npm list` (the engine's qs override is foreign to that root) and `--no-dependencies` drops node_modules wholesale. Rejected: esbuild-bundling the engine (alias + WASM hazards); `.vscodeignore` `!` negations (vsce's built-in node_modules exclusion wins); mirroring the engine's overrides into the extension root (npm ignores foreign-root overrides for linked trees).

## 2026-09-03 — vscode-ext — module-finding squiggle targets the LAST ` › ` hop
Choice: `physicalFile()` in the extension takes the last ` › `-separated segment minus the `(label)` suffix. Why: ground-truth probe shows findings carry `<root> › <module file> (label)` — the resource lives in the LAST hop's file. The CLI's ignore-matching split (FIRST segment) serves a different job (root-keyed suppression) and is deliberately not unified with it. Rejected: reusing check.ts's `physicalFile` (squiggles would point at the root directory).

## 2026-09-03 — vscode-ext — manifest name `pluvian-vscode` (unscoped)
Choice: unscoped manifest name `pluvian-vscode`, publisher `erkos` (id `erkos.pluvian-vscode`). Why: vsce rejects scoped names; P3 owns the final marketplace id anyway, so no reason to claim `pluvian` pre-publish. Rejected: `pluvian` (would pre-commit the marketplace id before the P3 naming pass); keeping `@erkos/pluvian-vscode` (vsce: invalid extension name).

## 2026-11-06 — deps — typescript major stays Renovate-blocked (rechecked)
Choice: keep `enabled: false` on the typescript major. Why: TS 7 (Go compiler) GA'd 2026-07-08 but ships NO compiler API — typescript-eslint cannot support it (#12518 supersedes #10940 as the tracking issue); our lint gate is type-aware. Recheck when typescript-eslint announces TS 7 support (tsgolint path). Rejected: the tsgo-for-typecheck + TS-5-for-eslint split — toolchain complexity for a typecheck that already takes seconds.

## 2026-11-23 — brand — erkos.dev registered
Choice: domain registered by the user (registrar under their control; no hosting yet). Why: completes the brand system (erkos + pluvian + GitHub org + domain); enables VS Marketplace publisher verification + the future org/landing page. Supersedes the "optional: register erkos.dev" thread in N+7/N+9 deferred lists.

## 2026-11-23 — release — v2.2.2: first extension release, triple-surface tag
Choice: one tag publishes npm (OIDC+provenance) ∥ Marketplace VSIX (publish-extension job: verify-pat → staged package → smoke → `vsce publish --no-dependencies`) ∥ GH-release VSIX attach. Why: lockstep one-number versioning across surfaces; extension smoke-gates the bundled engine before upload. First live run green (erkos.pluvian-vscode 2.2.2, 153-file staged VSIX). Rejected: separate extension versioning (rejected in spec 11 long ago); publishing the root tree (file:-link breaks vsce npm-list — staging is the load-bearing fix).

## 2026-11-25 — brand — tool #2 name locked: engyos
Choice: engyos (ἔγγυος, "guarantor, surety") — the one who stands behind another's identity. Pronunciation: EN-yos (modern Greek; γ+υ = "y" sound — like Nike, we define it and document once). Why: chosen independently by the user AND a trusted person on pure aesthetics (sound + length, 2 syllables); the meaning turned out to be the most precise of 40+ candidates — "guarantor" is literally what an identity governance tool does. Rejected: malurus (fatal "mal" prefix — malaria/malware/malfunction in PT/EN/ES; caught by user), photinus (strong but 3 syllables, user preferred 2), synthema (best concept but not an animal... and the user preferred sound over story), pylae (neutral through 7+ rounds), dokimos (killed: dokimos.dev LLM framework ★64), kleido (killed: Kaleido.io IAM).

## 2026-11-27 — icon pipeline — committed glyph-path generator over SVG text
Choice: extension icon generated by `packages/vscode/scripts/icon.mjs` (opentype.js glyph paths → SVG → sharp PNG, fill-ratio as arg), source committed. Why: the only deterministic route — sharp/librsvg can't load webfonts (2.4.1 shipped fallback glyphs), and opentype.js toPathData has the NaN cache bug (LESSONS 2026-11-27). Rejected: `<text>`-based icon.svg (font-dependent, caused the 2.4.1 incident — deleted), externalized font loading in CI.

## 2026-12-02 — launch — five channel posts, one voice, hashtags only on LinkedIn
Choice: `docs/launch/launch-post.md` rewritten as five channel-tailored posts (Show HN, r/terraform, LinkedIn PT-BR + EN, TabNews), each passed through the `humanizer` skill and the erkos voice (erkos-dev DESIGN.md §10): no em dashes, no exclamation marks, no not-X-but-Y, wedge-shaped (pluvian = Terraform governance; no "governance OS"). Show HN is a URL + maker comment with a 66-char title (HN caps at 80). Why: HN and Reddit penalize social-style copy, and the voice was already defined. Rejected: X/Twitter (left out of the user's channel pick); hashtags outside LinkedIn (HN, Reddit and TabNews don't index them).

## 2026-12-02 — vscode — LICENSE + minimal .vscodeignore in the staged VSIX
Choice: `package.mjs` copies the root LICENSE into `.vsce-pack/` and writes a `.vscodeignore` containing `*.vsix`. Why: clears vsce's two CI warnings without changing the staged closure. Rejected: a `files` allowlist in the staged manifest (a second list to keep in sync with the copy steps).

## 2026-12-02 — security — Dependabot alerts ON, security updates stay OFF
Choice: Dependabot alerts enabled on erkos-hq/pluvian via API (`PUT /repos/{r}/vulnerability-alerts`; they were off when checked that day), while `dependabot_security_updates` stays disabled. Why: the `vulnerabilityAlerts` block in `renovate.json` (label `security`) only acts on GitHub's alerts, so with them off the rule had nothing to read; today's cross-spawn critical (GHSA-ghv9-86vm-4v8m) is the case it exists for, and Renovate raises alert fixes as separate PRs with that label, outside the normal groups and schedule. Dependabot's own PRs remain off ("Renovate, never Dependabot"). Rejected: leaving alerts off (the rule stays inert and advisories surface only when `npm audit` fails a PR). Dashboard-only state, same day: erkos.dev turned on right after (it was off), engyos already on.

## 2026-12-02 — CI — the vscode job audits its lockfile at the high floor
Choice: `npm audit --audit-level=high` added to the `vscode` CI job, right after its `npm install`. Why: the job had no audit step since 2026-09-16, when the toolchain carried a no-fix advisory; that advisory is no longer reported, and the gap let the critical cross-spawn advisory sit in `packages/vscode/package-lock.json` for a day while every check was green (#71 fixed the cli lockfile only; Dependabot, enabled that day, found the rest). The `high` floor keeps the moderates (minimatch under `@vscode/vsce`) from blocking. Supersedes the "no audit step in the vscode job" stance of LESSONS 2026-09-16. Rejected: a separate `audit-vscode` job (one more check name to wire into the ruleset; a step inside an existing job needs none); an unfloored audit (the 09-16 breakage returns with the next no-fix moderate).

## 2026-12-03 — engine — cross-resource scope = module instance, not file
Choice: the association index and the graph key resources by MODULE INSTANCE (the file trace with its last `.tf` replaced by that file's directory — a root dir, or one call of a followed module), not by file. Why: v1.9.21 keyed by `res.file` believing file-trace == module instance; it is not, so a root/module split across `.tf` files lost every cross-file link — reproduced: false violation on `mustHaveAssociated` (S3 SSE config in another file) and a silent false pass on `denyIfReachable` (EFS mount target → public subnet across files). The instance key keeps the v1.9.21 cross-module isolation. Rejected: per-file (the bug); per-root without module labels (re-opens the v1.9.21 cross-module aliasing).

## 2026-12-03 — ignores — a `# pluvian:ignore` in a module file covers every instantiation
Choice: ignore matching uses the LAST trace hop minus its `(label)` (the module file), so one directive in a module file suppresses that finding in every call of the module. Why: what check.ts's own comment and the extension Quick Fix already assumed; today such directives never match (they are compared with the FIRST trace segment). Rejected: caller-block-only ignores (forces exceptions per call); both forms now (per-instantiation ignores deferred until someone asks).

## 2026-12-03 — cli — re-exec the pinned version instead of refusing
Choice: when `pluvian.json`'s `version` differs from the running engine, the CLI runs `npx --yes @erkos/pluvian@<pin>` with the same args (one-line stderr notice), guarded by an env var against loops; if npx fails (offline, unknown version) it falls back to today's VersionMismatch refusal + fix command; `PLUVIAN_NO_REEXEC=1` opts out (air-gapped CI). Why: with `npx @erkos/pluvian@2` + an exact pin, every 2.x release made every user's CI refuse until a manual bump; re-exec keeps `pluvian.json` the single source of truth and makes doc 03's alias claim true. The extension keeps notify-and-run (in-process, no re-exec). Rejected: keep refusing (per-release CI breakage); exact `@x.y.z` in CI templates (two places to keep in sync).

## 2026-12-03 — docs — code + CHANGELOG are authoritative over specs
Choice: where `docs/specs/*`, skills or README disagree with the code, the code and CHANGELOG win; specs stay as design history with "as shipped" notes. Rejected: specs as normative (the code has moved on deliberately).

## 2026-12-03 — dsl — keep the closed `Environment` and `Approver` enums
Choice: no free-string escape for environments or approvers; add members on demand. Why: `pluvian.json` maps any folder name onto the three environments, which keeps `.environment(Production)` portable across orgs and presets; approvers are informational only (the CI gate reads a boolean). Rejected: the `string & {}` org-extension pattern for these two.

## 2026-12-03 — parse errors — CLI fails hard, the editor keeps the last good diagnostics
Choice: an unparseable `.tf` stays `ParseFailed` / exit 2 in the CLI. The extension keeps the project's last good diagnostics, shows the parse error as an Error diagnostic on the failing file (parser line when available, else line 1) + a status-bar ⚠, and shows a popup only on a manual "Check Project". Why: a governance gate must not pass on unreadable input, but a half-typed file must not wipe the editor. Rejected: per-file degradation in the engine.

## 2026-12-03 — refactor — split the large files only where touched
Choice: `evaluate.ts` (~2.6k lines) and `normalize.ts` (~3k) are split opportunistically (the graph moves to `engine/graph.ts` with the scope fix). Rejected: a dedicated refactor pass.

## 2026-12-03 — release — one 2.5.0 carrying the pin re-exec and all fixes
Choice: ship the scope fix, module-ignore fix, re-exec, CI-template fix, config-shape validation, extension parse-error UX and doc fixes together. Why: a release without re-exec breaks every `@2` + exact-pin CI once more; the release that contains it breaks nobody, so it must be in the first one. Rejected: a 2.4.5 patch first; re-exec alone first.

## 2026-12-03 — dogfood — committed harness, measured claims
Choice: commit a pinned repo list (fixed SHAs, incl. multi-file roots) + a script that runs `check` and summarizes; run it by hand before releases (not CI); update README/ROADMAP false-positive claims from the measured run. Why: the "0 false positives across 35+ repos" claim was not reproducible from the repo and missed the multi-file layout. Rejected: ad-hoc reruns; softening the claim without measuring.

## 2026-12-03 — docs — README counts are generated
Choice: rule / condition / resource-type counts are generated into the README by `gen-docs` and guarded by `check-docs`; the test count is dropped from the README. Why: the stats block drifted (v2.0.0/144/42/801 vs 2.4.4/147/44/822). Rejected: hand updates; removing the numbers.

## 2026-12-03 — ignores — match by exact trace, never parse it (refines the earlier module-ignore entry)
Choice: supersedes the MECHANISM of "a `# pluvian:ignore` in a module file covers every instantiation" (the behavior stands). A module file's directives are recorded once per call under that call's exact trace string and matched by plain equality (`cli/ignores.ts` `buildIgnoreMatcher`). Why: the first cut recovered a physical path from the display trace (last hop minus label); the security gate showed a module label / `for_each` key / directory name can imitate another file's trace and borrow its approved directive — a forgeable suppression with no `pluvian:ignore` text near the finding. Exact equality of strings the engine itself produced is unforgeable ONLY if those strings are injective, and the second gate pass showed they were not (label `o) › modules/victim/main.tf (v`, a `for_each` key, or a directory literally named `env/prd › modules` each printed another call's trace). So traces are also made injective where they are BUILT: `parse.ts` escapes `%` and `›` in paths, `()` in the root dir, and `()[]` in labels/keys (`hcl/trace.ts`: `tracePath` / `traceRootPath` / `traceLabel`); ordinary names are untouched, so normal traces and SARIF output do not change. The same injectivity makes the module-instance scope key sound (two instances never share a key). The 2026-09-03 extension note (squiggle placement uses the last hop) is unaffected: placement is cosmetic (a module dir containing `%` or `›` prints escaped in the trace — extension follow-up in step 6). The third gate pass closed the remaining seams, same principle: (a) the synthesized default `terraform {}` settings entry stored a bare directory name, which can equal a trace — it is now `traceRootPath`-escaped; (b) a root dir and a module instance could share a scope key — the module key is `<dir>\0 (label)` and a root file keys as its directory, disjoint by NUL; (c) real `for_each` keys `""`/`"?"` printed like "no key" — `ForEachElement.unkeyed` now decides the tag, never the key text; (d) control/bidi characters are escaped (C0/C1, invisible format marks, tag characters) so a trace carries nothing a terminal acts on; (e) the default settings entry never ends in `.tf` (`traceRootDir`) so it cannot equal a root FILE's raw path either; (f) changing the scope-key shape required auditing every consumer of the key — `graph.ts` `cleanAddr` split on the first NUL and printed the call label instead of the address inside followed modules (caught by the fourth gate pass; now takes what follows the LAST NUL); (g) `ForEachElement.unkeyed` also drives the module-level `each.*` binding — an unresolvable module `for_each` no longer hands the child `each.key = "?"` (a silent pass; resource-level already degraded correctly). Rejected: sanitizing alone without exact matching (every new delimiter would reopen the hole); a structured `physicalFile` field on every finding type (public-API growth for the same result).

## 2026-12-03 — scope — E1/E2 join 2.5.0 as step 7b, before the dogfood run
Choice: the two pre-existing false-pass bugs found by the step-3 security pass — E1 (nested `for_each`: call arguments read the OUTER instance's `each.*`) and E2 (`literalLinks` is project-wide, so one module instance's/root's SSE satisfies another's bucket) — are fixed in 2.5.0, test-first, as step 7b on Opus, before the dogfood harness runs. Why: both turn a violation into a silent pass in a governance tool, and the dogfood run should measure the corrected engine rather than be re-run afterwards (decided by the user). Rejected: deferring to 2.5.1 (the dogfood numbers would be stale the day they are published).
