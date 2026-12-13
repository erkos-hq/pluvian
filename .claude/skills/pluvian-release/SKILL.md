---
name: pluvian-release
description: Use this skill when cutting a new pluvian release, publishing to npm, writing or modifying the release CI pipeline, bumping the engine version, or updating the CHANGELOG. Triggers on requests like "release a new version", "publish to npm", "bump the version", "set up the release pipeline", or edits to the release jobs in .github/workflows/release.yml. (pluvian ships no native binary — the parser is the @cdktf/hcl2json WASM dep — so there is no Go build or macOS signing to do.)
---

# pluvian Release Engineering

Read `/docs/specs/03-distribution-and-cli.md` in full before making any
change here — this skill is a checklist derived from it, not a
replacement for it.

## Pre-release checklist (in order)

Run every step; do not skip. A missed step here surfaces as a failed CI
pipeline on the tag (which blocks the release) or a broken published
package (which blocks consumers).

1. **Does this release change the spec DSL vocabulary or API shape** in
   any way a consumer's `.pluvian/spec.ts` depends on? If yes, this needs a
   CHANGELOG entry under a "Migration" heading even if technically
   backward-compatible, and the version bump should be treated as
   meaningful (not just a patch) regardless of strict semver mechanics
   — consumers need to know whether re-reading their spec is warranted.
2. **Does this release add or change a rule in pluvian's own
   documentation examples?** Verify every example in `/docs/specs/`
   still reflects the current `RuleBuilder` API shape (no `.build()`,
   current enum names) — stale examples in the docs are worse than no
   examples.
3. **Bump the version — four files, in lockstep.** Per the CHANGELOG
   header convention: new spec DSL vocabulary (resource types,
   attributes, conditions, enums, builder modifiers) = a feature bump
   (`X.Y.0`), not a patch, even when backward-compatible. Bug fixes /
   engine internals = patch. The CLI and the extension share one version
   (`packages/vscode/src/version-lockstep.test.ts`), and both lockfiles
   carry it:
   ```bash
   cd packages/cli
   npm version <version> --no-git-tag-version
   cd ../vscode
   npm version <version> --no-git-tag-version
   npm install --package-lock-only --ignore-scripts
   ```
   The last command refreshes the `../cli` entry in the extension's
   lockfile. The diff is both `package.json` files and both lockfiles,
   the same shape as the 2.4.4 release commit (`50f4d1a`).
4. **Add a CHANGELOG entry** under a `## <version>` heading. If the
   CHANGELOG already has a `## <version> (unreleased)` section, rename
   that heading; never add a second one. Cover:
   Added / Changed / Migration notes for spec authors. Be specific about
   which resources/attributes/enums were added and which engine
   behaviors changed (call out any case where a previously
   could-not-evaluate finding now becomes a definite verdict — that
   surfaces new violations on existing configs, which consumers must
   know about).
5. **Update `docs/ROADMAP.md`** — add a `### <area> (<version>) — DONE`
   section (or mark an existing item DONE) for whatever this release
   delivered. The roadmap is the cross-reference between versions and
   capability areas; a release without a roadmap entry is invisible to
   anyone scanning capability coverage.
