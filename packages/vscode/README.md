# pluvian for VS Code

Checks your Terraform against your organization's own rules each time you save,
and marks what breaks them right in the editor. It helps most when an AI
assistant writes the Terraform: you see the problem before the pull request, not
after CI fails.

The rules live in your repository, in `.pluvian/spec.ts`, and read like a policy:

```ts
rule()
  .resource(AwsResource.SecurityGroup)
  .denyIngress(Port.SSH, Port.RDP)
  .message('SSH and RDP must not be open to the internet')
```

pluvian covers AWS, Azure and Google Cloud, and comes with ready-made rule sets,
CIS benchmarks included. The extension runs the same engine as the
[pluvian CLI](https://www.npmjs.com/package/@erkos/pluvian), so your editor and
your CI apply the same rules.

## Get started

1. In your Terraform project, run this once. It needs Node.js 18 or later. Skip
   it if the project already has a `pluvian.json`.

   ```bash
   npx @erkos/pluvian@2 init
   ```

   It finds your Terraform and writes `pluvian.json` and `.pluvian/spec.ts`, with
   a starter set of security rules.

2. Open the project folder in VS Code, or reload the window if it is already
   open. A folder with several projects inside it works too.

The check runs when the folder opens and each time you save. The engine is part
of the extension, so there is nothing else to install.

## What you see

| In the editor | Meaning                                                                                                                        |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Error         | A rule that blocks the change is broken, or it could not be checked and says that this blocks too. The same check fails in CI. |
| Warning       | A rule that only warns is broken.                                                                                              |
| Information   | The change needs approval. Hover to see whose, if the rule names them.                                                         |
| Hint          | pluvian could not work out a value or read a module, so it says so instead of guessing.                                        |

- **Status bar:** `pluvian ✓ 12 · ✗ 1 · ? 3` counts what passed, what broke a
  rule and what could not be evaluated. Click it to check again, or run
  **pluvian: Check Project** from the Command Palette.
- **Findings without a line:** some rules are about the whole project, such as a
  resource that must exist somewhere. The status bar counts them, and the
  `pluvian` output channel lists them.
- **Accepting a finding:** put the cursor on it and press `Ctrl+.` (`Cmd+.` on
  macOS). This adds a `# pluvian:ignore` comment for that rule above the
  resource. Fill in the reason: it stays in the code for reviewers. (Not in a
  `.tf.json` file, as JSON has no comments. There, write
  `"//": "pluvian:ignore <rule>: <reason>"` in the resource yourself.)
- **Half-typed files:** while a file does not parse, the last findings stay and
  the error is marked where it is.

## Settings

| Setting                        | Default | What it does                                                                                                         |
| ------------------------------ | ------- | -------------------------------------------------------------------------------------------------------------------- |
| `pluvian.showCouldNotEvaluate` | `true`  | Shows a hint where pluvian could not work out a value. If a rule says that this stops the check, it is always shown. |
| `pluvian.showUngoverned`       | `false` | Shows a hint on resource types pluvian does not know, which no rule can check.                                       |

## Good to know

- **Same version as CI:** `pluvian.json` names the engine version CI uses. If the
  extension has another one, it still checks, and says so for as long as they
  differ: point at pluvian in the status bar, or at a finding. Use the same
  version in both to get the same results.
- **Your rules are code:** `.pluvian/spec.ts` is TypeScript that runs with every
  check, so open only projects you trust. In VS Code's Restricted Mode the
  extension is off.
- **Your Terraform stays on your machine:** the check runs locally, and the
  extension has no telemetry.

## Learn more

- [Using the extension](https://github.com/erkos-hq/pluvian/blob/main/docs/user/how-to/use-the-extension.md), with troubleshooting
- [Tutorial](https://github.com/erkos-hq/pluvian/blob/main/docs/user/tutorial.md): from nothing to a check in CI
- [Rule sets and rules](https://github.com/erkos-hq/pluvian/tree/main/docs/user/reference/rules)
- [Report a problem](https://github.com/erkos-hq/pluvian/issues)

pluvian is open source (MIT), and an [erkos](https://erkos.dev) tool.
