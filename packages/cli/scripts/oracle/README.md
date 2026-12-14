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
download under way. A full run took 310 to 450 s here. Run one at a time:
two runs that download the tools at once can each replace what the other
unpacked.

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
  whatever path it is given: OpenTofu skips a comment before the `(`;
- a case with `⟦`, `⟧`, `⟪` or `⟫` anywhere is not labelled: a sentinel's
  brackets (below);
- a case with two files, or two folders, whose names differ only in case or
  Unicode form (`b.tf` and `B.tf`, a composed and a decomposed `é`) is not
  labelled: macOS's disk keeps one of them, where the gate's Linux reads both.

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
  a sentinel: random digits made for each labelling run, 15 between `⟦` and
  `⟧` in the first plan and 16 between `⟪` and `⟫` in the second, with no
  digit in the place it has in the first. A value that is the same in both
  and holds no sentinel is written in the files (`classify.ts`,
  `provenance`); one that holds nothing but sentinels the oracle gave is a
  reference. A case cannot write a sentinel it was not given, and written
  text that puts a piece of one back (a bracket, a digit, a cut of a fixed
  length) cannot fit both plans, so it reads as mixed. An untyped variable is a bool where the case
  uses it as a condition, text elsewhere. If OpenTofu refuses every world,
  each untyped variable is given another kind in turn, then all are left
  unknown (`kindAttempts`).
- **Associations** (`denyIfAssociated`, `mustHaveAssociated`) read one more
  plan, with the first sentinels only, in which each instance of a repeated
  resource gets a computed text of its own (the sentinel, then
  `/${count.index}` or `/${each.key}`). A child names a parent when the attribute it links by
  holds what AWS reads there on the parent's type (its name, ARN or ID: a
  load balancer's ID is its ARN), and no other parent's (`IDENTIFIES` and
  `associationLinks` in `verdicts.ts`). One child that names a parent
  decides it; otherwise, in this order:

  | Link                                                    | `denyIfAssociated` | `mustHaveAssociated` |
  | ------------------------------------------------------- | ------------------ | -------------------- |
  | a child names it                                        | `V`                | `P`, not given       |
  | `?`: the oracle cannot tell (below)                     | none               | none                 |
  | a child's text, or the parent's name, comes from a user | `C`                | `C`                  |
  | no child names it                                       | `P`, not given     | `V`                  |

  A rule whose parents all pass has no label (`withholdPass`): the plan
  shows a link where a child's text equals a parent's, and a function can
  make a text that names a parent in AWS look like another one in the plan
  (`lower`, `trimprefix`, `urlencode` of an ID the provider makes), in a
  list no one can close. A wrong `V` or `C` only makes the gate stricter.

  It cannot tell for a name two parents share (two module instances that
  make users of the same name), a name that differs from a parent's only in
  case (some AWS names, IAM's, are one name whatever their case), a name the block sets
  that OpenTofu does not know, or a child's text the provider makes that
  names no parent: a login profile's ID is its user's name. A name the
  provider makes for a parent (a bucket given no name) is never written in a
  child, so it links nothing. A case with more than one configuration of a
  provider, or a resource or module that picks one, has no association
  label: a name may be in another account or region, where it names
  nothing.

A rule on resource types the case declares nowhere, in a block of its own or
of a local module, passes without a plan: there is nothing for it to judge,
and no input can add a block. That holds once the case parses and the oracle
reads it, for a condition on resources, as the engine scopes it
(`scope.ts`, which reads the engine's own `src/engine/scope.ts`). A
condition on the project (outputs, variables, settings,
module calls, a resource required anywhere) may fail without one. A rule on
security groups or buckets judges the separate resources that replace their
blocks too (`aws_vpc_security_group_ingress_rule`, `aws_s3_bucket_acl` and
the like): a case that declares one leaves the rule without a label, since
the oracle does not read them.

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

- never for an association (above).

Otherwise the rule has no label, and the note says which.

## What it does not label

It reads seven kinds of condition: `denyLiteral`, `denyIngress`,
`mustBeTrue`, `denyWhenTrue`, `mustBeAtLeast`, `denyIfAssociated` and
`mustHaveAssociated` (for the pairs of resource types in `IDENTIFIES`), on a
rule with one condition, on resource types, not scoped to an environment, a
provider or a region. Any other rule whose types the case declares has no
label: graph reachability, `denyPlaintextEnvSecrets`, `denyValue`,
`mustBeSet`, `mustHaveTags` and the rest. Nor has any rule of a case with a
data source, an ephemeral resource, a `check` block (it may hold a data
source), a `.tofu` file, a `.tfvars` file in the root, a file that does not
parse (hcl2json reads a `.tf.json` file as native syntax, so the corpus's
three are not labelled), or one that would reach outside it. Those need hand
labels with a reason: `tests/corpus/fixtures/hand-labels.json`
(`tests/corpus/README.md`).