6. **Run the local gate — from `packages/cli/`, the same directory CI
   runs in:**
   ```bash
   cd packages/cli
   npm run typecheck
   npm run lint
   npm run format:check
   npm test
   npm run test:integration
   npm run coverage
   npm run test:corpus
   npm run check-docs
   rm -rf dist
   npm run build
   npm pack --dry-run --ignore-scripts
   git status --short README.md
   ```
   No trailing `# …` comments in this block on purpose: an interactive
   zsh without `INTERACTIVE_COMMENTS` passes them to `npm run` as
   arguments. What each line is: `tsc --noEmit`; ESLint (0 errors);
   Prettier from `packages/cli`; the unit suite (`vitest run src`); the
   end-to-end fixtures (`vitest run tests`); coverage with its thresholds
   (the release workflow's gate runs it); the corpus tests (CI runs them,
   the release gate does not); rule-catalog and README-stats freshness.
   - **`rm -rf dist` before the build:** `build` is a bare `tsc`, which
     never deletes old output, so a local `dist/` keeps files whose
     sources are gone (e.g. `dist/hcl/imports.js`, `scalar.js`,
     `template.js` and their `.d.ts` in 2.5.0 prep) and `npm pack` would
     list them. The release workflow builds on a fresh checkout, so they
     never ship, but the dry run must show the real payload: `dist/`,
     `bin/pluvian.js`, `package.json`, `README.md`, `LICENSE` (84 files
     at 2.5.0 prep).
   - **`--ignore-scripts` on the pack:** `prepack` copies the root
     `README.md` over the tracked `packages/cli/README.md`, which differs
     from it. Without the flag the dry run rewrites that file: the
     next `check-docs` then fails with "STALE … run `npm run gen-docs`
     and commit the result", which is the wrong fix, and `format:check`
     fails, flagging `README.md`.
     If `git status` shows `packages/cli/README.md` modified anyway,
     `git restore` it; do not regenerate or commit it.

   Then the extension, from `packages/vscode/` (CI's `vscode` job; the
   release workflow packages and smoke-tests it again before publishing):
   ```bash
   cd ../vscode
   npm run typecheck
   npm run lint
   npm run format:check
   npm test
   npm run package
   npm run smoke
   ```
   `npm test` includes the CLI/extension version-lockstep test, which
   no `packages/cli` command runs (CI's `vscode` job does). The
   extension's tests import the engine from `packages/cli/dist`, so they
   come after the CLI build above. `npm run package` overwrites the ignored
   `pluvian-<version>.vsix`. Never publish from a local machine.

   The `format:check` step is the one that bit the v0.2.0 release:
   running `prettier --check` from the repo root (or on a hand-picked
   file list) can report clean while CI — which `cd packages/cli` first
   — finds unformatted files. **Always run it from `packages/cli/`** so
   local and CI see the same relative paths. If it fails, run
   `npm run format` (prettier --write) from that directory, re-stage,
   and re-run the gate. The `check-docs` step (added with the v1.9.23
   user-docs set) fails if a preset changed without regenerating the
   rule catalog — fix with `npm run gen-docs`, stage the result, re-run.
   It is also wired into `.github/workflows/ci.yml` so CI is the
   non-bypassable backstop.
7. **Run the dogfood** (DECISIONS 2026-12-03;
   `packages/cli/dogfood/README.md`), from `packages/cli/`, before
   committing the release prep:
   - **Compare.** `npm run dogfood -- --compare` compares with
     `dogfood/results/baseline.json`, which must come from the engine that
     `HEAD`'s `dogfood/baseline.json` names (its `engine` field). If that
     file is missing, from another engine, or recorded over other pins,
     roots or repositories (exit 2, "the runs checked different inputs" or
     "the runs cover different repositories"), record it with this block,
     then compare again. It builds that engine in a worktree outside the
     repository, which leaves this tree's uncommitted release prep alone,
     and runs it over this tree's `repos.json`, so both runs check the same
     inputs. It exits non-zero if anything fails, and removes the worktree
     either way. The old engine's exit 1 (a repository it could not run)
     still leaves a baseline; the compare then shows that repository as
     `(engine): <error> -> ran`, marked `UNSAFE` when the new run has no
     blocking violation there. That is expected for a repository this
     release adds or re-pins. On any other repository it means the old
     engine no longer runs there (often the environment, such as the Node
     version), so the baseline cannot be trusted for it: find out why
     before going on. Never make the baseline to compare with by running
     `--record` in this tree: that would compare the engine being released
     with itself.
     ```bash
     (
       set -e
       top="$(git rev-parse --show-toplevel)"
       engine="$(git show HEAD:packages/cli/dogfood/baseline.json |
         node -e 'console.log(JSON.parse(require("fs").readFileSync(0, "utf8")).engine)')"
       [[ "$engine" =~ ^[0-9a-f]{7,40}$ ]] || { echo "not a commit: $engine" >&2; exit 1; }
       full="$(git rev-parse --verify --quiet "$engine^{commit}" || true)"
       [[ "$full" == "$engine"* ]] || { echo "unknown or ambiguous: $engine" >&2; exit 1; }
       base="$(mktemp -d)/base"
       git worktree add --detach -- "$base" "$full"
       trap 'git worktree remove --force "$base"' EXIT
       cp "$top/packages/cli/dogfood/repos.json" "$base/packages/cli/dogfood/"
       (cd "$base/packages/cli" && npm ci --ignore-scripts &&
         { npm run dogfood -- --record || [ $? = 1 ]; })
       mkdir -p "$top/packages/cli/dogfood/results"
       cp "$base/packages/cli/dogfood/results/baseline.json" "$top/packages/cli/dogfood/results/"
     )
     ```
   - **Read the exit code.** 2: the run stopped with an error (a failed
     fetch, a bad `repos.json` or `roots` pattern, a spec that does not
     load, runs that cannot be compared); fix it and run again. 1: a
     repository that did not run or no recorded baseline, to fix first,
     or a move the script marks `UNSAFE` (fewer findings at some
     strength, fewer checks run). An `UNSAFE` move is expected when it is
     intended (a false-positive fix, a violation that becomes
     could-not-evaluate, every finding of a rule whose message changed,
     since rules are named by their message), and each needs a reason.
   - **Classify** every violation that appeared or went away: real, on a
     resource the root never creates, debatable, false positive. A
     repository this release adds or re-pins is in both runs (the block
     copies `repos.json`), so the compare does not list its violations:
     classify them from `dogfood/results/latest.json`.
   - **Record** with `npm run dogfood -- --record` before committing the
     release prep, so `HEAD` is still a commit on `main`. Release prep
     does not touch `packages/cli/src`, so that commit is the engine
     being released. The `engine` it stores is what the next release
     checks out, so it must stay on `main`: not `<sha>-dirty` (an
     uncommitted change under `src`), and not a commit that exists only
     on a branch (a squash merge drops it). If the release changes `src`,
     merge that change first and record on `main`; if a `src` change
     lands on `main` before the tag, compare and record again.
   - **Update the numbers** if any finding moved or the totals changed,
     everywhere they appear: both READMEs (the headline line and
     "Credibility"), the ROADMAP status line and, while unpublished, the
     launch posts (`docs/launch/launch-post.md`). Then stage those edits
     and run step 6's gate again (`format:check` and `check-docs` read the READMEs;
     `check-docs` compares them with the index).
   - **Commit** `dogfood/baseline.json` (counts only) with the release
     prep. `dogfood/results/` holds the per-finding detail about other
     people's code and is never committed.
