# Dogfood

The shipped presets run on real public Terraform: 26 module repositories and
reference configurations across AWS, Azure and GCP, each pinned to a commit
(`repos.json`). Run by hand before a release, not in CI
(`docs/DECISIONS.md`, 2026-12-03).

```sh
npm run dogfood               # check every repo, print the summary
npm run dogfood -- --record   # also save it as the baseline
npm run dogfood -- --compare  # list every finding that changed since the baseline
```

It exits 1 on a move toward unsafe, a repository that did not run, or (with
`--compare`) no recorded baseline, and 2 when the run stops with an error. One
flag at a time: recording first would leave nothing to compare with.

Each repository is checked with `coreSecurity` plus the CIS pack of its cloud,
over the roots listed for it (`examples/*` are real module calls;
`terraform-example-foundation` adds multi-file root configurations).

## Safety

A cloned repository is untrusted. The fetch is HTTPS only, with hooks and
symlinks off, an empty home folder and none of your git settings, so no
credential helper, `.netrc` or URL rewrite of yours applies (proxy variables
are kept). Only the `.tf` and `.tf.json` files are copied into the checked project: a
repository's `.pluvian/`, `pluvian.json` and scripts are never read. Clones
are cached in `~/.cache/pluvian-dogfood` (`PLUVIAN_DOGFOOD_CACHE` overrides).

## Output

- `baseline.json` (committed) — counts per repository and rule, timings, and
  `secretAttributes`, the number of values the `denyLiteral` rules check. That
  is the denominator of the could-not-evaluate bar.
- `results/` (ignored by Git) — every finding, for classifying changes. The
  per-finding detail about other people's code stays local; re-run to get it.

A comparison needs `results/baseline.json`: run `--record` on the base commit
first. It warns if that file and the committed `baseline.json` come from
different engines, and refuses to compare runs of different commits or roots.
Rules are named by their message, so reordering a preset changes nothing.

## Adding or moving a repository

Pin a full commit SHA and name the tag it came from. A `roots` pattern that
matches no Terraform fails the run, so a stale entry is not silent.
