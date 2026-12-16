/**
 * CI integration templates (#23). Reference YAML for GitHub Actions and GitLab
 * CI, and the scaffold drops a pointer to them on `pluvian init`. The templates
 * run `pluvian check` via npx (no local install needed). pluvian writes the
 * approval signal (`PLUVIAN_REQUIRES_APPROVAL`) itself (src/cli/main.ts): on
 * GitHub Actions it appends it to `$GITHUB_ENV`, and on GitLab the template
 * exposes the `pluvian.env` it writes as a dotenv report.
 */

/**
 * The command every template and hint emits. The major is pinned on purpose
 * (never `@latest`, never unversioned): `pluvian.json` decides the exact version
 * that runs, `@2` only has to name a major that exists on npm — a unit test keeps
 * it equal to this package's own major.
 */
export const CHECK_COMMAND = 'npx @erkos/pluvian@2 check'

/** Where the copy-paste CI setup lives (the npm tarball does not ship `src/`). */
export const CI_DOCS_URL =
  'https://github.com/erkos-hq/pluvian/blob/main/docs/user/tutorial.md#9-wire-it-to-ci'

/** What is in each version (the npm tarball does not ship this file either). */
export const CHANGELOG_URL =
  'https://github.com/erkos-hq/pluvian/blob/main/packages/cli/CHANGELOG.md'

/** The spec of a profile, with the rules of its own. */
export const profileUrl = (profile: string): string =>
  `https://github.com/erkos-hq/pluvian/blob/main/examples/${profile}/.pluvian/spec.ts`

/** GitHub Actions workflow — `.github/workflows/pluvian.yml` */
export const GITHUB_ACTIONS = `# pluvian governance check — runs on every PR / push to main.
# No local install needed: npx pulls the pinned version. pluvian appends the
# approval signal (PLUVIAN_REQUIRES_APPROVAL) to $GITHUB_ENV itself, so later
# steps in the job can gate on it.
# Each action is pinned to a commit SHA with its version in a comment (a tag
# can be moved to other code); Dependabot and Renovate update both.
name: pluvian check

on:
  pull_request:
  push:
    branches: [main]

# A read-only token: the job only checks out code and runs the check. Without
# this block the token gets the repository's default permissions.
permissions:
  contents: read
  # With the SARIF upload below, also:
  # security-events: write # upload to Code Scanning
  # actions: read # codeql-action reads the workflow run (private or internal repositories)

jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false # later steps do not get the token
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version: '26'
      - name: pluvian check
        run: ${CHECK_COMMAND}

      # Optional: surface findings in the GitHub Security tab (Code Scanning)
      # with file:line PR annotations. Emits SARIF 2.1.0 and uploads it.
      # Uncomment the two SARIF grants in \`permissions:\` above as well.
      # - name: pluvian check (sarif for Security tab)
      #   run: ${CHECK_COMMAND} --format sarif > pluvian.sarif
      # - uses: github/codeql-action/upload-sarif@819595899d1cfe1cc8699600736abce75d59edb3 # v4.39.6
      #   if: always()
      #   with:
      #     sarif_file: pluvian.sarif
      #     category: pluvian
`

/** GitLab CI job — paste into `.gitlab-ci.yml` */
export const GITLAB_CI = `# pluvian governance check — runs on every MR / push to the default branch.
# The approval signal (PLUVIAN_REQUIRES_APPROVAL) is exposed via a dotenv
# artifact so a downstream manual-approval job can gate on it.
pluvian:check:
  stage: test
  image: node:26
  script:
    # GitLab uploads the dotenv report even when the job fails: without this,
    # a pluvian.env committed in the merge request would stand in for the one
    # pluvian writes whenever pluvian stops before writing it.
    - rm -f pluvian.env
    - ${CHECK_COMMAND}
  artifacts:
    reports:
      dotenv: pluvian.env
  # Optional SARIF: add \`${CHECK_COMMAND} --format sarif > pluvian.sarif\`
  # to script and list \`pluvian.sarif\` under artifacts.paths for cross-tool
  # security interchange. (GitLab's native security dashboard uses a different
  # JSON shape — use a sarif->gitlab converter for dashboard ingestion.)
  rules:
    - if: $CI_PIPELINE_SOURCE == "merge_request_event"
    - if: $CI_COMMIT_BRANCH == $CI_DEFAULT_BRANCH

# Optional: a manual-approval gate that only runs when pluvian flagged a
# require-approval violation. Uncomment to enable.
# pluvian:approve:
#   stage: deploy
#   needs: [pluvian:check]
#   when: manual
#   rules:
#     - if: $PLUVIAN_REQUIRES_APPROVAL == "true"
#   script:
#     - echo "Manual approval granted for pluvian-flagged changes."
`

/** The scaffold prints this pointer so users know where to find the templates. */
export const CI_TEMPLATE_HINT = `
CI integration (GitHub Actions and GitLab CI) — copy-paste setup:
  ${CI_DOCS_URL}
The check runs via npx (no local install needed); the approval signal
(PLUVIAN_REQUIRES_APPROVAL) is exported for downstream manual-approval gates.
`