8. **Commit the release prep on a branch and land it as a PR** (version
   bump + CHANGELOG + ROADMAP + dogfood baseline + any formatting fixes),
   only when the user asks. Stage files by name, never `git add -A`.
   Direct pushes to `main` are declined (ruleset `require-ci-on-main`:
   required checks `test`, `audit`, `semgrep`, `gitleaks`, `vscode`;
   linear history), so every release lands as a squash-merged PR (#36,
   #44, #48, #67). The squash commit on `main` is the release commit;
   the branch's own commits never reach `main`.
9. **Tag `v<version>` on the squash commit**, matching both
   `package.json` files exactly, and only after asking the user. The tag
   triggers `release.yml`, which publishes to npm, the VS Code
   Marketplace and Open VSX. Never tag a branch commit, and never publish
   from an untagged or dirty tree. See "Pushing the release" for the
   checks before the push.
10. **Know where the `latest` dist-tag goes.** `release.yml` runs a
    plain `npm publish`, so every tagged release becomes npm's `latest`.
    That is intended for a stable `x.y.z` above every published version.
    A prerelease (`x.y.z-rc.1`) or a backport below the highest published
    version makes npm 11 refuse the publish (it requires `--tag` for
    both), and that refusal comes after the tag is pushed, so the version
    is spent. Add `--tag` to the workflow first, decided with the user
    before tagging. See
    `/docs/specs/03-distribution-and-cli.md` §"Version pinning" for why
    `@latest` resolution is actively dangerous for a governance tool's
    consumers — do not make it easier to depend on accidentally.

## Pushing the release

**A pushed `v*` tag can never be moved or deleted.** The ruleset
`protect-release-tags` blocks update and deletion and has no bypass
actors, so `--force` and delete-and-recreate both fail. From the first
tag after `v2.5.0`, `release.yml`'s `gate` job fails when the tag is not
`v<version>` of both `package.json` files, but only after the tag is
pushed: nothing is published, yet a tag on the wrong commit still spends
the version number. Check everything first:

1. The release PR is squash-merged: `git fetch origin`, then
   `git log -1 --format='%h %s' origin/main` shows its squash commit
   (this format prints no author name or address).
2. Both `package.json` files at that commit say `<version>`:
   `git show origin/main:packages/cli/package.json | grep '"version"'`,
   and the same for `packages/vscode/package.json`.
3. CI is green on that commit:
   `gh run list --branch main --workflow ci --limit 1 --json headSha,conclusion`
   shows its full SHA and `success`.
4. The version is not on npm yet: `npm view @erkos/pluvian@<version> version`
   fails with E404 (exit 1). A printed version means it is already
   published: stop.
5. Both environments exist and are limited. For `npm` and for
   `extension-stores`, run
   `gh api repos/erkos-hq/pluvian/environments/<name>/deployment-branch-policies --jq '.branch_policies[]|"\(.type) \(.name)"'`.
   Each must print `tag v*` and nothing else. A 404 means it is
   missing, and GitHub would create it on the release without any limit: stop.
   Then the user checks the three trusted publishers against the table under
   "Release CI pipeline shape": npm's with `npm trust list @erkos/pluvian`,
   which must show one entry, for `release.yml` with environment `npm`,
   created within 2 days or already published with (it needs their npm login
   and 2FA), the stores' on their pages. An npm entry
   without an environment may publish just as well and leave npm open to the
   store jobs, so nothing else will show it. No dry run checks the sign-in
   itself: the services accept it from `release.yml` only.
6. The user has said to tag.

Then tag that exact commit and push only the tag:

```bash
git tag v<version> <squash-sha>
git push origin v<version>
```

If the workflow's `gate` job fails on the tag, fix nothing by re-tagging:
re-run the failed job (`gh run rerun <run-id> --failed`) when the failure
is transient; otherwise the version number is spent, and the fix ships as
the next patch version. The publish jobs run in parallel after the gate,
so one target can fail while the others publish: a wrong workflow name in the
Marketplace's trusted publisher stops `publish-marketplace` alone. That does
not spend the version: the user fixes the cause (corrects the field on the
store's page, say), then `gh run rerun <run-id> --failed` re-runs only the
failed job and `github-release`, which waits for both stores. The re-run
takes the same VSIX or `dist/` the build job uploaded in the first attempt
(GitHub keeps it 90 days unless the repository sets less; a re-run is
possible for 30), and both store jobs pass `--skip-duplicate`, so a store
that already has the version passes.

A re-run uses the tagged commit's workflow. So this holds from the first
tag after `v2.5.0` that carries the split jobs (DECISIONS 2026-12-10 —
release); on `v2.5.0` or an older tag a re-run fails at the Marketplace
step: stop and ask the user. Never re-tag.

## The version-bump is also a documentation update

Bumping the version in the package is not just a version-string
change. Cross-check:
- The example `pluvian.json` snippets across `/docs/specs/` — do they
  need updating to reflect a new minimum recommended version?
- Any hardcoded version string in this skill file, `CLAUDE.md`, or
  other skills — these should generally reference "the version in
  `pluvian.json`" conceptually rather than a hardcoded number, but if a
  concrete example version appears anywhere, check it isn't now
  misleadingly stale.

## Release CI pipeline shape (GitHub Actions)

pluvian ships **no native binary** — the HCL parser is the pure-JS
`@cdktf/hcl2json` WASM dependency (ADR §2a). A release is therefore just:
build the TypeScript `dist/`, then `npm publish`. **There is no Go build
matrix and no macOS signing/notarization** — earlier drafts had those; they
are obsolete and must not be reintroduced (see ADR §2a before ever adding
a native binary).

The publish workflow uses **Trusted Publishing (OIDC)** for npm and both
stores — no stored token. GitHub signs a statement of which repository,
workflow and environment a job runs in, and the service exchanges it for a
short-lived publish token. **`.github/workflows/release.yml` is the
source of truth; read it, and never "sync" it to an older copy in this
skill** (an earlier copy here said Node 24 and had no extension job). It has
seven jobs, triggered by a `v*` tag; all but `github-release`, which needs no
Node, run Node 26.

**The rule behind the split: code that runs in a job can read that job's
credentials, whatever the order of the steps.** So a job either runs
dependency code or holds one credential, never both. Keep it that way;
`repo-hygiene.test.ts` fails a workflow that does not, and compares the four
publish jobs whole with a reviewed copy (`PUBLISH_JOBS`), so a change to one
is made in both places.

No credential (read-only token):

- **`gate`** (from `packages/cli`): first fails unless the tag is
  `v<version>` of both `package.json` files (the tag still can never move,
  so checklist item 2 comes first); then `npm install`, typecheck, lint,
  `format:check`, unit, integration, `coverage`, `check-docs`. Every publish
  job waits for it. It does not run `test:corpus`, Semgrep, gitleaks or
  `npm audit`: those ran in `ci.yml` on the commit being tagged.
- **`build-cli`**: `npm install`, `npm run build`; uploads `dist/`.
- **`build-extension`**: builds the engine, then packages and smoke-tests the
  VSIX (`packages/vscode/scripts/package.mjs`, `smoke.mjs`); uploads that
  file.

One credential each, and what a build job uploaded, taken by its artifact
ID (a name can be replaced by any job of the run; an ID cannot). Each download
sets `merge-multiple: true`: without it a build job that outputs two IDs could
write outside the download folder, over `package.json` or
`node_modules/.bin/vsce`, through an artifact named `..`:

- **`publish`** (`id-token: write`, environment `npm`): checks out the tag,
  puts `dist/` in place, copies the root README (what `prepack` does) and runs
  `npm publish --ignore-scripts --access public --provenance`. No install. Do
  not change it to publish a tarball from a build job: npm takes
  `publishConfig` (a proxy, a CA) from the package.json inside the tarball
  before it signs in, so a hijacked build dependency could read the sign-in.
- **`publish-marketplace`** and **`publish-open-vsx`** (`id-token: write`,
  environment `extension-stores`): `npm ci --ignore-scripts` in
  `packages/vscode` (vsce and ovsx are exact devDependencies there, with their
  own dependencies locked), then publish the VSIX as it is, with
  `vsce publish --oidc` and `ovsx publish --trusted-publishing --oidcAudience
  https://open-vsx.org`. Keep that last option: without it the store chooses the
  address GitHub signs for, and could ask for a statement the Marketplace takes.
- **`github-release`** (`contents: write`): attaches the same VSIX, after both
  stores (`gh release create --generate-notes` when the release does not
  exist yet).

The Marketplace, Open VSX and the GitHub release get the file the smoke test
ran on, on a re-run too.

**The three registrations.** Each service must trust exactly this. A wrong
value fails the publish; an empty environment may not, and leaves a gap:

| Where | Repository | Workflow | Environment |
|---|---|---|---|
| npmjs.com: package → Settings → Trusted publishing | `erkos-hq` / `pluvian` | `release.yml` | `npm` |
| Marketplace: publisher `erkos` → Trusted Publishing | `erkos-hq` / `pluvian` | `release.yml` | `extension-stores` |
| open-vsx.org: Settings → Trusted Publishers | `erkos-hq` / `pluvian` | `release.yml` | `extension-stores` |

**Never leave the environment empty at a service, or let another job use
`npm`.** A job with `id-token: write` can ask GitHub for a statement addressed
to any service. The repository and workflow are the same for every job here, so
the environment is all that stops the code in a store job (vsce, ovsx and their
dependencies) from publishing to npm. The two stores share one, so a store job
could publish to the other store.

**npm's entry cannot be edited, and a new one expires if it has not published
within 2 days** ([npm's docs](https://docs.npmjs.com/trusted-publishers)). So
when it has to change, the user does it on the day of the release, after the
release PR is merged and before the tag:

```bash
npm trust list @erkos/pluvian                 # shows the old entry's id
npm trust revoke @erkos/pluvian --id=<id>
npm trust github @erkos/pluvian --repo erkos-hq/pluvian --file release.yml --env npm --allow-publish
```

`--allow-publish` is needed; on npmjs.com, tick `npm publish` (a new entry there
allows only `npm stage publish` by default).

Both environments (Settings → Environments) are limited to the tag pattern
`v*` and nothing else. No publish token is stored. The two store tokens that
were, `VSCE_PAT` and `OVSX_PAT`, were revoked at the stores and deleted after
2.5.1, the first release that published to both stores by OIDC, together with
the `main` entry of `extension-stores` and the two workflows that used them
(`publisher-verify.yml`, `ovsx-publish-existing.yml`). Do not store one again:
a repository secret can be read by a workflow on any branch.

Notes (each is a real failure mode — do not relearn):
- **Trusted Publisher must be configured on npmjs.com** (Package → Settings →
  Trusted publishing): repository owner=`erkos-hq`, name=`pluvian`,
  workflow filename=`release.yml`, environment=`npm`, allowed
  action=`npm publish`. npm does
  **not** validate these fields when you save them — a mismatch only
  surfaces at publish time as `ENEEDAUTH`. Re-verify before each release
  (checklist item 5).
- **`permissions: id-token: write` is mandatory.** Without it the OIDC token
  isn't issued and `npm publish` fails auth. The `contents: read` is for
  checkout. Do not broaden to `write-all`.
- **Node 24 or later (npm 11.x), NOT Node 20; the workflow uses Node 26.**
  Trusted publishing — the OIDC →
  publish-token exchange — requires npm CLI ≥ 11.5.1. Node 20 ships npm 10.x,
  which is too old: the exchange silently fails, the publish PUT goes
  anonymous, and npm returns **404 "not in this registry"** (the exact symptom
  that bit the v1.9.24 first-GitHub-publish). Provenance *signing* still
  succeeds on Node 20 (sigstore uses the GitHub OIDC token directly, not the
  npm publish token), which masks the failure — don't be fooled by a signed
  provenance statement followed by a 404. Every `setup-node` step in `release.yml` uses
  `node-version: '26'` (v2.4.4 published with Node 26.13.1 and npm 11.20.0).
- **No `NPM_TOKEN` / `.npmrc` write.** The old stored-token path wrote
  `//registry.npmjs.org/:_authToken=${NPM_TOKEN}` to `~/.npmrc`. With
  trusted publishing there is no token variable — that line writes a blank
  `_authToken`, which npm rejects with `ENEEDAUTH`. Do not reintroduce it.
- **Provenance now works (public repo).** The repo moved from a private
  GitLab repo (provenance E422-blocked) to a **public** GitHub repo, so
  `--provenance` is on and the npm page gets the sigstore attestation from
  `v1.9.24` onward. Past releases (v1.9.1–v1.9.23) keep their pre-provenance
  state on npm — attestation is not retroactive.
- **`v*` tag triggers it.** Pushing a `vX.Y.Z` tag fires `release.yml`. The
  publish jobs must stay on GitHub-hosted runners (`ubuntu-latest`): npm's
  trusted publishing does not support self-hosted ones (its docs, 2026-12).
- **Tag = version.** The `v*` tag must match `package.json`. Never publish
  from an untagged or dirty tree.


## No binary to build (was: cross-compilation note)

There is no Go binary or per-OS artifact to cross-compile — the package is
pure JS plus the `@cdktf/hcl2json` WASM dependency, shipped as one
cross-platform tarball. That is the whole point of the WASM parser choice
(ADR §2a): no build matrix, no signing, no Gatekeeper. If a native parser
is ever reintroduced (the ADR says don't), revisit
signing/notarization then.

## Post-release verification

**First, wait until npm and both stores serve the new version.** A
publish job that passed has uploaded it: its publish step ends with
`+ @erkos/pluvian@<new-version>` (npm) or
`Published erkos.pluvian-vscode v<new-version>` (each store). Each
service then processes the upload before serving it (npm's log says
the package "may take a few minutes to become available"); for 2.5.2
all four answers below changed within about 7 minutes of the publish
jobs. Until then the first command gives E404, the others show the
previous version, and `npx` cannot install the new one: that is the
wait, not a failed publish. The step is done when all four print
`<new-version>`:

```bash
npm view @erkos/pluvian@<new-version> version --prefer-online
npm view @erkos/pluvian dist-tags.latest --prefer-online
curl -fsS https://open-vsx.org/api/erkos/pluvian-vscode | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).version'
(cd packages/vscode && node_modules/.bin/vsce show erkos.pluvian-vscode | awk '/Version:/{print $2; exit}')
```

`--prefer-online` makes npm ask the registry: without it npm may answer
from the package's metadata in its local cache, fetched before the
publish (item 4 of "Pushing the release" reads it minutes earlier). The
Marketplace line runs the vsce the extension's lockfile pins, as
`release.yml` does: run `npm ci --ignore-scripts` in `packages/vscode`
first if its `node_modules` is missing. A version still missing 20
minutes after its publish job finished: read that job's log first.

Then verify the zero-install promise still holds before considering
the release complete — run the **published** package (via `npx`, not
the local build) against repo fixtures:

```bash
# A violating fixture — expect the documented violation count.
npx @erkos/pluvian@<new-version> check ./packages/cli/tests/integration/fixtures/violating-project/
# A clean fixture (use the fixture root, NOT the terraform/ subdir —
# pluvian needs the pluvian.json at the fixture root to locate spec + tf).
npx @erkos/pluvian@<new-version> check ./packages/cli/tests/integration/fixtures/clean-project/
```

This should complete without any manual install step, any Gatekeeper
dialog on macOS, and any Windows SmartScreen block. If any of these
occur, the release is not actually zero-friction and should be treated
as a release-blocking regression, not a follow-up item — the entire
product thesis (see `/docs/specs/01-product-overview.md`) depends on
this working.

If the release added new resource coverage, also run the matching
fixture (e.g. `serverless-functions/` for v0.2.0) and confirm the
violation/passed counts match the integration test's expectations —
this proves the published package and the local build produce the same
verdicts.

**The extension** (its ID is `erkos.pluvian-vscode`). Install the
version the first step found on the Marketplace
(`code --install-extension erkos.pluvian-vscode@<new-version> --force`),
open `demo/`, and confirm the diagnostics appear. The VSIX smoke test in
the workflow runs the bundled engine, not the installed extension.

**The pin re-exec (2.5.0 onward).** It can only be exercised once the new
version is on npm. In a new temporary directory, copy `demo/` and:
1. Add `"version": "<previous-version>"` to its `pluvian.json`, run
   `npx @erkos/pluvian@<new-version> check`, and expect a line starting
   `pluvian <new-version>: pluvian.json pins <previous-version> — re-running with
   @erkos/pluvian@<previous-version>`, then the previous version's verdicts.
2. Set the pin to `<new-version>` and run
   `npx @erkos/pluvian@<previous-version> check`. A version before 2.5.0
   refuses and prints the exact `npx` command; run that command and
   expect a normal check.
3. With `PLUVIAN_NO_REEXEC=1` and a mismatched pin, expect the refusal
   (exit 2) and no install.
