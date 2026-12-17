# How to use the VS Code extension

> **Audience:** anyone who wants findings in the editor while the Terraform
> is being written — by a human or an AI agent — instead of one CI job
> later. Same engine, same spec, same verdicts as the CLI.

## Install

Search **"pluvian"** in the VS Code Extensions panel, or install
[`erkos.pluvian-vscode`](https://marketplace.visualstudio.com/items?itemName=erkos.pluvian-vscode)
from the Marketplace. Nothing else: the engine ships inside the extension
(no local Node/npm, no `pluvian` CLI install).

## Open the right folder

The extension wakes up when the workspace contains a `pluvian.json` — two
layouts work:

- **Project folder directly**: `File → Open Folder` on the directory that
  contains `pluvian.json` + `.pluvian/spec.ts` (the same directory you'd
  run `npx @erkos/pluvian@2 check` from).
- **Parent folder / multi-root**: open a folder that *contains* pluvian
  projects in subdirectories, or add several project folders to one
  workspace (`File → Add Folder to Workspace…`). Each discovered project
  is checked independently (isolated `var`/`local` scope, like the CLI's
  multiple roots) and findings are aggregated in one Problems panel.

No `pluvian.json` anywhere? The extension stays dormant — the command
palette entry explains how to scaffold one instead of erroring.

## What you see

- **Squiggles on `.tf` and `.tf.json` files**, updated on save (~0.5s debounce),
  also when you save a `.tfvars` file:
  red for `block` violations, yellow for `warn`, blue for
  `require_approval` (hover shows the named approvers), faded hints for
  could-not-evaluate gaps. If a rule says that a gap
  [stops the check](./understand-could-not-evaluate.md#make-a-gap-stop-the-check),
  it is red or blue, like a violation. Ungoverned resource types appear as hints only
  with the `pluvian.showUngoverned` setting on (off by default).
- **Status bar** `pluvian ✓ n · ✗ n · ? n` (passed · violations ·
  could-not-evaluate; `⚠ n` on a warning background if any project failed
  to run — hover for which and why). Click to re-check everything. If ignore
  comments waived findings, the tooltip has their number.
- **A file that doesn't parse** (a half-typed line, a broken `pluvian.json`
  or spec) doesn't wipe the screen: the last good findings stay, the file to
  fix gets an **Error** (`pluvian (check failed)`) at the position the parser
  reports, and the status bar shows `⚠`. No popup while you type — only when
  you run **pluvian: Check Project** yourself (that popup never quotes your
  files — press *Show output* for the details). Fix the file and save: the next
  check replaces the old findings and clears the error. If the parser found
  several broken files, you see the first one; the next appears once it's fixed.
  While a project's check is failing, the ignore Quick Fix is held back: its
  findings are from before your edit, so their lines may have moved.
- **Problems panel** groups findings per file and severity; the full
  per-project report goes to the **pluvian output channel**. Only there can you
  see what an ignore comment waived, where and why: it gets no squiggle.
- **Ignore directive**: `# pluvian:ignore: <reason>` on the line above a
  block (or trailing it) suppresses that block's findings — the editor
  view updates on the next save, same as CI. Faster: put the cursor on a
  finding and hit `Cmd+.` (💡) — the Quick Fix inserts a **rule-scoped**
  directive (`# pluvian:ignore <ruleId>: <reason>`) above the block; fill
  the `<reason>` placeholder and save. Several findings on one block take one
  comment each. Ungoverned hints get no Quick Fix: no rule is behind them.
  Nor do findings in a `.tf.json` file, as JSON has no comments: write the
  directive in the block's `"//"` yourself
  ([how](./handle-exceptions.md#syntax)).

## Editor and CI use the same engine

The extension bundles the same engine version as its own package version
(lockstep). If `pluvian.json` pins another version, the editor still checks,
with its own engine, and says so:

- in the tooltip of the status bar, and when you point at a finding, for as long
  as the two differ (since 2.7.0);
- in a notification, once for each project and pair of versions.

If the pin is older, or no exact version, the text has the command that
[raises it](./raise-the-version.md). If it is newer, update the extension.

The CLI/CI behave differently, on purpose: on a mismatch the CLI installs the
pinned version and re-runs the check with it (refusing only when it cannot), so
CI verdicts always come from the version `pluvian.json` names.

Both read the files they find. A `terraform.tfvars` on your machine that is not
committed is missing in CI, and then the two can differ
([more](./understand-could-not-evaluate.md#where-the-value-of-a-variable-comes-from)).

## Troubleshooting

- **"command 'pluvian.checkProject' not found"** — the workspace has no
  `pluvian.json` (root or subfolders); the friendly message says the same
  after a reload. Open a project folder or scaffold one with
  `npx @erkos/pluvian@2 init`.
- **"no Terraform files in …" on `pluvian.json`** — a `"terraform"` path
  there has no `.tf` or `.tf.json` file directly in it. Files in its
  subfolders are not read: replace the path with the subfolders you want
  checked, as in `"terraform": ["./terraform/dev", "./terraform/prod"]`. In a
  new project the error goes away with the first `.tf` file.
- **An error on `.terraform` or a file in it** — what `terraform init` left
  there does not fit your code. Delete the `.terraform` folder and run `init`
  again ([how, and what to note first](./read-the-output.md#when-the-terraform-folder-stops-the-check)).
- **Import squiggle in `spec.ts`** (`TS2307: Cannot find module
  '@erkos/pluvian'`) — that's the TypeScript language server, not pluvian;
  the check runs regardless. For autocomplete on the DSL, install the
  types locally in your project: `npm i -D @erkos/pluvian`.
