# The corpus oracle

`npm run corpus:label` asks OpenTofu what each corpus case does, and writes
the answer per rule to `tests/corpus/fixtures/labels.json`. The design and
why are in `docs/DECISIONS.md` ("how OpenTofu labels the corpus").

It runs by hand, when cases are added, on macOS or Linux (there is no
Windows pin). It is not part of CI or the package.

```
npm run corpus:label                    # every case, at most 8 jobs
npm run corpus:label -- --only gate22/  # cases whose id starts with gate22/
npm run corpus:label -- --jobs 4        # 1 to 32
```

With `--only`, the labels and notes of the other cases are kept. Why a rule
has no label is in `tests/corpus/oracle-out/notes.json`, which is not
committed, with the worlds OpenTofu refused. Ctrl-C, `SIGTERM` or
`SIGHUP` stops the OpenTofu processes and removes the work folder, and a
download under way. A full run took about 450 s. Run one at a time: two runs
that download the tools at once can each replace what the other unpacked.

## The tools

`tools.ts` downloads OpenTofu 1.13.11 and HashiCorp's `tfcoremock` 0.6.0
from their releases, checks each against the SHA-256 in `PINS` before it
writes it to disk, and keeps them in `~/.cache/pluvian-oracle` (or
`$PLUVIAN_ORACLE_CACHE`). The install is made whole in a private folder and
moved into place in one rename, its CLI configuration last. The programs
unpacked there are not checked again, so the oracle refuses a cache folder
that others can write to.

To move to another version:

1. change `TOFU` or `TFCOREMOCK` in `tools.ts`, the four sums together from
   the release's own checksum file, and the date above them;
2. change the URLs in `tests/oracle/tools.test.ts` and the versions in this
   file;
3. run `npm run corpus:label` and compare `labels.json` with the committed
   one: the pull request says which labels moved, and why.

`tfcoremock` stands in for `aws`, `random`, `google` and `azurerm`
(`dev_overrides`). It plans any schema offline: `schema.ts` writes one per
case from its files, with the real types of the attributes the rules read in
`HINTS`. Its computed attributes are unknown until apply, and it gives every
resource an `id` itself.

OpenTofu runs with `get`, never `init` (init wants a source for the
providers `dev_overrides` replaces), with `PATH=/usr/bin:/bin` and the
workspace as `HOME`, so nothing from your shell reaches it. It runs offline,
and reads only the case's own files (`unsupported` in `run.ts`):

- a module source must be a plain local path, `./` or `../` with letters,
  digits, `_`, `.`, `/` and `-`, that stays inside the case. OpenTofu
  evaluates a source built from a local or a variable (`"./${local.p}"`),
  which hcl2json leaves as written, so the oracle cannot tell where it leads;
- after each `tofu get`, every module OpenTofu installed must be in the
  case's folder, by the list it writes (`moduleOutside`): this checks what
  OpenTofu did, not how the sources are written;
- a case that names a function that reads a file (`file`, `templatefile`,
  `abspath` and the like) anywhere, even in a comment, is not labelled,
  whatever path it is given: OpenTofu skips a comment before the `(`.

Each `tofu` runs in a process group of its own, killed with it, so no
provider outlives it (`proc.ts`).

## How a case is labelled

The case's root is called as a module, once per **world**: a world gives
each root variable that has no default a value (`world.ts`). A variable has
the default an override file (`override.tf`, `*_override.tf`) gives it, as
in Terraform. Every other variable keeps its default: the engine judges the
value a plain `terraform plan` takes.

- **Value rules** (`denyIngress`, `mustBeTrue`, `denyWhenTrue`,
  `mustBeAtLeast`) read the plan in which text and numbers from outside are
  unknown. A bool gets `true` and `false`; an untyped variable an unknown
  text, an unknown number, `true` and `false`. `verdicts.ts` reads the
  planned value as the engine's rule would.
- **`denyLiteral`** reads two plans. In each, a variable given as text, and
  every computed attribute another block reads (by an override file), holds
  a sentinel: `⟦1nnnnnn⟧` in the first, `⟦2nnnnnn⟧` in the second. A value
  that is the same in both and holds no sentinel is written in the files
  (`classify.ts`, `provenance`). An untyped variable is a bool where the case
  uses it as a condition, text elsewhere. If OpenTofu refuses every world,
  each untyped variable is given another kind in turn, then all are left
  unknown (`kindAttempts`).

The worlds are first planned together. If OpenTofu refuses, each is planned
alone, and a world it refuses is left out. Only a plan that ends with an
error from OpenTofu is a refused world. A timeout, a failed `tofu get`, a
crash or any other failure stops the case instead: it says nothing about the
configuration.

Per world, an instance fails (`V`), passes (`P`), cannot be judged from the
files (`C`: a value unknown until apply, or text partly written and partly
given), or cannot be read by the oracle (`?`). Across worlds and instances:

| Label  | Meaning                                              |
| ------ | ---------------------------------------------------- |
| `V`    | fails in every world                                 |
| `P`    | passes in every world                                |
| `C`    | never fails, and is not known in some world          |
| `V\|C` | fails in some worlds only: the engine may say either |

One instance the oracle cannot read leaves the rule without a label: no
label is better than a wrong one. Nor does a rule still unlabelled when its
case reaches 100 plans (`PLAN_BUDGET`) or 60 s (`CASE_MS`), or when a plan
writes more than 256 MB (a case with thousands of instances). With the worlds
planned one by one for each kind tried, a case with many untyped variables
could take thousands of plans, and one plan of a case with thousands of
instances took up to 40 s here. The budget is a count, the time limit
depends on the machine: a rule left without a label is compared with the
baseline, so a slower machine only makes the gate stricter.

### When a P is given

A world not tried could add a V or a C. A V, C or V|C already allows for
that or is stricter than it, but a wrong P would let the gate accept a
violation becoming a pass. So a rule gets P only when its runs stand for
every input (`withholdPass`):

- no world was refused for a reason a user could avoid. Only a missing
  argument, an undeclared reference and `each.value` out of place count as
  holding whatever is given (`holdsForAnyValue`). An invalid index, a
  function error, unknown `for_each` keys or a validation rule come from the
  value tried; `Unsupported attribute` or inconsistent conditional types may
  come from the kind the oracle gave an untyped variable; and
  `Unsupported argument` from its own schema.
- for `denyLiteral`, the first kind tried planned: a kind given up on left
  inputs untried.
- for `denyLiteral`, the case does not look at a value it is given:
  `coalesce(var.pw, "S3cret")` gives the sentinel, but `""` gives the
  literal. A comparison, or a function such as `coalesce`, `try`, `lookup`,
  `length` or `replace`, anywhere in the case means no P (`branchesOnValue`).

Otherwise the rule has no label, and the note says which.

## What it does not label

It reads five kinds of condition: `denyLiteral`, `denyIngress`,
`mustBeTrue`, `denyWhenTrue` and `mustBeAtLeast`, on a rule with one
condition, on resource types, not scoped to an environment, a provider or a
region. Every other rule has no label: associations,
`denyPlaintextEnvSecrets`, graph reachability, `denyValue`, `mustBeSet`,
`mustHaveTags` and the rest. Nor has any rule of a case with a data source,
an ephemeral resource, a `check` block (it may hold a data source), a
`.tofu` file, a `.tfvars` file in the root, a file that does not parse
(hcl2json reads a `.tf.json` file as native syntax, so the corpus's three
are not labelled), or one that would reach outside it. Those need hand
labels with a reason.
