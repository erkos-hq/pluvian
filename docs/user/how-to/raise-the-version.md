# Raise the version

> **Audience:** whoever looks after pluvian in a project. How to move `pluvian.json` to a newer version, and what to look at when you do.

The `"version"` in `pluvian.json` decides which pluvian checks your project. Until you raise it, you do not get what a new release fixes, not even its security fixes. The command for it is there since 2.7.0. (The VS Code extension does not use this version: it checks with an engine of its own.)

## Steps

1. Pick the version in the [changelog](https://github.com/erkos-hq/pluvian/blob/main/packages/cli/CHANGELOG.md). Read the notes of each version after yours, up to that one. "Before you upgrade" lists what can stop a build that passes now.

2. In the project's folder, run `update` of the version that you picked:

   ```bash
   npx @erkos/pluvian@2.10.0 update
   ```

   ```
     updated  "pluvian.json": 2.5.8 → 2.10.0
   ```

   Write the whole version, and not `@2`: npm can start an older 2.x that is in its cache or installed in your project.

3. Run the check, and look at what is new in the report:

   ```bash
   npx @erkos/pluvian@2 check
   ```

   If the new version has more or fewer rules in a pack that you use, the rules after that pack have new numbers. Do your ignore comments name rules by a number, such as `rule-60`? Then check that each is still for the rule that you meant ([why](./use-the-cis-presets.md#add-a-pack-later)).

4. Is pluvian in your `package.json` too? If it names an older version, such as `2.5.8` or `^2.5.8`, `update` prints the `npm i -D` command that raises it. A range such as `2.x` is for you to check. Also update the [VS Code extension](./use-the-extension.md#editor-and-ci-use-the-same-engine).

5. Commit `pluvian.json`, and have the change reviewed like one to your rules.

## What `update` does

| In `pluvian.json`            | What `update` does                                         |
| ---------------------------- | ---------------------------------------------------------- |
| An older version             | Writes the version that you named in the command           |
| The same version             | Nothing, and says so                                       |
| A newer version              | Nothing: it stops with exit code 2, and never lowers a pin |
| No version                   | Adds it                                                    |
| Other text, such as `^2.5.0` | Replaces it, as `check` takes only an exact version        |

Only the version changes; the rest of the file stays as you wrote it. `update` looks for no newer version, runs no check and commits nothing. If `pluvian.json` is a link to another file, it stops and names that file. To go back to an older version, edit `"version"` yourself.

It adds no presets. For those, see [add a pack later](./use-the-cis-presets.md#add-a-pack-later).

## In CI

A bot can run `update` and open a pull request with the change. Do not run it before `check` in the same job: the check would then use the version that the job wrote, and not the one that was reviewed.
