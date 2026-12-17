# How to read the output

> **Audience:** CI/platform engineers + security reviewers. Three formats, exit codes, and how to pipe findings into your security dashboard.

## Three output formats

```bash
npx @erkos/pluvian@2 check                      # terminal (default; human-readable)
npx @erkos/pluvian@2 check --format json        # machine-readable JSON
npx @erkos/pluvian@2 check --format sarif       # SARIF 2.1.0 for security dashboards
```

### Terminal (default)

Color when on a TTY (honors `NO_COLOR`), grouped by severity. Under a violation's message, when the check gives them: the specifics (the open port and CIDR, the missing tags, the path to an internet gateway); then the rule's rationale (`↳`):

```
── BLOCKING ──
✗ aws_security_group.web  (terraform/main.tf:2)
    SSH and RDP must not be open to the internet
    port 22 open to 0.0.0.0/0
    ↳ CIS AWS Foundations Benchmark v1.4, control 5.2
── COULD NOT EVALUATE ──
? aws_s3_bucket.data  (terraform/main.tf:10): tags are an unresolved reference (require-org-tags)
    var.common_tags has no value in the project
── NOT GOVERNED (vocabulary gap) ──
• aws_widget.g  (terraform/x.tf:1)

✗ 1 violation(s), 3 passed, 1 could not be evaluated
```

