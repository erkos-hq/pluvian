# Session handoff — for the next context window

> **Rolling log.** Append a new `## Session N — YYYY-MM-DD` section at the end of each non-trivial session. Don't delete old sections — supersede stale facts in place with a `~~struck~~ superseded YYYY-MM-DD` marker, or move them into `docs/LESSONS.md` under the matching topic tag. Pairs with `docs/LESSONS.md` (two-sided lessons, KEEP + AVOID) and `docs/ROADMAP.md` (backlog + dogfood log). Run `npm run context` from `packages/cli/` for a deterministic state blob.
>
> Read this + `docs/ROADMAP.md` + `docs/LESSONS.md` + `AGENTS.md` to resume.

## Current state (v1.9.37, 2026-08-05)

- **Repo:** `github.com/ealmachado-eng/dotzen` (public). `origin` = GitHub. `gh` CLI is NOT installed — use the GitHub web API or `npm view` for verification.
- **npm:** `@dotzen/dotzen@1.9.37` latest, published via GitHub OIDC + SLSA provenance. **npm no-republish:** once a version number is published (even if unpublished), npm blocks republishing it. Always use a fresh version number after any publish.
- **CI:** `.github/workflows/ci.yml` (Node 24, 801 unit + 40 integration + check-docs + semgrep + gitleaks) — does NOT fire on tags (release.yml owns those). `release.yml` (Node 24 / npm 11, trusted publishing, `--provenance`) has a `gate` job + `publish needs: [gate]`. **Trusted publishing requires Node 24 / npm 11** — Node 20 / npm 10.x silently fails the OIDC token exchange. Don't lower it.
- **Renovate:** onboarded, majors-gated. **typescript major BLOCKED** (`enabled: false` — typescript-eslint doesn't support TS 7 yet; typescript-eslint#10940). Actions majors approved & merged (#6: actions v5→v7, gitleaks v2→v3). TS/deps patch PRs auto-merge. brace-expansion DoS fix already on main via `npm audit fix`. Config is `config:recommended` with no explicit schedule → Mend app ~hourly; existing PRs rebase automatically.
- **Branch protection:** `require-ci-on-main` ruleset (status checks required) + `v*` tag ruleset. Squash-merge.
- **Docs:** full user docs in `docs/user/` (tutorial + how-tos + DSL reference + auto-generated rule catalog via `npm run gen-docs`). ADR at `docs/specs/00-architecture-decision-record.md` documents the archived HCL parser risk + the "own the WASM" future mitigation.
- **144 rules** across 8 presets (`coreSecurity`, `cisAws`, `cisAzure`, `cisGcp`, `pciDss`, `soc2`, `nist80053`, `dataProtection`) · ~1,100 resource/data types (measured 1,106 on 2026-12-04; "~3,200" was wrong — see LESSONS) · 0 false positives since dogfood round 6, across 35+ real module repos.

## Session arc (v1.9.28 → v1.9.37, 9 releases)

1. **v1.9.29 — Graph layer hardening.** Resource-type-aware edge classification (`classifyEdge(attr, resourceType)` + `STRUCTURAL_REF_BY_TYPE` override — fixes the NAT false chain via `aws_nat_gateway.subnet_id` → structural). CNE for unresolved graph edges. Path detail for `denyIfSharedWith` + `denyIfReachableAttr`. List-edge traversal so `buildGraph` scans `res.lists` (fixes SG-shared on real `.tf`).
2. **v1.9.30–v1.9.31 — Dogfood round 11 (GKE `.member` coverage).** `denyValueExcludedByResourceAttr` returns a definite PASS (not CNE) for bare `google_service_account.*.{member,email,name}` refs — the provider type-system guarantees the value can't equal a public-principal scalar. Dropped the terraform-google-kubernetes-engine module from 15 CNE → 3.
3. **v1.9.32–v1.9.34 — Vocabulary rounds 11–13 + example specs.** Ungoverned-enum closure (aws_eks*, azurerm_monitor_data_collection_*, google_service_networking_connection, kubernetes_config_map_v1_data → `UTILITY_TYPES`). `KNOWN_TYPES` in `normalize.ts` is now derived from the vocab enums. Example specs generated from `src/cli/profiles.ts` via `npm run gen-examples` into `examples/{startup,enterprise,regulated}/.zen/spec.ts`.
4. **v1.9.35–v1.9.36 — Launch README + `dotzen init --profile/--presets`.** README rewritten for launch: ASCII diagrams (mermaid doesn't render on npm), absolute links (relative 404 on npm), Quick Start reordered (init before check — check needs a spec). `prepack` script copies root README → `./README.md` so the tarball ships the current README. `init` grew `--profile {startup,enterprise,regulated}` + `--presets coreSecurity,cisAws,...` (profiles as data, 816 unit tests).
5. **v1.9.37 — Quick Start order fix on npm + CI gating.** release.yml got a `gate` job (Node 24) and `publish needs: [gate]` so a correctness regression can't ship. ci.yml no longer fires on tags.
6. **Post-release (unreleased, on main) — Stryker mutation testing.** Evaluated mutation testing on the engine (`evaluate.ts`: 74.82% score, 438 survived — 180 StringLiteral + mixed logic) and the profiles module (52.85%). Triage found NO real verdict-logic gaps; the skip-optimization cluster in `evaluate.ts` (L2403-2413) is disabled for Stryker via `// Stryker disable` comments. Kept as periodic/on-demand (`npm run mutation`), NOT in the CI gate — runtime + equivalent-mutant noise + the zero-friction thesis. Setup committed: `stryker.conf.json`, `.gitignore`/`.prettierignore` include `reports/`.

## Open questions / advisory answered this session

- **`init --tags`?** User proposed a new flag so the spec is "born with the enum of required tags." Recommendation: **hold off.** The profiles (`enterprise`/`startup`) already ship an `OrgTag` enum + tag rule; the marginal value of pre-filling 3 enum values doesn't justify the new flag + the identifier-derivation codegen (hyphens/dots/dup names) + the awkward composition with `--profile` (both define tags → two tag rules). Reconsider IF tagging clearly emerges as the dominant first-use case; then scope `--tags` to compose with `--presets`/alone only (error if combined with `--profile`).

## Known issues / gotchas (don't re-discover these)

### Permanent facts (not bugs)
- **npm no-republish** (above).
- **HCL parser is archived upstream.** `@cdktf/hcl2json@0.21.0` — source repo `hashicorp/terraform-cdk` is archived. Risk documented in `docs/specs/00-architecture-decision-record.md`. Future mitigation: compile `hashicorp/hcl/v2` to WASM + vendor the `.wasm`. No action now.
- **Strict no-fabrication for vocab additions.** Names must be verified against the provider Go `ResourcesMap` or observed from real `.tf`. Known-verified: `aws_eks*`, `azurerm_monitor_data_collection_*`, `google_service_networking_connection`, k8s types → `UTILITY_TYPES`.
- **GitHub/Markdown constraints.** Mermaid does NOT render on npm. README links must be absolute. Raw HTML unsupported in README. npm README diverged historically; `prepack` now copies root README → `./README.md` so the tarball is current.

### Process reminders
- **check-docs gate:** `npm run check-docs` regenerates + diffs the rule catalog. After ANY preset change, run `npm run gen-docs` + commit, or the gate fails. Same for examples: `npm run gen-examples` after touching `profiles.ts`.
- **Gate (run from `packages/cli/`):** `npm run typecheck && npm run lint && npm run format:check && npm test && npm run test:integration && npm run coverage && npm run check-docs`. Per action: run gates first, then `git add`, commit, tag, push, verify via `npm view` + `npx`.
- **Release flow:** bump `packages/cli/package.json` version → add CHANGELOG entry → commit → `git tag vX.Y.Z` → `git push origin main && git push origin vX.Y.Z` → release.yml publishes via GitHub OIDC + provenance. `gh` CLI is NOT installed — verify via `npm view @dotzen/dotzen version`.

## Immediate next steps (ranked)

1. **Nothing pending a release.** All changes since v1.9.37 are docs/CI/skill/mutation-testing setup (already on main, not version-bearing). Next release = v1.9.38 at user request when a user-facing change lands.
2. **Launch / adoption** — engine is feature-complete + documented + provenance-attested. A Show HN / r/terraform post is the #1 traction lever. Docs + README are launch-ready.
3. **Graph improvements** — essentially complete. Remaining: GCP graph conditions (low-applicability — GCP has no per-resource SGs; existing per-resource conditions cover its public-access controls).
4. **VS Code extension** — inline `.tf` findings (larger lift, high adoption value).

## Key file map

- **Engine:** `packages/cli/src/engine/evaluate.ts` — `buildGraph()` (~L310-520), `evalDenyIfReachable` (~L1935), `evalDenyIfSharedWith` (~L1975), `evalDenyIfReachableAttr` (~L2000), `denyValueExcludedByResourceAttr` (v1.9.31), skip-optimization block L2403-2413 (Stryker-disabled).
- **Normalize:** `packages/cli/src/hcl/normalize.ts` — `KNOWN_TYPES` (derived from vocab enums), `UTILITY_TYPES` silent-skip set, `tryEvalConcat`/`tryEvalTernary`/`tryEvalComparison`, `STRUCTURAL_REF_BY_TYPE`.
- **CLI:** `packages/cli/src/cli/profiles.ts` (profiles as data — startup/enterprise/regulated bundles), `init` command (`--profile`/`--presets`).
- **Stryker:** `packages/cli/stryker.conf.json` (mutate `src/engine/evaluate.ts`, perTest).
- **CI:** `.github/workflows/ci.yml` (no tag triggers), `.github/workflows/release.yml` (`gate` job + `publish needs: [gate]`, actions@v7, `npm publish --provenance`).
- **Docs:** `docs/ROADMAP.md` (status-at-a-glance + dogfood log), `docs/specs/00-architecture-decision-record.md` (HCL parser risk), `docs/user/` (tutorial + how-tos + DSL ref + auto-gen rule catalog).
- **Examples:** `examples/{startup,enterprise,regulated}/.zen/spec.ts` (generated via `npm run gen-examples`).
- **Skills:** `.claude/skills/dotzen-engine-dev/SKILL.md`, `.claude/skills/dotzen-release/SKILL.md` (release.yml snippet synced — gate job + Node 24), `.claude/skills/dotzen-spec-authoring/SKILL.md`.

## How to resume

```bash
cd /Users/ealmachado/projects/dotzen
git pull origin main
# verify state:
npm view @dotzen/dotzen version   # should be 1.9.37
git log --oneline -10             # latest commits
```

Then read `docs/ROADMAP.md` (remaining items + dogfood log) + this file (session context) + `AGENTS.md` (conventions) and pick a direction.

## Session N+1 — 2026-08-11 — session memory harness

**Goal:** close the "agent didn't proactively pull context at session start" gap + the "wins rot, only failures captured" asymmetry. Built the full Tier 1 + Tier 2 + Tier 3 stack from the design discussion.

**Shipped (uncommitted, on `main` working tree):**

- `docs/LESSONS.md` — two-sided append-only log (KEEP/AVOID), 5 seeded entries covering release/parser/CI/engine/process.
- `docs/DECISIONS.md` — one-liner choice log with rejected alternatives.
- `packages/cli/scripts/session-context.ts` + `npm run context` script — deterministic state blob (last tag, drift, npm ver, lesson count).
- `docs/SESSION_HANDOFF.md` — switched from "delete after absorb" → rolling append-only.
- `AGENTS.md` — new "Session bootstrap" section + "Persistence mechanisms" inventory + "When to append to the logs" rules.
- `.opencode/plugins/memory.js` — fires on `experimental.session.compacting`; injects the 4 memory files into compaction context so memory survives context-window compression mid-session.
- `.opencode/plugins/session-state.js` — one-shot reminder on first bash of each session (mirrors `graphify.js` pattern).
- `.githooks/post-commit` + `core.hooksPath = .githooks` — regenerates `.session/state.md` on every commit. Gitignored.
- `CLAUDE.md` — extracted §7's 140-line illustrative condition list (which rotted between releases and explicitly deferred to authoritative sources) into a tight family summary + pointers. 442 → 350 lines, 27K → 20K.
- `.gitignore` — added `.session/`.

**Verified:** typecheck + lint + format + 816 unit tests green. Plugin/hook syntax checked. `npm run context` runs clean. `.githooks/post-commit` writes correct `.session/state.md`. Graphify updated.

**Not done:**
- Aggressive caveman-compress of `CLAUDE.md` — declined as lossy on technical reference; structural trim done instead.
- No release. Nothing here is version-bearing (all meta/tooling/docs).

**Next session resume:** run `npm run context` from `packages/cli/`, grep `docs/LESSONS.md` for the topic, decide direction. If adopting a real engine change, this harness now forces you to see the rolling memory before acting.

## Session N+2 — 2026-08-18 — rebrand recovery + naming sprint (INCOMPLETE — see docs/REBRAND.md)

**Goal:** recover the lost rebranding plan (original discussion died with a pre-harness session) and drive it to a locked name.

**Recovered + decided (full detail in `docs/REBRAND.md`):**
- Trigger confirmed: trademark conflict on "dotzen". Scope: total rebrand (all 6 axes).
- Locked: umbrella **tafros** · pattern **C** (mascot + coined technical name) · mascot **crocodile** · GH `tafros-hq` direction · domain `tafros.dev` direction.
- Naming sprint: ~40 candidates screened (npm + GitHub + DDG common-law). Front-runners: **Squama, Sphragis, Gharial, Erkos**. Sobek was the user's pick but stepped back for zero-risk (Hi-Rez/Smite class-9 adjacency + 4 live USPTO apps). Suchus deprioritized (pronunciation). Animal-type architecture dead on npm.
- Strategy: governance-OS endgame accepted as direction (npx-compatible, NixOS as reference architecture, "pure function of the spec" thesis), launch stays wedge-shaped ("control plane" for buyers, "NixOS for governance" for devs). OS architecture work = DomainAdapter isolation, 3-6mo, post-rebrand.

**Open (blocking Phase C-E execution):**
- Tool name — user holding. Live candidates + screening data in `docs/REBRAND.md` matrix. Don't re-screen; data is current as of 2026-08-11/18.
- Contract-file renames (`dotzen.json`, `.zen/`) — recommend yes, decide with name.
- tafros-hq org / npm org / tafros.dev — unclaimed, user action required.

**Also this session:** model switch prep — glm-5.3 exists only under `zai-coding-plan` provider (not plain `zai`); restart + `/models` → ZAI Coding Plan group, or pin `"model": "zai-coding-plan/glm-5.3"` in config. Session restarted for this.

**Next session resume:** read `docs/REBRAND.md` first. If name locked → Phase C checklist. If still holding → live candidates are Squama/Sphragis/Gharial/Erkos; present, don't push.

## Session N+3 — 2026-09-01 — VS Code spec + full security audit + qs fix

**Goal:** session-start memory recovery, then VS Code extension design, then a full cybersecurity review of the project.

**Shipped:**
- `docs/specs/11-vscode-extension.md` (NEW) — name-agnostic extension design: bundled in-process engine (prereq: export `check` from package index), CLI coexistence, severity/trigger tables, lockstep versioning, Marketplace + Open VSX, P1–P3 phasing gated on rebrand name. Commit `2c3296c`.
- Full security audit (engine src, CI workflows, release pipeline, gitleaks config, SARIF/terminal rendering, dynamic regexes, prototype-pollution vectors): zero critical/high; all 8 dynamic-RegExp sites escape-verified (`parse.ts:43`, `normalize.ts:2487`, `evaluate.ts:1781`); no child_process/eval/vm; OIDC trusted publishing confirmed.
- `packages/cli/package.json` + lockfile — `overrides.typed-rest-client.qs = "6.15.3"` (GHSA-q8mj-m7cp-5q26 moderate DoS; exact pin made `audit fix` a no-op). Dev-only chain via Stryker. Audit → 0 vulns; 816 tests green. Commit `fc12e1d`.
- `docs/LESSONS.md` — audit-gate blind spot + override lesson (in `fc12e1d`).
- Both commits rebased onto Renovate #9 (`5faf4e6`) and pushed to origin/main.

**Deferred / blocked:**
- VS Code extension BUILD — gated on rebrand tool-name decision (`docs/REBRAND.md`; candidates Squama/Sphragis/Gharial/Erkos, user holding).
- Security hardening recs #2–#3: README trust-boundary note (spec.ts exec), C0/C1 control-char strip in `makePaint` (`src/report/report.ts:23`).
- Stale `wip-2026-08-18-1540` tag: its work landed in `ee015a1` — delete it.

**Next resume step:**
- Rebrand decision is the global blocker (name → Phase C → VS Code P1 → launch). Read `docs/REBRAND.md` first; if name locked, run Phase C checklist.

## Session N+4 — 2026-09-01 — docs deep-read + stale user-docs fixes

**Goal:** onboard a fresh agent via a full docs read (all 11 specs + user docs + memory files), then fix the staleness the read surfaced.

**Shipped:**
- Full read-through: specs 00–08/10/11, user docs, REBRAND/ROADMAP/LESSONS/DECISIONS, launch post. Context loaded.
- `docs/user/what-it-does.md` — replaced stale "No multi-hop dependency graph (yet)" bullet (graph layer shipped v1.9.26–29) with the real limit (graph rules are module-scoped; module-output edges are a future iteration, per spec 10); added a topology-aware bullet to the capabilities list; rule counts 140 → 144 (verified against the generated catalog).
- `docs/user/reference/dsl.md` — rewrote the "known edge case" note about NAT-gateway `subnet_id`: resource-type-aware classification shipped in v1.9.29 (`classifyEdge` + `STRUCTURAL_REF_BY_TYPE`, `engine/evaluate.ts:330`).
- Commit `ced968d` "docs(user): fix stale graph-layer claims" pushed to origin/main (owner-push bypass accepted — docs-only, per the 2026-09-01 ci lesson). check-docs gate green.
- LESSONS: docs-staleness entry appended (same date).

**Not done / notes:**
- `dsl.md` has a **pre-existing** prettier warn — root `docs/` is outside the `packages/cli` format gate; left as-is deliberately.
- N+3 deferred security recs still open: README trust-boundary note (spec.ts exec), C0/C1 control-char strip in `makePaint` (`src/report/report.ts:23`), stale `wip-2026-08-18-1540` tag deletion.
- This section + the LESSONS entry are uncommitted by design (`/handoff` never commits — explicit user action).

**Next resume step:** unchanged from N+3 — the rebrand tool-name decision is the global blocker (`docs/REBRAND.md`; live candidates Squama / Sphragis / Gharial / Erkos — present, don't push).

## Session N+5 — 2026-09-01 — rebrand: erkos umbrella locked + Phase D inventory

**Decided:**
- **Umbrella brand = erkos** (user decision; supersedes the 2026-08-18 tafros lock — DECISIONS.md entry added). Derived identities: GH org **erkos-hq** (github.com/erkos taken by an inactive 2011 account — verified; erkos-hq verified open), npm scope **@erkos-hq/<tool>**, domain direction **erkos.dev** (DNS unresolved — verify at registration).
- **Tool name still open** (user holding: "None for now. I'll rebrand the tool name"). Live candidates: Squama / Sphragis / Gharial — all re-verified free on npm 2026-09-01. Gharial's *erkos odonton* tie is restored by the flip; Erkos is no longer a candidate (it's the umbrella).

**Shipped:**
- Full rebrand blast-radius inventory (3 explore agents): **1,063 textual occurrences / 112 files** + filename-only artifacts (43 `dotzen.json`, 46 `.zen/` dirs, `bin/dotzen.js`, 3 `.claude/skills/dotzen-*` dirs). Discovered beyond the original Phase D list: second synthetic ruleId `dotzen.ungoverned` (`report.ts:308`), `DOTZEN_ENV_FILE`/`dotzen.env` + `.gitignore:8`, SARIF driver name (`report.ts:327`), ci-templates emitted YAML, trusted-publisher binding being npm-side repo-identity (not just YAML).
- **Phase D execution playbook embedded in `docs/REBRAND.md`** (18-row coupling table + ordering + clean-files list) — the mechanical rebrand is executable by any future session with zero re-discovery the moment the tool name locks.
- REBRAND/DECISIONS/SESSION_HANDOFF updated per append-only convention (tafros rows superseded with dates, not deleted).

**Blocked on user:**
- Tool name → then Phase C remainder (repo transfer to `erkos-hq/<tool>`, Trusted Publisher registration), Phase D (one branch/PR, squash as v2.0.0 prep), Phase E (publish, deprecate `@dotzen/dotzen`, launch post), VS Code P1.
- Name-independent NOW: create GitHub org **erkos-hq**, npm org **erkos-hq**, optionally register **erkos.dev** (~15 min).

**Next resume step:** read `docs/REBRAND.md` (updated matrix + playbook). If tool name locked → Phase C items 2/4 (repo transfer + TP registration), then execute Phase D from the embedded table.

## Session N+6 — 2026-09-01 — PLUVIAN LOCKED + Phase D executed on `rebrand/v2`

**Decided:** tool name = **pluvian** (user; after 3 screening rounds — see REBRAND.md rounds 1-3). Package **`@erkos/pluvian`**, binary `pluvian`, repo `erkos-hq/pluvian`, contract `.pluvian/` + `pluvian.json`. npm keeps the clean `@erkos` scope (decision entry in DECISIONS.md).

**Phase D EXECUTED** (branch `rebrand/v2`, pushed, tip `4a667cf`; 4 commits to squash):
- Package identity: `@erkos/pluvian@2.0.0`, bin `pluvian` → `bin/pluvian.js`, URLs → `erkos-hq/pluvian`, lockfile regenerated.
- All contract surfaces: jiti alias `@erkos/pluvian` (load.ts), `pluvian.json`/`.pluvian/` discovery (config.ts), scaffold output, `PLUVIAN_REQUIRES_APPROVAL`/`PLUVIAN_ENV_FILE`/`pluvian.env`, ruleIds `pluvian.module-following`+`pluvian.ungoverned`, `# pluvian:ignore`, SARIF driver `@erkos/pluvian`, ci-templates, internal identifiers `EngineError`/`EngineConfig`/`readEngineConfig`.
- 93 on-disk renames (43 pluvian.json, 46 .pluvian/, bin, 3 skill dirs); generators re-run; docs sweep (historical logs preserved w/ dated notes); CHANGELOG 2.0.0 w/ migration checklist; README brand line (crocodile-bird story).
- **Full gate green: typecheck, lint, format, 816 unit + 40 integration, coverage, check-docs.** Repo-wide audit: zero `dotzen` refs outside historical logs. Graphify updated.
- One accident fixed in-branch: `git add -A` briefly committed the untracked tooling dirs (75 files); untracked again — untracked set now identical to pre-branch.

**Blocked on user (Phase C + merge + Phase E):**
1. Create GitHub org **erkos-hq**; create npm org **erkos**; optionally register **erkos.dev**.
2. Transfer repo → `erkos-hq/pluvian`; `git remote set-url origin https://github.com/erkos-hq/pluvian.git`.
3. Register Trusted Publisher on npm: `@erkos/pluvian`, owner=erkos-hq, repo=pluvian, workflow=release.yml (else publish fails ENEEDAUTH at tag time).
4. Open PR: `https://github.com/ealmachado-eng/dotzen/compare/main...rebrand/v2` → squash-merge AFTER the transfer (so new links resolve on landing).
5. Phase E: tag `v2.0.0` → publish w/ provenance → verify → `npm deprecate @dotzen/dotzen@*` → re-record demo GIF (demo.tape updated; the gif still shows old output) → launch post rewrite/post.
- Note: VS Code extension P1 (spec 11) unblocks after merge.

## Session N+7 — 2026-09-02 — v2.0.0 SHIPPED: dotzen → @erkos/pluvian

**Shipped:**
- PR #12 squash-merged (`834d8fe`); tag `v2.0.0`; **`@erkos/pluvian@2.0.0` published with SLSA provenance** (trusted publishing, fully tokenless); `@dotzen/dotzen@*` deprecated with migration pointer. Repo live at `github.com/erkos-hq/pluvian`.
- En route fixes (all in the squashed PR): fast-uri HIGH advisories (`npm audit fix`, lockfile-only); **gitleaks job → direct checksum-pinned v8.30.1 binary** (gitleaks-action demands a per-org license after the transfer; free key from gitleaks.io must match org name exactly — see LESSONS 2026-09-02).
- **Demo GIF re-recorded** against the published package (pluvian branding, clean output; tape: `--yes` on the visible command, portable `cd demo`, 30s pre-warm) — on branch `docs/demo-gif` (org ruleset now REQUIRES PRs; no more owner bypass).

**Org-transfer facts (new):**
- Org rulesets decline direct main pushes (no inherited owner bypass) — everything is PRs now unless a bypass list is added in org Settings → Rules.
- Renovate did NOT follow the transfer — install the app on `erkos-hq` or dep updates silently stop.
- PAT needs `workflow` scope for workflow-file pushes.

**Remaining (next session):**
1. ~~Merge `docs/demo-gif` (PR via compare link) — README embed then shows pluvian.~~ (done — merged as #13, `2e0bfb5`)
2. Launch-post rewrite for pluvian (`docs/launch/launch-post.md` — name-swept only) + actually post (Show HN / r/terraform).
3. ~~Renovate install on `erkos-hq`~~ (done — superseded 2026-09-03); optionally re-request GITLEAKS_LICENSE for org `erkos-hq` and restore the action.
4. ~~VS Code extension P1 (spec 11; prereq: export `check` from the package index — its own version-bearing release).~~ (done — N+8, 2026-09-03)
5. Optional: register erkos.dev.

## Session N+8 — 2026-09-03 — VS Code extension P1 SHIPPED + v2.1.0

**Goal:** understand the project whole, then build the VS Code extension P1 (spec 11) as two PRs feeding one v2.1.0 release.

**Shipped:**
- **PR #14** (`04148ff`) — engine public API: `check` + `CheckReport`/`Violation`/`Unevaluable`/`EngineError`/`Result` types + `readEngineConfig` exported from `packages/cli/src/index.ts`; `check(opts.enforcePin)` (false = run despite a `pluvian.json` version-pin mismatch — the extension's notify-and-run policy); `./package.json` subpath export; `tests/integration/fixtures/version-pin/` + 4 integration tests.
- **PR #15** (`6ab3164`) — `packages/vscode` (spec 11 P1): pure `diagnostics.ts`/`engine-bridge.ts`/`debounce.ts` + `extension.ts` glue; severity per spec table; CNE Hint default-on, ungoverned behind setting; 16 tests incl. real in-process `check()` vs `demo/` + lockstep version guard; **staged-closure VSIX packaging** (`scripts/package.mjs` — engine as REAL files: jiti `__dirname` alias + hcl2json WASM can't be esbuild-inlined; `file:../cli` breaks vsce's `npm list`) + **VSIX smoke gate** (`scripts/smoke.mjs` — unzip + run bundled engine vs `demo/`) + `vscode` CI job in `ci.yml`.
- **v2.1.0 released** — tag pushed; gate+publish green; `@erkos/pluvian@2.1.0` on npm with SLSA provenance (verified via `npm view`).
- **PR #16** (`c017a96`) — Renovate esbuild ^0.28.0 (vscode devDep; already lock-resolved, spec alignment only).
- **PR #17** (`054d05a`) — CodeQL High alert #8 (`js/file-system-race`, `gen-examples.ts`) fixed via read-directly-ENOENT; alert state now `fixed`, 0 open code-scanning alerts. Other cleared `existsSync` sites deliberately untouched.
- **Ruleset:** `require-ci-on-main` (repo-level, id 20022018) now requires the `vscode` check — added via API **PUT** (PATCH 404s — GitHub returns 404 for an unregistered method on a valid path; LESSONS entry supersedes the wrong token-blame diagnosis).
- **PR #18** (`a9b6006`) — memory docs (ruleset PUT lesson; Renovate-done strike).
- **gh CLI adopted** this session (`brew install gh`): PR create/checks/merge all via gh; token now carries `admin:org`.
- **Advisory (no repo change):** consulting-company partnership discussion — protect via trademark registration (pluvian, classes 9+42) + certified-partner agreement (trademark license + revenue share + non-circumvention) + open core (FSL for spec-05 surfaces) + CLA; fork risk assessed low (maintenance treadmill is the moat). No decision taken; thread open.

**Deferred / blocked:**
- **VS Code P2** — ignore Quick Fix, multi-root workspaces.
- **VS Code P3** — Marketplace + Open VSX publish (needs publisher account, `VSCE_PAT`, OVSX token; final marketplace id decided then — manifest is `pluvian-vscode`/publisher `erkos`).
- Launch post rewrite/post for pluvian (`docs/launch/launch-post.md`) — still the #1 traction lever; natural pairing with P3 (extension installable at launch).
- N+3 leftovers still open: README trust-boundary note (spec.ts exec), C0/C1 control-char strip in `makePaint` (`packages/cli/src/report/report.ts:23`), stale `wip-2026-08-18-1540` tag deletion.
- ~~Optional: register erkos.dev.~~ (done — 2026-11-23; DECISIONS entry appended)

**Next resume step:**
- `npm run context` from `packages/cli/`; pick between launch post (P3-pairing recommended: publish the VSIX, then post) or VS Code P2. Engine/CI/ruleset current; nothing mid-flight (no WIP tag — clean tree; this section + the DECISIONS line below are uncommitted by design, per `/handoff`).


## Session N+9 — 2026-11-12 — consolidated: Sep–Nov maintenance + v2.2.0 + charax design sprint

**Goal:** (consolidated — four working sessions since N+8 ended without handoff sections; reconstructed from git log #23–#38. LESSONS entry appended about exactly this.)

**Shipped:**
- **Audit clears ×2:** Sept (#24: qs override 6.16.0 itself entered the advisory range → 6.17.1 both manifests, vitest 4.1.12; the September no-fix `braces` advisory cleared upstream) and Oct (#27, same playbook). Both packages audit 0; `vscode` CI job still has no audit step (fine while clean).
- **Renovate majors via dashboard (#2):** #29 Node 26 (ci + release runners; **trusted publishing + SLSA provenance verified live on Node 26 at v2.2.0** — the old Node-pin worry is closed), #30 dev-dep majors (vitest 5, Stryker 10, @types/node 26, vsce 4) + **package.mjs hoisting fix** (staged closure now resolves deps from packages/cli/dist instead of assuming flat node_modules — LESSONS "hoisting is not a contract").
- **TS 7 recheck (#32):** GA since Jul 2026 but no compiler API → typescript-eslint cannot support (#12518); Renovate block stays; recheck on tsgolint news. DECISIONS updated.
- **ROP review + fix (#35):** two escaped exceptions closed — `ConfigInvalid {path, detail}` EngineError variant (malformed/unreadable pluvian.json) + `parseDir` readFileSync moved inside the guard (TOCTOU → ParseFailed). tsc exhaustiveness found two consumers the analysis missed (report.ts renderError, extension describeError). First direct unit coverage of readEngineConfig; config.ts line coverage 42→71%.
- **v2.2.0 RELEASED (#36, tag `v2.2.0`):** npm latest 2.2.0, SLSA provenance verified; smoke.mjs now derives the VSIX name from package.json (hardcoded `pluvian-2.1.0.vsix` broke on the first bump — LESSONS). Release lessons in #37.
- **npm registry hygiene:** `2.0.0-rc.1` deprecated with pointer + stale `next` dist-tag removed (user ran with OTP; this shell cannot complete 2FA).
- **Docs sweep (#38):** two `npx @pluvian` rebrand leftovers fixed in `read-the-output.md`; ROADMAP at-a-glance refreshed (822+45 tests, public library + extension noted).
- **charax design sprint (no repo changes — advisory):** naming screened (npm/GitHub/common-law): finalists **charax** (χάραξ, palisade stake; χαρακτήρ "the identifying stamp" etymology; pluvian-grade clean) and **pylae** (πύλαι, gates); `kleido` killed by Kaleido.io (IAM-adjacent phonetic twin) + Arm Kleidi. Recommendation: **fort route** (erkos scene absorbs the animals; enterprise identity buyers; systematic namespace) over animal route; **not locked — user holding**. Capability map sketched: escalation detection = stateful reachability + technique catalogs as presets; dataset flywheel (engine-as-oracle over synthetic identity graphs); agentic scope-creep = the white space. DSL verdict: keep fluent interface for both tools (preserve sugar→IR boundary for charax; fix per-resource narrowing someday); ROP verdict: right choice, keep for charax.

**Deferred / blocked:**
- ~~**VS Code P3**~~ (Marketplace half DONE — 2026-11-23: `erkos` publisher + org-scoped `VSCE_PAT` (verified; Jan-2027 global-PAT deprecation moot), publish-extension pipeline (#47), **`erkos.pluvian-vscode` 2.2.2 LIVE** with VSIX attached to the GH release. Remaining: Open VSX account + `OVSX_PAT` job; listing icon + erkos.dev badge when brand assets/domain verification land — all non-blocking.)
- **Launch post** (`docs/launch/launch-post.md`) — pair with P3.
- VS Code P2 (ignore Quick Fix, multi-root).
- N+3 leftovers still open: README trust-boundary note, C0/C1 strip in `makePaint` (`packages/cli/src/report/report.ts`), stale `wip-2026-08-18-1540` tag.
- charax: name decision + `@erkos/charax` npm reservation — user holding; trademark filing (classes 9+42) and erkos.dev still optional open threads.

**Next resume step:**
- `npm run context` from `packages/cli/`; the user-side blockers are the P3 accounts (Marketplace + Open VSX) — everything code-side is ready. If charax name gets locked instead: reserve scope, DECISIONS entry, then design doc (IR first, builder second).

## Session N+10 — 2026-11-27→30 — v2.4.2/v2.4.3 icon pipeline + erkos.dev live

**Goal:** fix the extension icon's font rendering, finish GitHub brand assets, and ship erkos.dev on its own domain.

**Shipped:**
- **v2.4.2 (#62, tag v2.4.2):** icon rendered from real Red Hat Display Bold glyph paths (opentype.js, `/p` as one string for kerning); `icon-paths.svg` committed as regeneration source. Root cause of the 2.4.1 fallback: sharp/librsvg can't load Google Fonts — paths are the only deterministic route.
- **v2.4.3 (#63, tag v2.4.3):** `/p` enlarged to 64% of canvas (`packages/vscode/scripts/icon.mjs` — committed generator, takes fill-ratio arg); stale text-based `icon.svg` deleted.
- **LESSONS (in #62):** opentype.js `roundDecimal` NaN cache poisons SVG path data (string-concat "e+2" trick breaks on denormal decimal noise; NaN cached forever per decimal key) → local serializer required. Also: ink-extent checks can't see interior missing glyphs — use per-column ink profiles / full transcription.
- **Renovate #58** merged (dev deps, lockfiles only).
- **erkos.dev brand assets** (erkos-hq/erkos.dev repo, `brand/`): org avatar `.e` (1024, dot tight to the e, optical center weighted to the e), amber-dot variant, GitHub social preview 1280×640, site OG 1200×630 — all via `brand/generate.mjs` (glyph-path pipeline, per-glyph `<path>` elements, own serializer). Fonts TTFs committed under `brand/fonts/` (OFL).
- **erkos.dev site work:** heading optical-balance system (DP partition in Base.astro — fewest lines → equal lines biased fuller-first-line → orphan guard <35%; CSS `text-wrap:balance` provably does NOT equalize line lengths, and SplitType inline-block words defeat wrapping entirely); per-line reveals; CTA craft (explicit transition properties, npx button in JetBrains Mono + click-copies-to-clipboard, UA `<button>` reset, focus radius snap fixed); mobile fixes (scroll-hint overlap on stacked CTAs, stats SSR final values, progress bar native-scroll listener + moved outside the reduced-motion branch); counters+bar+pulse exempt from prefers-reduced-motion (spatial motion gated; value/opacity transitions and functional indicators are not).
- **erkos.dev DEPLOYED:** Cloudflare Pages project `erkos` (erkos-7ks.pages.dev), zone erkos.dev Active (NS jasmine/merlin via Namecheap), custom domains erkos.dev + www → CNAME erkos-7ks.pages.dev (imported Namecheap parking records were the blocker — "CNAME record not set"), Universal SSL, http→301→https. Verified: /, /pluvian/, /engyos/, og-image all 200.
- **erkos.dev docs:** `docs/DESIGN.md` (brandbook/design system), `docs/LESSONS.md` (site design lessons), `docs/SESSION_HANDOFF.md` — this repo now keeps its own memory.

**Deferred / blocked:**
- GitHub org avatar `.e` + repo social preview: manual uploads, user's hands (paths in brand/github/).
- npm README with new brand identity — not started.
- www→apex 301 (cosmetic; both serve 200).
- Pages CI/CD via GitHub integration (deploys are manual `wrangler pages deploy` today); wrangler OAuth token lives in wrangler config, refresh via `npx wrangler login`.
- engyos design doc + @erkos/engyos npm reservation — untouched.

**Next resume step:**
- erkos.dev: pick up at `docs/SESSION_HANDOFF.md` in erkos-hq/erkos.dev (design docs are the entry point). pluvian: nothing mid-flight — next natural move is the npm README refresh or engyos design doc.

## Session N+10 addendum — 2026-12-01 — continued after handoff

- **v2.4.4 (#67, tag v2.4.4):** docs-only release — the npm README is frozen
  per published version, so the brand-led README (wordmark + badges, #65/#66)
  shipped as a version bump. npm + both marketplaces at 2.4.4, verified.
- **README brand work:** #65 (opening: `/pluvian` mark, badges, channels —
  npm README had never mentioned the extension), #66 (wordmark PNG replaces
  the text H1; asset `docs/assets/pluvian-wordmark.png`, generated by
  erkos-dev `brand/wordmark.mjs` — glyph-path pipeline).
- CI quirk met: a gitleaks check-run sat `pending` forever (job reported
  success; `gh pr view --json mergeStateStatus` = CLEAN was the truth).

## Session N+11 — 2026-12-03 — whole-project review + v2.5.0 correctness plan (IN PROGRESS)

**Goal:** understand the project end to end (fresh model), grill the user on what the code contradicts, then execute the agreed plan. Decisions: `docs/DECISIONS.md` 2026-12-03 entries.

**Found (all reproduced against the built CLI):**
1. Cross-resource scope was per FILE, not per module instance → multi-file roots/modules: false violation (`mustHaveAssociated`) + silent false pass (`denyIfReachable`).
2. `# pluvian:ignore` inside a followed module file never matches (check.ts compares the FIRST trace segment); the extension Quick Fix inserts exactly that kind.
3. CI templates emit `npx @erkos/pluvian@1` (no 1.x on npm) and `init` points at `src/templates/ci-templates.ts` (not in the tarball).
4. `pluvian.json` missing `spec` → raw TypeError (`✗ unexpected error`), not `ConfigInvalid`.
5. One unparseable `.tf` → the extension clears all diagnostics + pops an error on every save.
6. Doc drift: ADR decision line + engine-dev skill (parser), doc 02 (`const enum`), doc 08 (count / each.value.field limits), README stats + `@1`, doc 01 `@1`.

**Plan — one 2.5.0 (steps 1–2 merged as #77; later steps: one branch + PR each, off `main`). Model per step is the user's request: STOP and ask the user to switch models at the marked points.**
1. [Opus] Record decisions + this plan. — DONE
2. [Opus] Module-instance scope fix (test-first: multi-file unit + integration fixtures), graph moved to `engine/graph.ts`. — DONE, merged as #77 (`b6f539b`; gate PASS ×3: 841 unit + 46 integration + 31 vscode, coverage ok, Semgrep/gitleaks/audit clean; `moduleInstance` uses string ops, not a regex — the security scan measured the regex as quadratic). → then **STOP: ask the user to switch to Sonnet** for steps 3–7.
3. [Sonnet] Module-file ignore matching (last hop minus label; reproduction in the N+11 findings). — DONE, merged as #78 (`e40c8e7`; CI green incl. Semgrep after one bidi-literal fix in a test); mechanism = per-call trace key + exact match + injective (escaped) traces; the security gate forged the first design, then found the non-injective traces).
4. [Sonnet] Pin re-exec (loop guard, install-failure fallback to the refusal, `PLUVIAN_NO_REEXEC=1`). **FINAL MECHANISM (gate round 5): `npm install --prefix <empty dir> --ignore-scripts` + `<this node> <installed bin>` — NOT `npx`; the round 1–4 notes below describe the earlier `npm view` preflight + `npx --package` design they reviewed, kept as history.** — BUILT on `feat/pin-reexec` (`cli/reexec.ts` + `main.ts`; preflight `npm view` instead of the npx exit code — see DECISIONS; verified once against the real registry with a 2.4.3 pin); gate round 1 done (tests/quality PASS; security: no FAIL-grade issue, N1–N9 triaged — fixed N2/N4/N5/N6/N7/N8/N9 + DEP0190, N1 resolved by the user's decision: the re-run isolates from the project `.npmrc` (`--prefix <empty dir>`) unless pluvian was started via npx — see DECISIONS; N3 wording corrected; verified for real against the registry from inside a project with a hostile `.npmrc`: pre-installed mode re-ran, npx mode refused). **Gate round 3** (security FAIL → fixed): Semgrep blocked CI (`detect-child-process` ×2 + `spawn-shell-true` ×2 → four justified `nosemgrep`; local run with the CI command now 0 findings); R3-1 `npm run` exports `.npmrc` as env that beats `--prefix` → lowercase `npm_config_*` scrubbed when isolating; R3-2 `npm_command=exec` ≠ fetched → also requires the engine under `_npx/<hash>/node_modules` (`startedViaNpx`, engine path = `realpath(__dirname)`); R3-3 bare spec ran a planted ancestor bin → `--package=<spec> -- pluvian`; R3-4 Windows temp-path rejection has its own message; R3-6 JSON-quoted `npm view` output accepted. Mutation-checked (scrub off / `startedViaNpx` always true → RED). **Gate round 4** (security FAIL → fixed): R4-1 HIGH `npm`/`npx` resolved through a PATH npm fills with the repo's `node_modules/.bin` (a committed `npm` ran; reproduced) → `trustedPath` (+ e2e plants a fake `.bin/npm`/`npx`, cwd = repo, both trust modes); R4-2 MEDIUM non-isolated mode ran a planted local `node_modules/@erkos/pluvian` instead of fetching → `--prefix <empty dir>` ALWAYS, `.npmrc` copied into it in npx-fetched mode (`seedNpmrc`; npm exports only part of the config as env); message for the isolated fallback now says it also ignores lowercase `npm_config_*`. Real-registry reruns against the built CLI: planted `.bin/npm`+`npx` never ran; planted local package never ran; hostile `.npmrc`: installed engine re-ran, npx-fetched layout refused (seed honoured). Found and fixed a VACUOUS check in my own e2e fake (no `ls` on its PATH → "dir is empty" always passed). **Gate round 5** (security FAIL → fixed by a redesign): R5-1 HIGH `npm exec` itself re-adds the repo's `node_modules/.bin` chain to the PATH of what it runs (a committed `node`/`sh` ran in the pinned engine's launch; `--prefix` and our cleaned PATH do not stop it) → the re-run is now `npm install --prefix <empty> --ignore-scripts …@<pin>` + `<this node> <installed bin> <args>` (no `npx`, no preflight, no shell for user args on any platform; `unsafe-args` skip gone, `unsafe-temp-dir` remains for Windows); replayed against real npm with planted `npm`/`npx`/`node`/`sh` in both trust modes, cwd and subdirectory: none ran. R5-2 stale `.npmrc` copy after a crash → `makeIsolatedDir` sweeps our own `pluvian-npm-isolated-*` older than 6 h (uid-checked, directories only, never through a symlink); R5-3 never copy the user's OWN `.npmrc` (`projectNpmrc` returns undefined for `~/.npmrc` / `npm_config_userconfig`); R5-4 `trustedPath` normalises `.`/`..` and folds case, drops a node dir that is itself a `node_modules/.bin`; R5-6 `seedNpmrc` uses `O_NOFOLLOW` + `fstat` + a 256 KiB cap (FIFO/symlink/dir skipped, tested). R5-5 (symlinked project `.npmrc` is not carried) is now reported as "could not install" instead of looking like violations. All 12 guards mutation-checked (each mutation turns tests red). Round 6 (test-runner PASS 990 + 31; code-quality PASS after one CHANGELOG Prettier fix; security-scan PASS — Semgrep CI command 0 findings, exactly 4 suppressed, gitleaks/audit clean, no new way for repo content to execute, verified with real npm 11.17 incl. npx `_npx` layout): fixed `--prefer-offline` (stale cached packument → ETARGET right after a release; test-first) and the overclaiming docs. Carried: (R6-2) the FIRST hop (`npm run`, `npx`, even for an installed engine) already reads the project `.npmrc` (`script-shell`, `node-options`) and a committed `node_modules/.bin/{sh,node}` runs under `npx` — npm's behavior; the documented mitigation is `cd "$RUNNER_TEMP" && npx @erkos/pluvian@2 check "$GITHUB_WORKSPACE"` (spec 03) → step 5 should put that form in the CI templates, deciding the mirror trade-off; (R6-obs) the `_npx`-layout requirement in `startedViaNpx` adds no security over `npm_command=exec` alone — kept (option C); revisit if mirror-only orgs refuse; (R6-4, step 7) `CLAUDE.md` §3 and `docs/specs/06-engine-architecture.md` (:24, :532) still say "CLI/CI keep refusing" — reconcile; (R6-5) `sweepStale` removes ANY dir of ours named `pluvian-npm-isolated-*` older than 6 h (no marker file) and retries an undeletable one every run — acceptable, a marker file would tighten it. PR #79 opened; CodeQL then flagged `js/file-system-race` (high) in `seedNpmrc` (lstat-then-open): fixed by one `O_NOFOLLOW|O_NONBLOCK` open + fstat (mutation-checked: without O_NONBLOCK the FIFO case hangs, without O_NOFOLLOW the symlink is copied), plus a short-read fix (copy only the bytes read). Carried: (R7-1) on Windows `O_NOFOLLOW` is undefined, so a symlinked project `.npmrc` is followed (bounded: same-user-readable file, parsed as config in a private dir) — fold into the Windows work (R3-4/L1); (R7-2) `sweepStale` lstat-then-rmSync is the next plausible CodeQL flag (not exploitable by another uid; `rmSync` removes a swapped-in symlink without following it, verified on Node 26) — dismiss with that rationale rather than contort the code.
   - **Carried (low, not fixed):** (R3-4) Windows temp paths with `~` (`RUNNER~1`), spaces or non-ASCII fall back to the refusal — resolve to the long path or run `node <npm>/bin/npx-cli.js` directly, together with L1 (needs a real Windows host / `windows-latest` job); (R3-5/R5-2) SIGINT/SIGTERM on the parent leaves the `pluvian-npm-isolated-*` dir (with a 0600 copy of the project `.npmrc` in npx-fetched mode) and the child running (`spawnSync` blocks the loop; would need async `spawn` + signal forwarding) — mitigated by the 6 h sweep; (R3-6) npm's stderr is dropped, so E401/E403/5xx all read "offline, or no such version", and the timeout message does not name the 120 s bound; (R4-3) `startedViaNpx` is spoofable only with code the attacker already has (a vendored engine under `<repo>/_npx/x/node_modules`, a committed symlink into a warm cache) — fail-safe on Windows case and a second `_npx` segment; (R4-4) the project `.npmrc`'s `node-options` reaches `NODE_OPTIONS` of npm's children (the first hop already has it) and operator-set LOWERCASE `npm_config_registry`/`proxy`/`cafile` are dropped when isolating (documented: use uppercase `NPM_CONFIG_*`); (R4-5 = step 5) `renderError` prints `required` raw + the copy-paste `run:` line; (info) isolated and un-isolated runs share `~/.npm/_npx/<hash(spec)>`, whose key ignores the registry — a package installed under a hostile `.npmrc` is reused later; `.claude/agents/code-quality.md` still claims eslint-plugin-security (dropped in dff296e).
   - **Carried to step 5 (pre-existing, found by this gate):** `renderError`'s `VersionMismatch` prints `required` raw — terminal-escape injection (OSC/CSI/C1/bidi) AND a copy-paste line `run: npx @erkos/pluvian@<pin> check` built from an unvalidated pin (`2.4.3; touch /tmp/x # check` is a runnable shell line). With the `pluvian.json` shape validation (`version` must be a string, `ConfigInvalid` otherwise): escape control characters in anything echoed from config, and show the `run:` suggestion only for an exact-semver pin.
   - Round 2 (security PASS, no Medium+; every fix held; 400k-string differential of EXACT_SEMVER vs npm's own `semver` = 0 differences): added `defaultSpawn`'s own shell-inert check (I1) and the e2e temp-dir cleanup (I5). Carried: (L1) `NoDefaultCurrentDirectoryInExePath=1` and the whole win32 path are UNVERIFIED on a real Windows host — add a `windows-latest` CI job with a planted `npm.cmd` in the cwd when Windows users appear (the unit tests only assert the variable is set); (I2) the `note:` line's `JSON.stringify(pin)` does not escape bidi characters — fold into step 5's shared sanitizer together with `renderError`; (I4) on a Windows timeout SIGKILL kills `cmd.exe` only (bounded by npm's own timeouts).
   - Not fixed (cosmetic): a SIGTERM to the parent does not stop the re-exec'd child (it finishes); non-ASCII / space-containing paths on Windows always fall back to the refusal.
5. [Sonnet] CI templates `@2` + `init` hint points at a docs page; `pluvian.json` shape validation → `ConfigInvalid`; shared `sanitizeForTerminal` for `renderError` and the `note:` line; `run:` only for an exact pin (R4-5). — BUILT on `feat/pin-config-hardening` (new: `version/pin.ts`, `report/sanitize.ts`, `tests/integration/cli-output.test.ts`; see DECISIONS "shape validation + one terminal sanitizer"). Gates/PR: see the PR. Left for step 7: spec 01 line 116 still says `@1`; hardened CI form deliberately not the template default (DECISIONS). Gate round 1 (security FAIL, Medium): `renderTerminal` printed resource/file/source/reason raw and the CHANGELOG claimed otherwise — fixed (sanitized there, in `init`'s directory label and in the last-resort catch via `renderUnexpected`), plus tag-block/variation-selector ranges, CRLF in multi-line detail, detail indentation (no forged line-start `run:`), `isExactPin` rejects numbers above 2^53−1, the generated spec header and `init` say `@2`. Carried: (I3) `terraform[].environment` is validated as a string only, not against the `Environment` enum — a typo such as `"prod"` silently disables environment-scoped rules for that root (pre-existing; candidate for a `could not evaluate`-style warning); `"version": ""` is accepted and means "no pin"; (pre-existing) a symlinked/FIFO `pluvian.json` (e.g. to `/dev/zero`) hangs `readFileSync` — same open-then-fstat treatment as `seedNpmrc`; Gate round 2 (PASS; no Medium+ in the diff; real-CLI hostile-project replay clean in pty/pipe, color on/off): fixed its Lows — `renderUnexpected` indents continuation lines and cannot throw (`Object.create(null)`), `init --profile/--presets` argv echo sanitized. **Found outside this diff (HIGH): `.gitleaks.toml` had no `[extend] useDefault = true`, so the CI gitleaks job ran ZERO rules (a planted `ghp_` token reported "no leaks") — FIXED in the CI PR `ci/gitleaks-defaults-pin-ovsx` (history clean with defaults on; guarded by `repo-hygiene.test.ts`).** Also carried: a pin to an engine older than 2.5 prints raw text (re-exec hands over stdio; not controllable); JSON/SARIF leave C1/bidi unescaped (machine formats, by design); `.github/workflows/{release,publisher-verify,ovsx-publish-existing}.yml` used `npx --yes ovsx@latest` — decided: the never-`@latest` rule covers CI tooling that holds a secret; now pinned `ovsx@1.4.0` in the same CI PR (manual bumps; Renovate cannot see `npx`). CI-PR gate (PASS) carried, not fixed: (L) `npx --yes @vscode/vsce@4` (release.yml:109, publisher-verify.yml:21) floats within 4.x with `VSCE_PAT` in scope — same class, pin exactly or run the lockfile'd devDependency; (L) `ovsx@1.4.0` still pulls its dependencies by caret range (no lockfile for `npx`); (I) actions pinned by major tag, not SHA, in jobs holding publish tokens / `id-token: write`; (I) `npm install` not `npm ci` at release.yml:44,82,121,126; (I) `pipx install semgrep` unpinned (ci.yml:123, no secret in scope); (I) `graphify-out/cache/stat-index.json` (untracked, not gitignored) trips `generic-api-key` — gitignore it before anyone commits it; (pre-existing) `eslint-plugin-security` is not actually loaded by either eslint config, so the lint gate is typescript-eslint only (the agent spec still claims otherwise). (step 6) `packages/vscode/src/extension.ts:73` says `npx @erkos/pluvian init` unversioned; (step 7) unversioned `npx @erkos/pluvian check|init` remains in `docs/user/what-it-does.md:16`, `how-to/use-the-extension.md:21,63`, `how-to/add-a-custom-rule.md:206`, specs 00 (:124, plus a stale `@1`), 01 (:116 `@1`), 04 (:104), 11 (:14).
6. [Sonnet] Extension parse-error UX (keep last good diagnostics, Error diagnostic on the failing file, status ⚠, popup only on manual check). — BUILT on `feat/extension-parse-error-ux` (new pure modules in `packages/vscode/src`: `errors.ts`, `project-state.ts`, `project-run.ts`, `serial-runner.ts`, `inert.ts`; `extension.ts` is glue only). Gate round 1 (tests PASS; quality PASS + 4 logic findings; security FAIL, Medium): a `showErrorMessage`/pin notice interpolated repository text, and VS Code notifications render `[text](command:…)` as clickable links (a file named `[Fix](command:…).tf` is a one-click command) — fixed at the cause: the popup has FIXED wording + a count (+ "Show output"), `pinNotice` quotes the pin only if it is a plain version, no repo text reaches any `show*Message` (verified by running the real bundled `extension.ts` against a fake `vscode` and hostile projects). Also fixed from the gates: missing spec file → Error on `pluvian.json` (the engine reports it as `ConfigNotFound{path: spec}`), runs requested during a run queue exactly one more (`serialRunner`; before, the save that FIXED the file could be dropped), Quick Fix withheld while ANY failing project contains the file (findings predate the edit), per-project exceptions become a visible failed state (never a stale result shown as current) and the screen is redrawn after every project, repository text inert + bounded in every plain-text sink (`inert`: Cc/Cf/Zl/Zp/tag/variation-selector supplement escaped, labels single-line, cut never splits a surrogate pair). Also done here: `physicalFile` decodes `%`/`›` escapes in followed-module paths (item 8 below — DONE) and no longer uses the quadratic label regex (the vscode half of P3 — DONE; `report.ts:177` is still the regex); the dormant message suggests `npx @erkos/pluvian@2 init` (`initCommand()` = bundled major). **Carried (not fixed):** (a) CI Semgrep scans only `packages/cli/src` (ci.yml:129), so `packages/vscode/src` gets CodeQL + audit but no Semgrep — proposed small CI PR: add it to the scan, pin the version (`pipx install semgrep` is unpinned), and compare `--config auto` with the explicit packs on the current tree before switching. **Semgrep now runs locally (user-approved 2026-12-04): 1.188.0 via `brew install pipx` + `pipx install semgrep`; the local command is explicit packs + metrics off, NEVER `--config auto` (it requires metrics and reports repo metadata): `semgrep scan --metrics=off --disable-version-check --config p/default --config p/javascript --config p/typescript --config p/security-audit --exclude-rule …path-join-resolve-traversal --exclude-rule …detect-non-literal-regexp packages/cli/src packages/vscode/src` (CI's two exclusions; run it under bash — zsh does not word-split a `$PACKS` variable; Semgrep scans tracked AND untracked files, 155 here). Step 6 result: 0 findings over both trees incl. the 11 new modules; a canary (child_process injection, `eval`, a bidi literal in a `.test.ts`) fired all three, so the rules are live.** The `security-scan` agent spec should switch to this command; (b) `packages/vscode/package.json` declares no `capabilities.untrustedWorkspaces` while the engine executes `.pluvian/spec.ts` via jiti — declare it explicitly (`supported: false`/limited) so Restricted Mode is intentional; (c) `inert` covers the claimed classes only — U+FE00–FE0F, Hangul fillers (U+115F/1160/3164/FFA0) and Zs spaces pass; (d) `canOfferIgnore` compares paths lexically (a case-only difference on a case-insensitive filesystem fails open) and an unsaved buffer can still drift from the last check's line numbers (`document.isDirty` guard would also block a second Quick Fix after the first); (e) a check that never settles (spec with a never-resolving top-level `await`) wedges the run queue until reload (pre-existing; needs a timeout); (f) `inert` duplicates the CLI's `sanitizeForTerminal` character classes (the engine API does not export it) — keep them in step or export one; (g) HCL columns count grapheme clusters, VS Code UTF-16 units — a squiggle can be a few columns off on lines with astral characters (whole line is used when no position); (h) `packages/vscode/icon-preview.html` is an untracked scratch file — do not commit; (i) `render()` now runs after EACH project (so the Quick Fix guard never disagrees with the screen): cost ~ projects × findings and a clear/set per project — if a workspace with many projects feels slow, render only the finished project's URIs; (j) `unexpectedError` always points at `<root>/pluvian.json`, which does not exist for the `.pluvian/pluvian.json` layout (carry the discovered config path through the throw path); (k) `inert` shows ZWJ/ZWNJ (Cf) as escapes, so a ZWJ-emoji sequence or Persian text with a ZWNJ reads as escapes in an error message — same trade-off as the CLI's `sanitizeForTerminal`; (l) pre-existing engine bug seen by the security gate: a ~3 MB resource label makes `hcl/normalize.ts:2501` throw `Invalid regular expression` (fails closed and visibly, exit 2 / failed state) — bound the label length there; (m) finding counts, log lines and tooltip rows are not bounded and scale with the repository. For step 7: `docs/user/how-to/use-the-extension.md` still says the CLI/CI "keep refusing" on a pin mismatch (stale since step 4) — fix with `CLAUDE.md` §3 and spec 06.
7. [Sonnet] Doc reconciliation (finding 6) + generated README counts guarded by `check-docs`. — BUILT on `docs/reconcile-2-5-0` (PR not opened yet — the user decides). **Generated counts:** `packages/cli/scripts/readme-stats.ts` (`computeStats`/`formatStats`/`replaceStats`; conditions counted from the `Condition` union with the TypeScript compiler API, rules from the validated presets, resource types from the four vocabulary enums) feeds `gen-docs`, which rewrites the `<!-- stats:start -->…<!-- stats:end -->` line in `README.md` and `packages/cli/README.md` and the resource-index header; `check-docs` now diffs those two READMEs too, and `tests/docs/readme-stats.test.ts` (15 tests) fails when either block differs from the computed stats. The test count and the version were dropped from the stats line (they rot on every PR). **Measured, not repeated:** 144 rules / 8 presets / **42** conditions (the docs said 44) / **1,106** recognized types (the docs said "~3,200" in ~12 places — wrong in every one; 65 types carry rules). **Doc 08** now matches the code (module-call `count = N` is a presence gate; `each.value.<field>` resolves) with two characterization fixtures (`module-for-each-field`, `module-count-gate`) and a 2.5.0 isolation note. **Reconciled:** ADR (WASM parser as the decision; pin re-exec note; `@2`), engine-dev skill (WASM, `ParseFailed`), CLAUDE.md §3 + counts, specs 01/02/04/06/11 (`enum` not `const enum`, `@2`, re-exec), the user docs and `packages/vscode/README.md` (`@2`, no more "CLI/CI keep refusing"), ROADMAP/handoff counts. **Not done here (step 8):** `docs/launch/launch-post.md` still says "~3,200" (lines ~110, ~158) — ask the user whether the posts are already published before touching them. **Decision to raise:** `packages/cli/README.md` is tracked but overwritten by `prepack` — untrack it (then `check-docs` need only guard the root README). **Gate round 1:** tests PASS, security PASS (Semgrep 0, gitleaks 0 with a canary that fires, npm audit at the high floor 0, no invisible characters beyond the pre-existing U+200B at `LESSONS.md:155`), quality FAIL — the stats line began with `<!--`, which markdown reads as a raw HTML block (the `**` showed literally on GitHub/npm and `prettier --check` failed on `packages/cli/README.md`): fixed by putting text before the marker (`> **Prose as Code** · <!-- stats:start -->…`) and proven with a real renderer (`marked`) plus a test. Also fixed from that gate: `countUnionMembers` now throws unless every member is a plain object type (a parenthesised group or alias reference used to be undercounted silently), one shared preset registry (`scripts/presets.ts`) replaces the duplicated list, both READMEs are validated before either is written. **Carried (not fixed):** the lint gate loads no security rules — `.claude/agents/code-quality.md` expects `eslint-plugin-security` but `eslint.config.js` only has `typescript-eslint` recommended and `package.json` has no such dependency; `(3 clouds)` in the stats line is hard-coded; the `security-scan`/`code-quality` agent specs should adopt the local Semgrep command and the real lint setup.
7b. [Opus] **Added 2026-12-03 by the user** — two pre-existing false-pass bugs from the step-3 security pass, fixed test-first BEFORE the dogfood run so it measures the corrected engine: (E1, item 11) nested keyed expansions must resolve call arguments against THIS block's `each.*`, not the outer instance's; (E2, item 12) `literalLinks` must be keyed by module instance (+ literal), not project-wide. Delicate scoping in `parse.ts`/`evaluate.ts` (same class as step 2) → **STOP after step 7: ask the user to switch to Opus.** Opus can then stay on through step 8's judging.
8. [Sonnet builds + runs, Opus judges] Dogfood harness (pinned repos incl. multi-file roots + script). **STOP after the run: ask the user to switch to Opus** to classify findings (real vs false positive) and rewrite the claims. Ask whether the launch posts (`docs/launch/launch-post.md`) are already published — if so, they need a correction.
9. Release prep for 2.5.0 (pluvian-release skill). **Ask the user before tagging** (publishes npm + both marketplaces).

Every step: test-first, then the three gate subagents in parallel; commits/PRs only when the user asks.

Note: `graphify-out/` (and `.codegraph/`, `.zcode/`) are untracked and NOT gitignored; `graphify-out/cache/stat-index.json` trips gitleaks `generic-api-key` (content hashes keyed by `*secrets*.tf` names) — never `git add -A` on this tree.

**Found during step 3 (not in the plan — needs a user decision):**
11. **[Medium, pre-existing, false pass] (E1) nested keyed expansions read `each.*` from the OUTER instance.** In `followModules` the call arguments are resolved with `resolveRaw(value, callerScope)`, and `callerScope` (the enclosing module's scope) already has the OUTER element's `each.value`/`each.key` bound. Outer `for_each = {a = "HTTPS"}` calling an inner module with `for_each = {x = "HTTP", y = "HTTPS"}` and `proto = each.value` gives 0 violations and 0 could-not-evaluate (`inner[x]` passes silently); flipping the outer value to `"HTTP"` flags BOTH inner instances (false violation on `y`). Without an outer `for_each` it resolves correctly, so it only bites nested keyed expansions. Fix direction: resolve the call arguments in a clone of `callerScope` with `each.*` rebound to THIS block's element (or removed when `unkeyed`). Repro: the 4th-round security agent's `fx/stale-each` (scratchpad, may be gone — it is 15 lines to rebuild).
12. **[Medium, pre-existing, false pass] (E2) `literalLinks` is project-wide, not scoped to a module instance or root.** `evaluate.ts` ~237/1100/1125 look up `ctx.literalLinks.get(r.name)`; the comment says "unique per type+module" but the lookup is global. A module `for_each {a=1,b=0}` whose SSE has `count = var.n` and `bucket = "data"`: `m[b]` has no SSE yet passes because `m[a]`'s SSE links by literal; likewise with two roots (prod bucket `data` passes because the dev root has an SSE with `bucket = "data"`). Fix direction: key the index by `moduleInstance(file)` + the literal.
13. (Low, pre-existing) E3: a finding inside a NESTED module gets SARIF `artifactLocation.uri = "modules/outer/main.tf (outer[b]) › modules/inner/main.tf"` (`cleanUri` strips only the final label); the default `terraform {}` finding at project root has `uri ""`. E5: `resources.push(...followed.value.resources)` and the equivalent spreads in `check.ts` throw `RangeError` at ~600k instances (fails closed, breaks the Result contract; 50k is fine).
7. `docs/user/how-to/handle-exceptions.md` documents the directive INSIDE the block body; `scanIgnores` targets the NEXT block-start line after an own-line comment, so the documented form suppresses the FOLLOWING resource and leaves the intended one flagged (reproduced). Own-line ABOVE the block and trailing on the block line both work (the Quick Fix inserts above). Options: (a) fix the docs to say "above the block"; (b) make `scanIgnores` target the enclosing block for an in-block comment (needs brace tracking that survives strings/heredocs). Recommend (a) now, (b) only if users ask.
8. The extension's `physicalFile` (squiggle placement only) label-strip regex (`/\s*\([^)]*\)\s*$/`): a `for_each` key containing `)` is now escaped to `%29` by the engine (injective traces), so the regex is safe again. DONE in step 6: a followed-module directory containing `%` or `›` prints escaped in the trace (`%25`, `%E2%80%BA`); `physicalFile` now decodes the last hop's path (guarded: a result that is absolute or climbs with `..` is shown as printed) — tests in `diagnostics.test.ts`.
9. (pre-existing, from the security gate) `scanIgnores` also treats a `# pluvian:ignore` line INSIDE a heredoc string value as a directive (suppresses the next block). Same fix family as item 7; recommend handling both together if/when `scanIgnores` gets block-aware parsing.
10. (pre-existing, from the third security pass — NOT fixed, not in the plan) module confinement is lexical (`parse.ts` `path.relative(...).startsWith('..')`, no realpath): a symlink `modules/ext -> /outside` is followed and its `.tf` is evaluated; a directory literally named `..foo` is wrongly rejected. Needs `fs.realpath` + a prefix check; low severity (the attacker must already control the repo). Also: a real `for_each` key `""` / `"?"` does not bind `each.*` at RESOURCE level (`normalize.ts` ~2773/2777 decide by key text; it degrades to could-not-evaluate, never a silent pass) — the module level now uses the `unkeyed` flag. Semgrep is not installed locally (the agent refused `--config auto`, which uploads repo metadata); it runs in CI. From the fourth gate pass, also pre-existing and NOT fixed: (P2) `renderTerminal` prints raw `v.resource`, raw root file paths, `module.${label}` for module skips and `reason` — a module label with `\n`/ANSI forges report lines (exit code unaffected); sanitize once in `report.ts`; (P3 — vscode half DONE in step 6, `physicalFile` is now string ops; `report.ts:177` still open) `report.ts:177` and vscode `TRACE_LABEL` used `/\s*\([^)]*\)\s*$/`, quadratic on a long whitespace run inside a non-final hop (23 s at 160k spaces) — replace with a `lastIndexOf` split like `splitHop`; (P4) `findModuleLine` (`parse.ts`) builds `new RegExp('module\\s+"' + label + '"')` — a ~32k-char module label throws "Regular expression too large" out of `check()` (CLI exit 2, fails closed, breaks the Result contract); (P5) roots listed twice / spelled differently (`env`, `./env/`) yield duplicate findings with one scope key, and a root dir literally named `<project>` is treated by SARIF as a project-level finding.

