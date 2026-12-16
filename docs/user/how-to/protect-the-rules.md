# Protect the rules

> **Audience:** whoever owns the policy. Which files decide what the check does, and how to have changes to them reviewed.

`check` goes by the files of the branch it runs on, the rules included. So whoever can change the rules can also make the check pass. Let the people who own the policy review each change to these files:

| File                                                                                                  | What a change to it decides                                                                                                                                         |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pluvian.json`                                                                                        | Which version of pluvian runs, which spec it reads, and which Terraform folders it checks                                                                           |
| `.pluvian/`, the whole folder                                                                         | The rules. They are code, and `check` runs it                                                                                                                       |
| Files outside `.pluvian/` that the spec imports                                                       | The same                                                                                                                                                            |
| `.npmrc`, in any folder                                                                               | Where `npx` gets pluvian from                                                                                                                                       |
| `node_modules/`, in any folder                                                                        | Which pluvian runs: `npx` takes one that it finds there. This folder does not belong in the repository, and Git can have files in it although `.gitignore` names it |
| The CI file (`.github/workflows/`, `.gitlab-ci.yml`), and the scripts and files that it uses          | Whether the check runs at all                                                                                                                                       |
| `package.json` and its lock file, if the spec imports an npm package, or the project installs pluvian | Which version of the package runs                                                                                                                                   |

Name the folder `.pluvian/`, and not only the files in it. An owner of `spec.ts` is not asked about a file that somebody adds beside it.

Anyone who changes the Terraform can also write a `# pluvian:ignore` comment. The report lists what each one waived: see [handle exceptions](./handle-exceptions.md).

## With a CODEOWNERS file

If you have a `CODEOWNERS` file already, add the lines to it, and do not make a second one: GitHub and GitLab use only the first one that they find. On GitLab, move it to the top of the repository if it is not there.

**GitHub**, in `.github/CODEOWNERS`:

```
/pluvian.json   @your-org/policy-owners
/.pluvian/      @your-org/policy-owners
.npmrc          @your-org/policy-owners
node_modules/   @your-org/policy-owners
/.github/       @your-org/policy-owners
```

Then turn on two settings for the branch: **Require review from Code Owners**, as GitHub otherwise asks the owners but does not wait for them, and the check as a required status check. The last line covers the workflows and the `CODEOWNERS` file itself.

**GitLab** (Premium or Ultimate), in `CODEOWNERS` at the top of the repository:

```
[Policy]
/pluvian.json    @your-group/policy-owners
/.pluvian/       @your-group/policy-owners
.npmrc           @your-group/policy-owners
node_modules/    @your-group/policy-owners
/.gitlab-ci.yml  @your-group/policy-owners
/CODEOWNERS      @your-group/policy-owners
```

Keep the file at the top, as GitLab looks there first. Then require the approval of code owners on the protected branch, and turn on **Pipelines must succeed**.

If several lines match a file, the last one counts (on GitLab, the last one of each section, such as `[Policy]`). So on GitHub, put these below the more general ones. A path that starts with `/` starts at the top of the repository: for a project in a subfolder, write `/infra/.pluvian/` and `/infra/pluvian.json`.

## Rules in several files

A spec can import its rules from other files:

```ts
import { networkRules } from "./network";
import { storageRules } from "./storage";

export const spec = [...networkRules, ...storageRules];
```

It has to be clear which file an import means. If `network.ts` and `network.js` are both there, `./network` can be either of them, and the one that runs need not be the one that your editor opens. So since 2.6.2 the check stops with exit code 2, before any of the spec runs:

```
✗ could not load spec /path/to/your-project/.pluvian/spec.ts: it is not clear which file an import means.
    "./network" in spec.ts can be network.js or network.ts: delete or rename what is not meant.
```

| What is there                                                    | What to do                                                           |
| ---------------------------------------------------------------- | -------------------------------------------------------------------- |
| A file that you do not know                                      | Find out who added it, and why, before you delete or rename anything |
| A compiled `.js` file beside its `.ts` file                      | Delete it, and compile into another folder                           |
| `network.ts`, and a folder `network/` with an `index.ts`         | Rename one of them                                                   |
| A JSON file, imported as `./approvers`                           | Write `./approvers.json`                                             |
| A folder that is found by the `main` in its `package.json`       | Write the path of the file that `main` names                         |
| A path that is no import, as in `path.join(__dirname, "../app")` | Write it in parts: `path.join(__dirname, "..", "app")`               |
| More than 1,000 relative paths, as in a bundle                   | Import the files that the bundle was made from                       |

`./network.ts`, with its extension, is always clear. TypeScript reports an import like that as an error unless `allowImportingTsExtensions` is on in your `tsconfig.json`; `check` takes it either way.

pluvian looks at each text in quotes that starts with `./` or `../`, also one that is no import. It cannot see a path that the spec puts together when it runs. And it does not look at npm packages, or at names that start with `#`: those are found by the `package.json` and the `node_modules` folder nearest to the file that imports them. So import your own rules by a relative path.

## One `pluvian.json`

It is at the top of the project, or in `.pluvian/`. If both are there, the check stops with exit code 2 since 2.6.2, as only one of them can count. Up to 2.6.1, it is the one at the top. Delete the one that is not meant. In a `pluvian.json` in `.pluvian/`, paths start in that folder.