Since 2.8.0, a line below a check that could not be evaluated says which value is missing, if pluvian can tell: [what each of these lines means](./understand-could-not-evaluate.md#how-to-read-a-could-not-evaluate-finding).

Since 2.8.0, a rule can say that a check that could not be evaluated fails the build or asks for approval ([how](./understand-could-not-evaluate.md#make-a-gap-stop-the-check)). These have a section of their own, before the others that could not be evaluated: `COULD NOT EVALUATE, BLOCKING` (✗) and `COULD NOT EVALUATE, APPROVAL REQUIRED` (⏸). The line with the verdict counts them: `2 could not be evaluated (blocking: 1)`.

If an [ignore comment](./handle-exceptions.md) waived a finding, there is a `WAIVED` section too, and the line with the verdict ends with the number: `✓ passed (12 checks), 1 waived` (up to 2.5.9, waived findings were in no report). They change neither the exit code nor the approval signal. A reason of more than 500 characters is cut here; JSON has all of it.

CI runners take some of what a job prints as commands: GitHub Actions `::name::` at the start of a line and `##[name]`, Azure Pipelines `##vso[…]`, TeamCity `##teamcity[…]`. Since 2.6.1, if text from your files has one of these forms, or starts a line with `::` at all, pluvian prints its first character as an escape, as in `\x23#vso[…]`, so that it is no command. In JSON and SARIF it is `\u0023#vso[…]`, and parsing gives the text as it is in your file: a step that prints values from the parsed JSON has to see to that itself. If `pluvian.json` pins an older version, that version prints, by its own rules.

Use it for: local runs, pre-commit, human review.

### JSON

Stable schema (`schemaVersion: 1`) for CI artifacts, custom dashboards, wrapping tools. Top-level fields: `schemaVersion`, `violations`, `passed`, `couldNotEvaluate`, `ungoverned`, `waived`, `requiresApproval`. Each violation carries `ruleId`, `message`, `rationale`, `effect`, `resource`, `file`, `line`, and optional `approvers` and `detail`. Each entry of `couldNotEvaluate` carries `ruleId`, `resource`, `file`, `line`, `reason` and, since 2.8.0, an optional `detail` that says which value is missing. If its rule has `.onCouldNotEvaluate()`, it has an `effect` too (`block` or `require_approval`), and `approvers` if it asks for approval and the rule names them. See `report/report.ts` for the frozen shape.

Each entry of `waived` is the finding with two more fields: `kind` (`violation` or `couldNotEvaluate`), and `waiver`, with the `reason` in the comment and the `ruleId` that it names. Either is left out if the comment does not have it. (The `reason` beside `kind` is another one: why the finding could not be evaluated.)

```json
{
  "kind": "violation",
  "ruleId": "no-public-ssh",
  "message": "SSH must not be open to the internet",
  "effect": "block",
  "resource": "aws_security_group.bastion",
  "file": "terraform/main.tf",
  "line": 2,
  "detail": "port 22 open to 0.0.0.0/0",
  "waiver": { "ruleId": "no-public-ssh", "reason": "bastion host, key-only and logged" }
}
```

Since 2.6.0, control and format characters, such as one that changes the order of the text, are written in JSON and SARIF as an escape such as `\u202e`. Parsing the file gives the same values as before.

Use it for: building a custom dashboard, post-processing in a script, storing as a CI artifact.

### SARIF 2.1.0

The OASIS-standard interchange format for static-analysis findings. pluvian's SARIF passes the official `@microsoft/sarif-multitool validate` clean (verified per release).

- Each `block` violation → `level: "error"`; `warn` / `require_approval` → `"warning"`.
- Each could-not-evaluate + ungoverned entry → `level: "note"` (visible gap, does not gate). One that has an `effect` has the level of that effect, as a violation does. The message of a could-not-evaluate entry ends with the missing value, if it is known which one it is.
- Module-trace annotations and pluvian-specific data (resource, effect, rationale, approvers, moduleTrace) round-trip through `properties`.
- What an ignore comment waived is in `runs[0].properties.waived`, in the form that JSON has, and not in `results`. GitHub code scanning has an alert for each result, and does not list SARIF's `suppressions` among the properties it uses, so by its documentation a waived finding would be an open alert there (not tried with an upload). Do not expect a dashboard to show this list: it is there for the record.
- Project-level findings (e.g. "no Access Analyzer exists") carry no `locations` (SARIF-permitted) — context in the message.

Use it for: GitHub Code Scanning, GitLab security report artifacts, Azure DevOps, VS Code SARIF viewer.

### Read the report in another program

Each format can go through a pipe:

```bash
npx @erkos/pluvian@2 check --format json | jq '.violations | length'
```

Since 2.7.1, the other program gets the whole report, also if it reads slowly. Up to 2.7.0, on macOS and Linux, a report of more than about 64 KB was often cut there. If `pluvian.json` pins an older version, that version prints the report: [raise the version](./raise-the-version.md), or write the report to a file and read the file.

Often, a pipe has the exit code of its last program, so a violation does not fail the job. That is so in a step of GitHub Actions, unless it has `shell: bash`. In bash, run `set -o pipefail` first: then a check that fails makes the pipe fail. GitLab Runner does that by itself if the shell of the job can.

If the other program stops reading early, as `head` does, pluvian still ends with the exit code of the check.

If you start pluvian from a program of your own, read its output while it runs, stdout and stderr both. A pipe holds about 64 KB, and since 2.7.1 pluvian waits until the rest of a larger report fits in too. So a program that first waits for pluvian to end, and reads only then, waits for good if the report is larger.

Since 2.7.1, if pluvian cannot write the whole report, for example because the disk is full, it says so and ends with exit code 2. Up to 2.7.0, it said nothing, and a check without `block` violations ended with 0.

## Exit codes

pluvian's exit code makes the three outcomes distinguishable for CI:

| Exit  | Meaning                                                                                                           |
| ----- | ----------------------------------------------------------------------------------------------------------------- |
| **0** | Ok — nothing that blocks (warnings / could-not-evaluate / require_approval do not fail)                           |
| **1** | Ok run, but one or more `block` violations fired, or a rule with `.onCouldNotEvaluate(Effect.Block)` could not be evaluated — **CI fails** |
| **2** | Operational error (config not found, version mismatch it could not re-run past, spec invalid, no Terraform files in a `terraform` path, parse failure, [a `.terraform` folder that does not fit](#when-the-terraform-folder-stops-the-check), an [approval file](#require_approval--the-manual-gate) or a [report](#read-the-report-in-another-program) that cannot be written) — pluvian could not do its job |

Note: `warn` and `require_approval` do **not** fail the build (exit 0). `require_approval` instead emits a signal for a downstream manual-approval gate (see below).

### When the `.terraform` folder stops the check

```
✗ /path/to/your-project/terraform/.terraform/modules/modules.json: module "network" has the source "./network", but its folder is "old/network" in this list.
    Terraform and OpenTofu go by what is in the .terraform folder. Delete that folder, do not commit it, and run "terraform init" or "tofu init" again. If you use workspaces, select yours again after that.
```

`init` keeps a list of the modules in `.terraform`, and Terraform plans the folder in that list. If it is not the folder that your code names, the code that pluvian checks is not the code that is planned, so the check stops with exit code 2. This can happen when a link to a module leads to another folder than it did when `init` ran.

To fix it, do what the message says:

1. If you use workspaces, look up which one is selected: `terraform workspace show`. That choice is kept in `.terraform` too, and without it you are back in `default`.
2. Delete the `.terraform` folder.
3. Run `terraform init` again, with the options that you gave it before, such as `-backend-config`.
4. Select your workspace again: `terraform workspace select <name>`.

With OpenTofu, the commands are the same with `tofu`. The folder belongs to one machine, so it should not be in Git: add `.terraform/` to your `.gitignore`.

The check also stops if `init` could change or delete your Terraform files through a link in `.terraform`. If one of your files is itself a link into `.terraform`, put the file in the place of the link.

An ignore comment does not help here: there is no finding to waive.

## Severity levels (effects)

Each rule has an **effect** — what happens when it fires:

| Effect             | Terminal marker | CI behavior                                                                            |
| ------------------ | --------------- | -------------------------------------------------------------------------------------- |
| `block`            | ✗ red           | Fails the build (exit 1)                                                               |
| `warn`             | ‼ yellow        | Visible; non-blocking                                                                  |
| `require_approval` | ⏸ yellow        | Non-blocking, but emits `PLUVIAN_REQUIRES_APPROVAL=true` for a downstream approval gate |

## require_approval — the manual gate

When a `require_approval` rule fires, or a rule with `.onCouldNotEvaluate(Effect.RequireApproval)` could not be evaluated, pluvian writes `PLUVIAN_REQUIRES_APPROVAL=true` for CI:

- **GitLab CI** → a `dotenv` artifact (`pluvian.env`) a downstream job gates on.
- **GitHub Actions** → appended to `$GITHUB_ENV`.

In any CI (`CI` or `GITLAB_CI` is set), a check with the terminal or JSON output writes `pluvian.env` in the working directory, or the file that you name in `PLUVIAN_ENV_FILE`. Since 2.6.1, if a link in your repository is in its place, pluvian puts a file there, leaves alone what the link led to, and says so. It follows a link in another place, such as `/dev/stdout`, and a link to a folder in the path that you name: choose a path whose folders a merge request cannot change. If the file cannot be written, the check ends with exit code 2.

pluvian takes these as your repository: all below a folder with a `.git`, below the working directory, and below the project that it checks. If one of these is `/`, only the files directly in `/` count, so that `/dev/stdout` still works in a container that starts there. If your job removes `.git`, run the check from the top folder.

Pair it with a `when: manual` job / an environment-required check so a human signs off before `terraform apply`. See the [tutorial](../tutorial.md#9-wire-it-to-ci) and the CI templates in `packages/cli/src/templates/ci-templates.ts`.

## SARIF → GitHub Security tab

The highest-leverage integration: findings appear inline on PRs with file:line deep-links, in the repo's Security tab, alongside CodeQL/semgrep/gitleaks.

```yaml
# .github/workflows/pluvian.yml
name: pluvian check
on: [pull_request, push]
permissions:
  contents: read # check out the code (the upload needs it too in a private or internal repository)
  security-events: write # upload the SARIF to Code Scanning
  actions: read # codeql-action reads the workflow run (private or internal repositories)
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false # later steps do not get the token
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with: { node-version: "26" }
      - run: npx @erkos/pluvian@2 check --format sarif > pluvian.sarif
      - uses: github/codeql-action/upload-sarif@819595899d1cfe1cc8699600736abce75d59edb3 # v4.39.6
        if: always()
        with:
          sarif_file: pluvian.sarif
          category: pluvian
```

## SARIF → GitLab

GitLab's native security dashboard uses a different JSON shape; SARIF is stored as a job artifact (use a sarif→gitlab converter if you want dashboard ingestion):

```yaml
pluvian:check:
  image: node:26
  script:
    - rm -f pluvian.env # GitLab uploads the report even if the job fails: never a committed copy
    - npx @erkos/pluvian@2 check
    - npx @erkos/pluvian@2 check --format sarif > pluvian.sarif
  artifacts:
    paths: [pluvian.sarif]
    reports:
      dotenv: pluvian.env # the approval signal
```

## See also

- [Understand could-not-evaluate](./understand-could-not-evaluate.md) — what the `?` findings mean.
- [What pluvian does / doesn't](../what-it-does.md) — why could-not-evaluate exists at all.
- CI templates: `packages/cli/src/templates/ci-templates.ts`.
