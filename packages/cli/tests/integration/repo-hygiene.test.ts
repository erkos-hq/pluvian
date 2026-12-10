import { describe, it, expect } from 'vitest'
import { execFileSync, spawnSync } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { isScalar, parse as parseYaml, parseDocument, visit } from 'yaml'
import { GITHUB_ACTIONS, GITLAB_CI } from '../../src/templates/ci-templates'

// Guards for repository configuration that fails SILENTLY when it is wrong: a
// secret scanner that loads no rules reports "no leaks found" exactly like one
// that works, and an unpinned tool in the release pipeline changes under you
// without a diff. Neither shows up in any other test.
const REPO_ROOT = path.join(__dirname, '..', '..', '..', '..')
const WORKFLOWS = path.join(REPO_ROOT, '.github', 'workflows')

describe('.gitleaks.toml', () => {
  const toml = fs.readFileSync(path.join(REPO_ROOT, '.gitleaks.toml'), 'utf8')
  const active = toml
    .split(/\r?\n/)
    .filter((l) => !l.trim().startsWith('#'))
    .join('\n')

  it('loads gitleaks’ default rules — a --config file without [extend] replaces them, leaving the scanner with NO rules', () => {
    // Reproduced with gitleaks 8.30.1: a planted `ghp_` token reported "no leaks
    // found" under an allowlist-only config, and was caught once the defaults were on.
    expect(active).toMatch(/^\[extend\]\s*\nuseDefault\s*=\s*true\s*$/m)
  })

  it('still allowlists the fixtures that carry intentional fake secrets', () => {
    expect(active).toMatch(/^\[allowlist\]/m)
    expect(active).toContain('packages/cli/tests/integration/fixtures/')
  })

  describe('the allowlist hides exactly the files it means to hide', () => {
    // The `paths` are regexes matched against the file path, unanchored unless
    // they say so. Without a closing `$`, `…\.test\.ts` also hides `x.test.ts.sh`
    // and `…\.tf` also hides `prod.tfvars` and `terraform.tfstate` — the files
    // where real secrets usually land. (Go RE2 syntax; these are plain enough to
    // evaluate with JavaScript's.) Not anchored at the start on purpose: with
    // `--no-git --source <dir>` gitleaks prefixes the path with the directory.
    const patterns = [...active.matchAll(/'''(.+?)'''/g)].map(
      (m) => new RegExp(m[1] ?? ''),
    )
    const hidden = (file: string) => patterns.some((re) => re.test(file))

    it('has the two path patterns', () => {
      expect(patterns).toHaveLength(2)
    })

    it.each([
      'packages/cli/src/engine/evaluate.connection.test.ts',
      'packages/cli/src/cli/reexec.test.ts',
      'packages/cli/tests/integration/fixtures/insensitive-outputs/terraform/main.tf',
    ])('hides %s (intentional fake secrets)', (file) => {
      expect(hidden(file)).toBe(true)
    })

    it.each([
      'packages/cli/src/evil.test.ts.ts',
      'packages/cli/src/evil.test.tsx',
      'packages/cli/src/x.test.ts.sh',
      'packages/cli/src/.env',
      'packages/cli/src/engine/evaluate.ts',
      'packages/cli/tests/integration/fixtures/p/prod.tfvars',
      'packages/cli/tests/integration/fixtures/p/terraform.tfstate',
      'packages/cli/tests/integration/fixtures/p/main.tf.bak',
      'packages/cli/tests/integration/fixtures/p/.env',
      'packages/cli/tests/integration/fixtures/p/key.pem',
      'packages/vscode/src/leak.test.ts',
      'docs/leak.md',
    ])('does NOT hide %s', (file) => {
      expect(hidden(file)).toBe(false)
    })
  })
})

// The workflow checks are a lint against drift and slips in this repo's own
// workflows (an action left on a tag, an input pasted into a script, a tool
// run outside the lockfile), not a sandbox against a determined author: shell
// indirection gets past any word match, and review is the backstop. They read
// the PARSED workflow, as GitHub does: anchors, aliases, tags, explicit and
// escaped keys, flow style and escapes resolve before a value is checked (line
// matching was tried first; the gates found one bypass after another), merge
// keys are resolved too, and a syntax error or a duplicate key fails the
// parse. Where Renovate reads the raw text (the `# vX.Y.Z` after a pinned SHA),
// each value is checked against the raw text of its own node, so a copy
// elsewhere cannot vouch for it. The
// hidden-character check reads the raw text too.
type Finding = { where: string; value: unknown }

const record = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {}
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const parse = (source: string): unknown => parseYaml(source, { merge: true })
const jobsOf = (workflow: unknown) =>
  Object.entries(record(record(workflow).jobs))

// The keys GitHub's workflow schema defines (`@actions/workflow-parser` 0.3.62:
// run, uses, wait, wait-all, cancel and parallel steps; job-factory and
// workflow-job; container-mapping and service-container-mapping). Any other
// key fails the test, so new syntax is reviewed before it is trusted: a check
// that does not know a key cannot look inside it.
const KNOWN_KEYS = {
  step: [
    'name',
    'id',
    'if',
    'continue-on-error',
    'timeout-minutes',
    'env',
    'run',
    'working-directory',
    'shell',
    'uses',
    'with',
    'background',
    'wait',
    'wait-all',
    'cancel',
    'parallel',
  ],
  job: [
    'name',
    'needs',
    'if',
    'strategy',
    'runs-on',
    'timeout-minutes',
    'cancel-timeout-minutes',
    'continue-on-error',
    'container',
    'services',
    'env',
    'environment',
    'permissions',
    'concurrency',
    'outputs',
    'defaults',
    'steps',
    'snapshot',
    'uses',
    'with',
    'secrets',
  ],
  container: ['image', 'options', 'env', 'ports', 'volumes', 'credentials'],
  service: [
    'image',
    'options',
    'env',
    'ports',
    'volumes',
    'credentials',
    'entrypoint',
    'command',
  ],
}

type Step = { where: string; step: Record<string, unknown> }

/** Each step, the steps of a `parallel` group included. */
function steps(workflow: unknown): Step[] {
  const flatten = (items: unknown[], where: string): Step[] =>
    items.flatMap((item, i) => {
      const step = record(item)
      const at = `${where}[${i}]`
      return [
        { where: at, step },
        ...flatten(list(step.parallel), `${at}.parallel`),
      ]
    })
  return jobsOf(workflow).flatMap(([id, job]) =>
    flatten(list(record(job).steps), `jobs.${id}.steps`),
  )
}

/** Each key that holds a `${{ … }}`, anywhere in the workflow. */
function expressionKeys(value: unknown, where = ''): Finding[] {
  if (Array.isArray(value)) {
    return value.flatMap((item, i) => expressionKeys(item, `${where}[${i}]`))
  }
  if (value === null || typeof value !== 'object') return []
  return Object.entries(value).flatMap(([key, item]) => [
    ...(key.includes('${{') ? [{ where, value: key }] : []),
    ...expressionKeys(item, where === '' ? key : `${where}.${key}`),
  ])
}

/**
 * Where the workflow leaves the shape the checks read: a job, step, container,
 * service or `defaults` key the workflow schema does not define, a key that
 * holds a `${{ … }}`, or a `${{ … }}` (any scalar) standing where `defaults`,
 * `defaults.run`, `services`, an `env` (workflow, job, step, container or
 * service) or a step's `with` must be a mapping. GitHub expands those at run
 * time, so a check reading the mapping would see nothing.
 */
function unknownKeys(source: string): Finding[] {
  const workflow = parse(source)
  const extra = (where: string, value: unknown, known: string[]) =>
    Object.keys(record(value))
      .filter((key) => !known.includes(key))
      .map((key) => ({ where, value: key }))
  const isMapping = (value: unknown) =>
    value !== null && typeof value === 'object' && !Array.isArray(value)
  const notMapping = (where: string, value: unknown): Finding[] =>
    value === undefined || isMapping(value) ? [] : [{ where, value }]
  const defaults = (where: string, owner: unknown): Finding[] => {
    const value = record(owner).defaults
    const run = record(value).run
    return [
      ...notMapping(`${where}defaults`, value),
      ...extra(`${where}defaults`, value, ['run']),
      ...(value === undefined ? [] : notMapping(`${where}defaults.run`, run)),
      ...extra(`${where}defaults.run`, run, ['shell', 'working-directory']),
    ]
  }
  const env = (where: string, owner: unknown) =>
    notMapping(`${where}env`, record(owner).env)
  return [
    ...expressionKeys(workflow),
    ...defaults('', workflow),
    ...env('', workflow),
    ...jobsOf(workflow).flatMap(([id, job]) => [
      ...extra(`jobs.${id}`, job, KNOWN_KEYS.job),
      ...defaults(`jobs.${id}.`, job),
      ...env(`jobs.${id}.`, job),
      ...extra(
        `jobs.${id}.container`,
        record(job).container,
        KNOWN_KEYS.container,
      ),
      ...env(`jobs.${id}.container.`, record(job).container),
      ...notMapping(`jobs.${id}.services`, record(job).services),
      ...Object.entries(record(record(job).services)).flatMap(([name, svc]) => [
        ...extra(`jobs.${id}.services.${name}`, svc, KNOWN_KEYS.service),
        ...env(`jobs.${id}.services.${name}.`, svc),
      ]),
    ]),
    ...steps(workflow).flatMap(({ where, step }) => [
      ...extra(where, step, KNOWN_KEYS.step),
      ...env(`${where}.`, step),
      ...notMapping(`${where}.with`, step.with),
    ]),
  ]
}

/** Every `uses`: each step's, and a job's that calls a reusable workflow. */
function usesValues(workflow: unknown): Finding[] {
  const jobs = jobsOf(workflow)
    .filter(([, job]) => 'uses' in record(job))
    .map(([id, job]) => ({ where: `jobs.${id}`, value: record(job).uses }))
  const stepUses = steps(workflow)
    .filter(({ step }) => 'uses' in step)
    .map(({ where, step }) => ({ where, value: step.uses }))
  return [...jobs, ...stepUses]
}

// The parts of a job's container or of a service that reach `docker create`
// as text (a container given as a string is its image; one given as anything
// else but a mapping is returned whole, so the non-string check refuses it).
const DOCKER_TEXT = [
  'image',
  'options',
  'ports',
  'volumes',
  'entrypoint',
  'command',
]

function dockerTexts(where: string, container: unknown): Finding[] {
  if (container === undefined) return []
  const isMapping =
    container !== null &&
    typeof container === 'object' &&
    !Array.isArray(container)
  if (!isMapping) return [{ where, value: container }]
  const fields = record(container)
  return DOCKER_TEXT.flatMap((key) =>
    (Array.isArray(fields[key]) ? (fields[key] as unknown[]) : [fields[key]])
      .filter((item) => item !== undefined)
      .map((item) => ({
        where: `${where}.${key}`,
        value: typeof item === 'number' ? String(item) : item,
      })),
  )
}

// Environment variables whose value bash or Node runs as code: bash sources
// BASH_ENV (expanding `$(…)` in it) before a step's script, and Node reads
// NODE_OPTIONS (`--import=data:…`) in every node, npm and npx it starts. Any
// case: Windows runners read environment names case-insensitively.
const EXECUTED_ENV = ['BASH_ENV', 'NODE_OPTIONS']

const executedEnv = (where: string, owner: unknown): Finding[] =>
  Object.entries(record(record(owner).env))
    .filter(([name]) => EXECUTED_ENV.includes(name.toUpperCase()))
    .map(([name, value]) => ({ where: `${where}env.${name}`, value }))

/**
 * Text GitHub hands to a shell, to JavaScript or to `docker` after expanding
 * `${{ … }}` in it: a step's `run` and `shell` (in a `parallel` group too),
 * github-script's `script`, the `shell` of `defaults.run` (workflow and job),
 * the EXECUTED_ENV variables (workflow, job, step, container and service), and
 * a job's container and services (see DOCKER_TEXT).
 */
function scriptTexts(workflow: unknown): Finding[] {
  const fromSteps = steps(workflow).flatMap(({ where, step }) => [
    { where: `${where}.run`, value: step.run },
    { where: `${where}.shell`, value: step.shell },
    // GitHub upper-cases input names (INPUT_SCRIPT), so `Script`, `SCRIPT`
    // and any other key that upper-cases to SCRIPT reach github-script too.
    ...Object.entries(record(step.with))
      .filter(([key]) => key.toUpperCase() === 'SCRIPT')
      .map(([key, value]) => ({ where: `${where}.with.${key}`, value })),
    ...executedEnv(`${where}.`, step),
  ])
  const defaultsShell = (where: string, owner: unknown) => ({
    where: `${where}defaults.run.shell`,
    value: record(record(record(owner).defaults).run).shell,
  })
  const fromJobs = jobsOf(workflow).flatMap(([id, job]) => [
    defaultsShell(`jobs.${id}.`, job),
    ...executedEnv(`jobs.${id}.`, job),
    ...dockerTexts(`jobs.${id}.container`, record(job).container),
    ...executedEnv(`jobs.${id}.container.`, record(job).container),
    ...Object.entries(record(record(job).services)).flatMap(([name, svc]) => [
      ...dockerTexts(`jobs.${id}.services.${name}`, svc),
      ...executedEnv(`jobs.${id}.services.${name}.`, svc),
    ]),
  ])
  return [
    defaultsShell('', workflow),
    ...executedEnv('', workflow),
    ...fromSteps,
    ...fromJobs,
  ].filter(({ value }) => value !== undefined)
}

const PINNED_USES = /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')

/**
 * A `uses` that is neither `owner/repo[/path]@<40 hex>` (with no `.`, `..` or
 * empty path segment) nor a local `./` action.
 */
function unpinnedUses(source: string): Finding[] {
  return usesValues(parse(source)).filter(
    ({ value }) =>
      typeof value !== 'string' ||
      (value.startsWith('./')
        ? false
        : !PINNED_USES.test(value) ||
          value
            .slice(0, value.lastIndexOf('@'))
            .split('/')
            .some((s) => s === '' || s === '.' || s === '..')),
  )
}

/**
 * A local `./` action: the checks read workflows, not an `action.yml`, so none
 * is used until they do (extend them before adding one).
 */
function localActions(source: string): Finding[] {
  return usesValues(parse(source)).filter(
    ({ value }) =>
      typeof value === 'string' &&
      value.startsWith('./') &&
      // a local reusable workflow is one of the files these checks read
      !/^\.\/\.github\/workflows\/[\w.-]+\.ya?ml$/.test(value),
  )
}

/** The line of `source` that holds offset `at`, without its line end. */
function lineAt(source: string, at: number): string {
  const end = source.indexOf('\n', at)
  return source
    .slice(source.lastIndexOf('\n', at - 1) + 1, end === -1 ? undefined : end)
    .replace(/\r$/, '')
}

/**
 * A pinned SHA Renovate cannot keep up to date: one written anywhere without
 * `# vX.Y.Z` after it on its line, or a `uses` node holding a pinned SHA that
 * is not written plainly on its own line as `uses: <value> # vX.Y.Z` (an
 * escape, an alias or a line break would hide it from Renovate, which reads
 * the text, not the parsed value; a quoted value is refused too, though
 * Renovate reads through quotes).
 */
function uncommentedPins(source: string): string[] {
  const bare = [...source.matchAll(/@[0-9a-f]{40}\b.*$/gm)]
    .map((m) => m[0])
    .filter((rest) => !/^@[0-9a-f]{40}\s+#\s*v\d+\.\d+\.\d+\s*$/.test(rest))
  const hidden: string[] = []
  visit(parseDocument(source, { merge: true }), {
    Pair(_, pair) {
      if (!isScalar(pair.key) || pair.key.value !== 'uses') return
      const node = pair.value
      const value = isScalar(node) ? node.value : undefined
      if (typeof value === 'string' && !PINNED_USES.test(value)) return
      const plain =
        isScalar(node) &&
        typeof value === 'string' &&
        node.range !== undefined &&
        node.range !== null &&
        new RegExp(
          `^\\s*(?:-\\s+)?uses:\\s*${escapeRegExp(value)}\\s+#\\s*v\\d+\\.\\d+\\.\\d+\\s*$`,
        ).test(lineAt(source, node.range[0]))
      if (!plain) hidden.push(String(node))
    },
  })
  return [...bare, ...hidden]
}

/**
 * Script text holding any `${{ … }}` (GitHub pastes it in before the shell,
 * JavaScript or docker parses it), or a script value that is not a string at
 * all (a `!!binary` tag, say), which no check could read.
 */
function injectionPoints(source: string): Finding[] {
  return scriptTexts(parse(source)).filter(
    ({ value }) => typeof value !== 'string' || value.includes('${{'),
  )
}

const joinContinuations = (text: string) => text.replace(/\\\r?\n/g, '')

// npm, pnpm, yarn and bun under their usual names (and `corepack <tool>@…`),
// matched in any case on the last part of a path, and their entry scripts
// (`npm-cli.js`, `pnpm.cjs`, `yarn.js`, `yarn-<version>.cjs`).
const RUNNERS =
  /^(?:npm|pnpm|pn|yarn|yarnpkg|bun)(?:@\S*)?$|^(?:npm-cli|pnpm|yarn(?:-[\w.-]+)?)\.c?js$/
// Tools that download and run a package by themselves (npx is counted apart).
const RUNNER_TOOLS = ['pnpx', 'pnx', 'bunx']
// The words that make a runner download and run a package: exec (npm also
// takes `exe` and `x`), dlx, and init/create, which run `create-<name>`,
// with every start of them npm accepts (it runs any unambiguous prefix of a
// command name), and bun's `c`.
const RUN_VERBS = [
  'exec',
  'exe',
  'x',
  'dlx',
  'init',
  'ini',
  'innit',
  'inni',
  'inn',
  'create',
  'creat',
  'crea',
  'cre',
  'cr',
  'c',
]
// The words that install or fetch packages (npm's `link`, `ln` and `lin`
// install a missing package globally; `a` is bun's `add`; an update or `pack`
// naming a package fetches it, and `pack` of a git spec runs its prepare
// script); followed by a package name, or with a global flag, they install a
// version outside the lockfile and run its install scripts.
const INSTALL_VERBS = [
  'install',
  'instal',
  'insta',
  'inst',
  'ins',
  'in',
  'i',
  'isntall',
  'isntal',
  'isnta',
  'isnt',
  'add',
  'a',
  'it',
  'link',
  'lin',
  'ln',
  'update',
  'udpate',
  'up',
  'upgrade',
  'pack',
]
// npm takes its install commands (`install`, `install-test`,
// `install-ci-test`) under any start of their names and in camelCase
// (`install-t`, `installTest`); every word starting with `install` or the
// misspelling npm also accepts, `isntall`, is counted, erring toward refusing.
const isInstallWord = (word: string) =>
  INSTALL_VERBS.includes(word) || /^(?:install|isntall)/.test(word)
const GLOBAL_FLAGS = ['-g', '--global', 'global']
const baseName = (word: string) =>
  word.slice(word.lastIndexOf('/') + 1).replace(/\.(?:cmd|exe|ps1)$/, '')

// The commands in a script: split at `;`, `&`, `|` and line ends, but not at
// one a plain regex sees inside quotes or after a backslash (`npm --x=';' i y`
// stays one command). It is not a shell parser: it does not know comments,
// heredocs, escaped quotes, redirections such as `>&2` or substitutions, so a
// stray quote or a `&` in a redirection can still split a command.
const commands = (text: string) =>
  text
    .replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, (quoted) =>
      quoted.replace(/[;&|\n]/g, ' '),
    )
    .replace(/\\[;&|]/g, ' ')
    .split(/[;&|\n]+/)

/**
 * A script that fetches a package tool by name, after joining
 * backslash-continued lines as the shell does: an `npx` (wherever it stands,
 * quoted or not; even `npx x@1.2.3` resolves that tool's own dependencies
 * fresh on every run, outside any lockfile); a command naming a runner (see
 * RUNNERS) with a word from RUN_VERBS or GLOBAL_FLAGS anywhere in it, run
 * through `xargs`, or with an install word followed by anything but flags (a
 * name given by `$(…)` counts: commands are split at `;`, `&`, `|` and line
 * ends only, see `commands`); `pnpx`, `pnx`, `bunx`; or an `npm:` or `jsr:`
 * specifier (`deno run npm:…`). Names are matched in any case: macOS and
 * Windows runners find `NPX` and `npm.CMD`. A tool installed from a lockfile
 * runs as `node_modules/.bin/<tool>`.
 */
function loosePackageRuns(source: string): Finding[] {
  return scriptTexts(parse(source)).filter(({ value }) => {
    if (typeof value !== 'string') return true
    const joined = joinContinuations(value)
    if (/\bnpx\b/i.test(joined)) return true
    return commands(joined).some((command) => {
      const words: string[] = command.toLowerCase().match(/[\w.@/:-]+/g) ?? []
      const runner = words.some((w) => RUNNERS.test(baseName(w)))
      const installsByName = words.some(
        (w, k) =>
          isInstallWord(w) &&
          words.slice(k + 1).some((next) => !next.startsWith('-')),
      )
      return (
        words.some((w) => RUNNER_TOOLS.includes(baseName(w))) ||
        words.some((w) => w.startsWith('npm:') || w.startsWith('jsr:')) ||
        (runner &&
          (installsByName ||
            words.includes('xargs') ||
            words.some(
              (w) => RUN_VERBS.includes(w) || GLOBAL_FLAGS.includes(w),
            )))
      )
    })
  })
}

/** Every string the parsed workflow holds, keys included. */
function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) return value.flatMap(strings)
  if (value === null || typeof value !== 'object') return []
  return Object.entries(value).flatMap(([key, item]) => [key, ...strings(item)])
}

/** A tool at `@latest` in any string the parsed workflow holds (comments aside). */
function latestTools(source: string): string[] {
  return strings(parse(source)).filter((s) => /@["']?latest\b/.test(s))
}

/**
 * Characters that make a reader, or another YAML parser, see different text
 * than this one: every control character except tab, LF and CRLF (a lone CR
 * and NEL break lines in YAML 1.1 parsers such as libyaml, where the `yaml`
 * package's YAML 1.2 does not; GitHub's own parser not tried), every format
 * character and default-ignorable code point (zero-width, bidirectional, tag
 * and variation-selector characters, and the fillers that print as nothing:
 * an invisible JavaScript identifier in a github-script `script`), and the
 * line and paragraph separators. Stricter than the CLI's terminal sanitizer
 * (src/report/sanitize.ts), which keeps U+FE0F for emoji.
 */
const HIDDEN_CHARACTERS =
  /(?![\t\n\r])\p{Cc}|\r(?!\n)|[\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u

/**
 * Hidden characters in the raw text, or in any string the parsed workflow
 * holds: a YAML escape (`\0`, `\u200b`) writes one there, and bash drops a NUL
 * that joins `n` and `px` into `npx`.
 */
function hiddenCharacters(source: string): string[] {
  // A lone CR or NEL can hide a line from the `yaml` package's parse, so the
  // raw text is checked first and on its own.
  if (HIDDEN_CHARACTERS.test(source)) return ['the raw text']
  return strings(parse(source))
    .filter((s) => HIDDEN_CHARACTERS.test(s))
    .map((s) => JSON.stringify(s))
}

/**
 * A workflow without a top-level `permissions` mapping. Without one, a job
 * that sets none gets the repository's default token permissions, which a
 * settings change can widen to read-write with no diff here; `write-all`,
 * `read-all` and an expression are refused too, so each grant is named.
 */
function missingPermissions(source: string): Finding[] {
  const permissions = record(parse(source)).permissions
  const isMapping =
    permissions !== null &&
    typeof permissions === 'object' &&
    !Array.isArray(permissions)
  return isMapping ? [] : [{ where: 'permissions', value: permissions }]
}

/**
 * An `actions/checkout` step that leaves the job's token behind. Unless
 * `persist-credentials` is false, checkout keeps the token for later git
 * commands (since v6 in a file under $RUNNER_TEMP that the local git config
 * points to, until post-job cleanup), where every later step in the job, an
 * install script or an npx tool, can read it. No job here runs an
 * authenticated git command.
 */
const isCheckout = ({ step }: Step) =>
  String(step.uses ?? '')
    .toLowerCase()
    .startsWith('actions/checkout@')

function credentialedCheckouts(source: string): Finding[] {
  return steps(parse(source))
    .filter(isCheckout)
    .map(({ where, step }) => ({
      where,
      value: record(step.with)['persist-credentials'],
    }))
    .filter(({ value }) => value !== false && value !== 'false')
}

/**
 * A `gh` command that does not name its repository. Without `GH_REPO` (in the
 * step's, job's or workflow's env) or `--repo`/`-R`, gh takes the repository
 * from the git remote of the directory it runs in: what the checkout left
 * there, or another repository's remote in a directory that has one. Any
 * `gh <word>` outside a comment line counts, wherever the command starts
 * (`if gh`, `do gh`, `X=1 gh`, `sudo -E gh`), by path (`/usr/bin/gh`) or
 * quoted (`"gh"`), so text that only names gh can be a false alarm; a call
 * from a script file, through a variable or with gh's name split by quotes
 * (`g"h"`) is not seen.
 */
function ghWithoutRepo(source: string): Finding[] {
  const workflow = record(parse(source))
  const named = (env: unknown) =>
    String(record(env).GH_REPO ?? '').trim() !== ''
  return jobsOf(workflow).flatMap(([id, job]) =>
    named(workflow.env) || named(record(job).env)
      ? []
      : steps({ jobs: { [id]: job } })
          .filter(({ step }) => !named(step.env))
          .flatMap(({ where, step }) =>
            String(step.run ?? '')
              .replace(/\\\r?\n/g, ' ')
              .split(/\r?\n/)
              .filter((line) => !/^\s*#/.test(line))
              // `&` alone runs a command in the background; in `2>&1` or
              // `&>` it is a redirection.
              .flatMap((line) =>
                line.split(/&&|\|\||[;|`]|(?<![<>])&(?!>)|\$\(/),
              )
              .filter((part) =>
                /(?<![\w.$-])(?:[\w./-]*\/)?["']?gh["']?\s+[a-z]/.test(part),
              )
              .filter((part) => !/\s(?:--repo(?:=|\s)|-R\s)/.test(part))
              .map((part) => ({ where, value: part.trim() })),
          ),
  )
}

/** The one GitHub environment a job may use a stored secret from. */
const STORES_ENVIRONMENT = 'extension-stores'

/**
 * The secrets a job names inside `${{ … }}` (`GITHUB_TOKEN` aside: its rights
 * are the permissions). A job that takes the whole context (`secrets: inherit`,
 * `toJSON(secrets)`, `secrets[…]`) has every secret.
 */
function secretsOf(workflow: unknown, job: unknown): string[] {
  const expressions = strings([job, record(workflow).env]).flatMap((text) =>
    // A `}}` inside a quoted string does not end the expression.
    [...text.matchAll(/\$\{\{((?:'[^']*'|[^'])*?)\}\}/g)].map(
      (m) => m[1] ?? '',
    ),
  )
  const named = expressions.flatMap((expression) => [
    ...[...expression.matchAll(/(?<![\w.-])secrets\.([\w-]+)/gi)].map(
      (m) => m[1] ?? '',
    ),
    ...(/(?<![\w.-])secrets\b(?!\.\w)/i.test(expression)
      ? ['every secret']
      : []),
  ])
  return [
    ...new Set([
      ...named.filter((name) => name.toUpperCase() !== 'GITHUB_TOKEN'),
      ...(record(job).secrets === 'inherit' ? ['every secret'] : []),
    ]),
  ]
}

/** The write permissions of a job's token (`id-token: write` signs in to npm and the stores). */
function writesOf(workflow: unknown, job: unknown): string[] {
  const { permissions = record(workflow).permissions } = record(job)
  return permissions === 'write-all'
    ? ['write-all']
    : Object.entries(record(permissions))
        .filter(([, access]) => access === 'write')
        .map(([scope]) => `${scope}: write`)
}

/** What a job could publish with: each secret and each write permission. */
const credentials = (workflow: unknown, job: unknown) => [
  ...writesOf(workflow, job),
  ...secretsOf(workflow, job),
]

/** A job holding more than one credential: code run with one can read the other. */
function sharedCredentials(source: string): Finding[] {
  const workflow = parse(source)
  return jobsOf(workflow)
    .map(([id, job]) => ({
      where: `jobs.${id}`,
      value: credentials(workflow, job),
    }))
    .filter(
      ({ value }) =>
        value.length > 1 ||
        value.includes('every secret') ||
        value.includes('write-all'),
    )
}

/** A job that names a secret outside the environment the tokens are kept in. */
function secretsOutsideEnvironment(source: string): Finding[] {
  const workflow = parse(source)
  return jobsOf(workflow)
    .filter(([, job]) => {
      const { environment } = record(job)
      const name = record(environment).name ?? environment
      return name !== STORES_ENVIRONMENT
    })
    .map(([id, job]) => ({
      where: `jobs.${id}`,
      value: secretsOf(workflow, job),
    }))
    .filter(({ value }) => value.length > 0)
}

/**
 * A command that runs package code, or reads a package's settings, in a job
 * holding a credential. Such code can read the job's credentials from the
 * runner's memory, or change what a later step runs, so the order of the steps
 * does not protect them. Allowed, each on a line of its own:
 *  - `npm ci --ignore-scripts`;
 *  - `npm publish --ignore-scripts` of the checkout it runs in. Not of a
 *    `.tgz`: npm takes `publishConfig` from the package.json inside it, a
 *    proxy and a CA included, before it signs in;
 *  - `vsce` and `ovsx` from the lockfile, to publish or verify a token.
 * Refused: any other npm (or pnpm, yarn, bun) command, `node`, a shell or
 * Python by name, pipx, and any other tool in `node_modules/.bin`. An action,
 * or a script file run by its path, is not seen.
 */
const ALLOWED_BESIDE_CREDENTIALS = [
  /^npm ci(?!.* --no-ignore-scripts)(?: --[\w-]+)* --ignore-scripts(?: --[\w-]+)*$/,
  /^npm publish(?!.* --no-ignore-scripts)(?: --access public| --[\w-]+)* --ignore-scripts(?: --access public| --[\w-]+)*$/,
  /^node_modules\/\.bin\/(?:vsce|ovsx) verify-pat [\w-]+$/,
  /^node_modules\/\.bin\/(?:vsce publish(?: --oidc)? --packagePath|ovsx publish(?: --trusted-publishing --oidcAudience https:\/\/open-vsx\.org)?) "?[^\s"'`()]+\.vsix"?(?: --skip-duplicate)?$/,
]
function packageCodeBesideCredentials(source: string): Finding[] {
  const workflow = parse(source)
  return jobsOf(workflow)
    .filter(([, job]) => credentials(workflow, job).length > 0)
    .flatMap(([id, job]) => steps({ jobs: { [id]: job } }))
    .flatMap(({ where, step }) => {
      // Comment lines go first: an apostrophe in one would otherwise open a
      // quote that hides the commands after it.
      const script = joinContinuations(String(step.run ?? ''))
        .split(/\r?\n/)
        .filter((line) => !/^\s*#/.test(line))
        .join('\n')
      return commands(script)
        .map((command) => command.trim())
        .filter((command) => {
          const words = command.toLowerCase().match(/[\w.@/:-]+/g) ?? []
          const runs = words.some(
            (w) =>
              w.includes('node_modules/') ||
              RUNNERS.test(baseName(w)) ||
              /^(?:node|npx|deno|pipx?|python3?|bash|sh|zsh)$/.test(
                baseName(w),
              ),
          )
          return (
            runs && !ALLOWED_BESIDE_CREDENTIALS.some((re) => re.test(command))
          )
        })
        .map((value) => ({ where, value }))
    })
}

describe('workflow checks', () => {
  const steps = (body: string) =>
    `on: push\njobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n${body}`
  const SHA = '3d3c42e5aac5ba805825da76410c181273ba90b1'

  it.each([
    ['an input in a one-line run', '      - run: echo ${{ inputs.x }}\n'],
    ['run as a later key', '      - name: x\n        run: ${{ inputs.cmd }}\n'],
    [
      'github-script',
      `      - uses: a/b@${SHA} # v1.0.0\n        with:\n          script: \${{ github.event.comment.body }}\n`,
    ],
    [
      'shell',
      '      - name: x\n        shell: ${{ inputs.shell }}\n        run: "true"\n',
    ],
    [
      'a key-shaped line inside a run block',
      '      - run: |\n          cat <<EOF\n          version: ${{ inputs.tag }}\n          EOF\n',
    ],
    [
      'a shell comment inside a run block',
      '      - run: |\n          # echo ${{ inputs.tag }}\n          true\n',
    ],
    ['env. in a run', '      - run: echo "${{ env.TAG }}"\n'],
    ["inputs['x']", "      - run: echo ${{ inputs['tag'] }}\n"],
    ['a flow mapping', '      - { run: "echo ${{ inputs.x }}" }\n'],
    [
      'a flow mapping over two lines',
      '      - { name: x, run: "echo hi;\n          echo ${{ inputs.x }}" }\n',
    ],
    ['an escaped quoted key', '      - "r\\x75n": echo ${{ inputs.x }}\n'],
    [
      'an anchor on the key',
      '      - &k run: |\n          echo ${{ inputs.x }}\n',
    ],
    [
      'a tag on the key',
      '      - !!str run: |\n          echo ${{ inputs.x }}\n',
    ],
    ['an explicit key', '      - ? run\n        : echo ${{ inputs.x }}\n'],
    [
      'an alias',
      '      - env:\n          T: &t echo ${{ inputs.x }}\n        run: *t\n',
    ],
    [
      'a merge key',
      '      - <<: { run: "echo ${{ inputs.x }}" }\n        name: x\n',
    ],
    ['an escaped dollar sign', '      - run: "echo \\u0024{{ inputs.x }}"\n'],
    [
      'an escaped line break',
      '      - run: "echo $\\\n          {{ inputs.x }}"\n',
    ],
    [
      "a job's defaults.run.shell",
      '      - run: "true"\n    defaults:\n      run:\n        shell: ${{ inputs.sh }}\n',
    ],
    [
      'container options',
      '      - run: "true"\n    container:\n      image: node:26\n      options: ${{ inputs.opts }}\n',
    ],
    [
      'service options',
      '      - run: "true"\n    services:\n      db:\n        image: postgres\n        options: ${{ inputs.opts }}\n',
    ],
    [
      'a value that is not a string',
      '      - run: !!binary ZWNobyAke3sgaW5wdXRzLnggfX0=\n',
    ],
    ['a mapping', '      - run:\n          a: ${{ inputs.x }}\n'],
    [
      'a container written as true',
      '      - run: "true"\n    container: true\n',
    ],
    ['a container left empty', '      - run: "true"\n    container:\n'],
    [
      'a container written as a list',
      '      - run: "true"\n    container: ["${{ inputs.x }}"]\n',
    ],
    [
      'a service written as true',
      '      - run: "true"\n    services:\n      db: true\n',
    ],
    [
      'a step in a parallel group',
      '      - parallel:\n          - run: echo ${{ inputs.x }}\n',
    ],
    [
      'service ports',
      '      - run: "true"\n    services:\n      db:\n        image: postgres\n        ports:\n          - ${{ inputs.port }}\n',
    ],
    [
      'a service entrypoint',
      '      - run: "true"\n    services:\n      db:\n        image: postgres\n        entrypoint: ${{ inputs.e }}\n',
    ],
    [
      'a service command',
      '      - run: "true"\n    services:\n      db:\n        image: postgres\n        command: ${{ inputs.c }}\n',
    ],
    [
      'a container image',
      '      - run: "true"\n    container: ${{ inputs.image }}\n',
    ],
    [
      'a github-script input written in capitals',
      `      - uses: a/b@${SHA} # v1.0.0\n        with:\n          SCRIPT: console.log("\${{ inputs.x }}")\n`,
    ],
    [
      'a github-script input written Script',
      `      - uses: a/b@${SHA} # v1.0.0\n        with:\n          Script: console.log("\${{ inputs.x }}")\n`,
    ],
    [
      'BASH_ENV in a step env',
      '      - run: "true"\n        env:\n          BASH_ENV: ${{ inputs.x }}\n',
    ],
    [
      'NODE_OPTIONS in a job env',
      '      - run: "true"\n    env:\n      NODE_OPTIONS: ${{ inputs.x }}\n',
    ],
    [
      'BASH_ENV in a container env',
      '      - run: "true"\n    container:\n      image: node\n      env:\n        BASH_ENV: ${{ inputs.x }}\n',
    ],
    [
      'NODE_OPTIONS in a service env',
      '      - run: "true"\n    services:\n      db:\n        image: postgres\n        env:\n          NODE_OPTIONS: ${{ inputs.x }}\n',
    ],
    [
      'NODE_OPTIONS named in lower case',
      '      - run: "true"\n        env:\n          node_options: ${{ inputs.x }}\n',
    ],
    [
      'a github-script input written with a long s',
      `      - uses: a/b@${SHA} # v1.0.0\n        with:\n          \u017Fcript: console.log("\${{ inputs.x }}")\n`,
    ],
  ])('finds an expression in script text: %s', (_name, body) => {
    expect(injectionPoints(steps(body))).not.toEqual([])
  })

  // libyaml (and so, likely, GitHub) accepts a double-quoted value whose next
  // line starts at or left of its key; YAML 1.2 does not, so the parse throws
  // and the workflow test fails: closed, not open.
  it.each([
    ['at its key column', '        echo'],
    ['at column 0', 'echo'],
  ])('refuses a quoted run continued %s', (_name, line) => {
    const body = `      - name: x\n        run: "echo start;\n${line} \${{ inputs.x }}"\n`
    expect(() => injectionPoints(steps(body))).toThrow()
  })

  it('finds an expression in the workflow-level defaults.run.shell', () => {
    const source =
      'on: push\ndefaults:\n  run:\n    shell: ${{ inputs.sh }}\n' +
      'jobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - run: "true"\n'
    expect(injectionPoints(source)).not.toEqual([])
  })

  it('finds an expression in a workflow-level BASH_ENV', () => {
    const source =
      'on: push\nenv:\n  BASH_ENV: ${{ inputs.x }}\n' +
      'jobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - run: "true"\n'
    expect(injectionPoints(source)).not.toEqual([])
  })

  it('finds an expression an alias carries in from the top-level env', () => {
    const source =
      'on: push\nenv:\n  B: &b npm run build -- --tag ${{ inputs.x }}\n' +
      'jobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - run: *b\n'
    expect(injectionPoints(source)).not.toEqual([])
  })

  it.each([
    [
      'env, then a run that uses the variable',
      '      - run: gh release download "$TAG"\n        env:\n          TAG: ${{ inputs.tag }}\n',
    ],
    [
      'with: on an action',
      `      - uses: a/b@${SHA} # v1.0.0\n        with:\n          node-version: \${{ matrix.node }}\n`,
    ],
    ['a YAML comment', '      # run: ${{ inputs.x }}\n      - run: "true"\n'],
    [
      'defaults.run',
      '      - run: "true"\n    defaults:\n      run:\n        working-directory: ${{ inputs.dir }}\n',
    ],
    [
      'a service port written as a number',
      '      - run: "true"\n    services:\n      db:\n        image: postgres\n        ports:\n          - 5432\n          - 6379:6379\n',
    ],
  ])('finds no expression in script text: %s', (_name, body) => {
    expect(injectionPoints(steps(body))).toEqual([])
  })

  it.each([
    ['a major tag', '      - uses: actions/checkout@v7\n'],
    ['a quoted key', '      - "uses": actions/checkout@v7\n'],
    ['an escaped key', '      - "u\\x73es": evil/act@main\n'],
    ['a Unicode-escaped key', '      - "\\u0075ses": evil/act@main\n'],
    ['an explicit key', '      - ? uses\n        : evil/act@main\n'],
    ['a flow mapping', '      - { uses: actions/checkout@v7 }\n'],
    [
      'a pinned form in a trailing comment',
      `      - uses: evil/act@main # was: actions/checkout@${SHA} # v7.0.1\n`,
    ],
    ['a branch', '      - uses: actions/checkout@main\n'],
    ['a short SHA', '      - uses: actions/checkout@3d3c42e\n'],
    [
      'in a parallel group',
      '      - parallel:\n          - uses: evil/act@main\n',
    ],
    [
      'a .. path segment',
      `      - uses: actions/checkout/../../evil/act@${SHA} # v7.0.1\n`,
    ],
    ['a . path segment', `      - uses: actions/./checkout@${SHA} # v7.0.1\n`],
    [
      'an empty path segment',
      `      - uses: actions//checkout@${SHA} # v7.0.1\n`,
    ],
  ])('finds an unpinned action: %s', (_name, body) => {
    expect(unpinnedUses(steps(body))).not.toEqual([])
  })

  it.each(['run', 'script', 'shell'])(
    'finds an unpinned action in a job named %s',
    (job) => {
      const source = `on: push\njobs:\n  ${job}:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v7\n`
      expect(unpinnedUses(source)).not.toEqual([])
    },
  )

  it('finds a local action', () => {
    expect(
      localActions(steps('      - uses: ./.github/actions/setup\n')),
    ).not.toEqual([])
  })

  it('accepts a local reusable workflow (the checks read it)', () => {
    expect(
      localActions(
        'on: push\njobs:\n  j:\n    uses: ./.github/workflows/w.yml\n',
      ),
    ).toEqual([])
  })

  it('finds an unpinned reusable workflow', () => {
    expect(
      unpinnedUses(
        'on: push\njobs:\n  j:\n    uses: o/r/.github/workflows/w.yml@main\n',
      ),
    ).not.toEqual([])
  })

  it.each([
    ['a SHA', `      - uses: actions/checkout@${SHA} # v7.0.1\n`],
    ['a local action', '      - uses: ./.github/actions/setup\n'],
    [
      '"uses:" written inside a run block',
      '      - run: |\n          echo "uses: actions/checkout@v7"\n',
    ],
  ])('accepts %s', (_name, body) => {
    expect(unpinnedUses(steps(body))).toEqual([])
  })

  it('finds a SHA without its version comment', () => {
    expect(
      uncommentedPins(steps(`      - uses: actions/checkout@${SHA}\n`)),
    ).not.toEqual([])
    expect(
      uncommentedPins(
        steps(`      - uses: actions/checkout@${SHA} # v7.0.1\n`),
      ),
    ).toEqual([])
  })

  it.each([
    [
      'an escaped SHA',
      `      - uses: "actions/checkout@\\x33${SHA.slice(1)}" # v7.0.1\n`,
    ],
    [
      'an alias',
      `      - uses: &a actions/checkout@${SHA} # v7.0.1\n      - uses: *a\n`,
    ],
    [
      'an escaped copy beside a plain one',
      `      - uses: actions/checkout@${SHA} # v7.0.1\n      - uses: "actions/checkout@\\x33${SHA.slice(1)}" # v7.0.1\n`,
    ],
    [
      'a SHA outside uses',
      `      - uses: actions/checkout@${SHA} # v7.0.1\n        with:\n          ref: o/r@${SHA}\n`,
    ],
    [
      'in a parallel group, without its comment',
      `      - parallel:\n          - uses: actions/checkout@${SHA}\n`,
    ],
  ])('finds a pinned SHA Renovate cannot read: %s', (_name, body) => {
    expect(uncommentedPins(steps(body))).not.toEqual([])
  })

  it.each([
    [
      'npx at an exact version',
      '      - run: npx --yes @vscode/vsce@4.1.1 verify-pat erkos\n',
    ],
    ['npx without --yes', '      - run: npx ovsx publish\n'],
    [
      'npm exec',
      '      - run: npm exec --yes -- @vscode/vsce@4.1.1 verify-pat\n',
    ],
    ['npm x', '      - run: npm x --yes -- evil@1\n'],
    ['npm --yes exec', '      - run: npm --yes exec -- evil@1\n'],
    ['pnpx', '      - run: pnpx evil@1 publish\n'],
    ['bunx', '      - run: bunx ovsx@1.4.0 publish\n'],
    ['bun x', '      - run: bun x evil@1 publish\n'],
    ['pnpm --silent dlx', '      - run: pnpm --silent dlx evil@1\n'],
    ['yarn --silent dlx', '      - run: yarn --silent dlx evil@1\n'],
    ['in a subshell', '      - run: (npx evil@1)\n'],
    ['in quotes', '      - run: eval "npx evil@1"\n'],
    ['a variable before npm exec', '      - run: FOO=1 npm exec -- evil@1\n'],
    [
      'npx in a step shell',
      '      - shell: npx --yes evil {0}\n        run: "true"\n',
    ],
    [
      'a backslash-continued npm exec',
      '      - run: |\n          npm \\\n            exec --yes -- evil@1\n',
    ],
    [
      'a backslash-continued pnpm dlx',
      '      - run: |\n          pnpm --silent \\\n            dlx evil@1\n',
    ],
    [
      'npx split by a backslash',
      '      - run: |\n          np\\\n          x evil@1\n',
    ],
    ['npm exe', '      - run: npm exe -- evil@1\n'],
    ['npm init <pkg>', '      - run: npm init evil\n'],
    ['npm innit <pkg>', '      - run: npm innit evil\n'],
    ['npm create', '      - run: npm create evil@latest\n'],
    ['yarn create', '      - run: yarn create evil\n'],
    ['bun create', '      - run: bun create evil\n'],
    ['a global install', '      - run: npm i -g evil && evil\n'],
    ['yarn global add', '      - run: yarn global add evil\n'],
    ['npm update -g', '      - run: npm update -g\n'],
    ['corepack', '      - run: corepack pnpm@9.0.0 dlx evil\n'],
    ['deno run npm:', '      - run: deno run npm:evil\n'],
    ['a value that is not a string', '      - run: !!binary bnB4IGV2aWw=\n'],
    ['npm cre', '      - run: npm cre evil\n'],
    ['npm ini', '      - run: npm ini evil\n'],
    ['bun c', '      - run: bun c evil\n'],
    ['npm by path', '      - run: /usr/local/bin/npm exec -- evil@1\n'],
    ['npm.cmd', '      - run: npm.cmd exec -- evil@1\n'],
    [
      "npm's entry script",
      '      - run: node /opt/node/lib/node_modules/npm/bin/npm-cli.js exec -- evil@1\n',
    ],
    ['yarnpkg create', '      - run: yarnpkg create evil\n'],
    ['pnx', '      - run: pnx evil@1\n'],
    ['pn dlx', '      - run: pn dlx evil@1\n'],
    ['npm i <name>', '      - run: npm i evil\n'],
    [
      'npm install --no-save <name>',
      '      - run: npm install --no-save evil@1 && ./node_modules/.bin/evil\n',
    ],
    ['npm it <name>', '      - run: npm it evil\n'],
    ['yarn add', '      - run: yarn add evil\n'],
    ['pnpm add', '      - run: pnpm add evil\n'],
    ['bun add', '      - run: bun add evil\n'],
    ['in a parallel group', '      - parallel:\n          - run: npx evil@1\n'],
    ['npm install-t <name>', '      - run: npm install-t evil\n'],
    ['npm installTest <name>', '      - run: npm installTest evil\n'],
    ['npm link <name>', '      - run: npm link evil\n'],
    ['npm ln <name>', '      - run: npm ln evil\n'],
    ['bun a', '      - run: bun a evil\n'],
    [
      'a name from command substitution',
      "      - run: npm install $(jq -r '.tools[]' tools.json)\n",
    ],
    ['xargs', '      - run: echo evil | xargs npm i\n'],
    [
      'npm found by command -v',
      '      - run: |\n          "$(command -v npm)" exec -- evil@1\n',
    ],
    ['a quoted ; in a flag', "      - run: npm --heading=';' i evil\n"],
    ['an escaped ;', '      - run: npm --heading=\\; i evil\n'],
    [
      'a line break inside double quotes',
      '      - run: |\n          npm "--heading=a\n          b" i evil\n',
    ],
    ['NPX', '      - run: NPX evil\n'],
    ['Npm i', '      - run: Npm i evil\n'],
    ['npm.CMD', '      - run: npm.CMD i evil\n'],
    ["yarn's entry script", '      - run: node /x/yarn/bin/yarn.js add evil\n'],
    [
      "pnpm's entry script",
      '      - run: node /x/pnpm/bin/pnpm.cjs dlx evil\n',
    ],
    [
      'a yarn release',
      '      - run: node .yarn/releases/yarn-4.5.0.cjs dlx evil\n',
    ],
    ['yarn up <name>', '      - run: yarn up evil\n'],
    ['npm update <name>', '      - run: npm update evil\n'],
    ['yarn upgrade <name>', '      - run: yarn upgrade evil\n'],
    ['npm pack <spec>', '      - run: npm pack github:evil/x\n'],
    ['a jsr: specifier', '      - run: deno run -A jsr:@evil/x\n'],
  ])('finds a loose package run: %s', (_name, body) => {
    expect(loosePackageRuns(steps(body))).not.toEqual([])
  })

  it.each([
    [
      'a tool from the lockfile',
      '      - run: npm ci --ignore-scripts && node_modules/.bin/vsce verify-pat erkos\n',
    ],
    ['npm pack of the package itself', '      - run: npm pack\n'],
    [
      'npm run, install and publish',
      '      - run: |\n          npm install --no-audit\n          npm run package\n          npm publish --access public\n',
    ],
    [
      'a separate command that says init',
      '      - run: npm ci && echo init done\n',
    ],
    [
      'npm install with flags only',
      '      - run: npm install --no-audit --no-fund\n',
    ],
    ['pipx install', '      - run: pipx install semgrep==1.188.0\n'],
  ])('accepts %s', (_name, body) => {
    expect(loosePackageRuns(steps(body))).toEqual([])
  })

  it.each([
    ['in a script', '      - run: npx --yes evil@latest\n'],
    ['quoted', '      - run: go install example.com/x@"latest"\n'],
    ['escaped', '      - run: "go install example.com/x@l\\x61test"\n'],
    [
      'an action input',
      `      - uses: a/b@${SHA} # v1.0.0\n        with:\n          tool: x@latest\n`,
    ],
    [
      'an escaped @latest in an action input',
      `      - uses: a/b@${SHA} # v1.0.0\n        with:\n          tool: "x@l\\x61test"\n`,
    ],
  ])('finds a tool at @latest: %s', (_name, body) => {
    expect(latestTools(steps(body))).not.toEqual([])
  })

  it('accepts @latest in a YAML comment', () => {
    expect(
      latestTools(steps('      # never x@latest here\n      - run: "true"\n')),
    ).toEqual([])
  })

  it.each([
    ['a capitalised step key', '      - Run: echo hi\n'],
    ['a misspelt step key', '      - runs: echo hi\n'],
    ['an unknown job key', '      - run: "true"\n    runs_on: ubuntu-latest\n'],
    [
      'an unknown container key',
      '      - run: "true"\n    container:\n      image: node:26\n      entry: sh\n',
    ],
    [
      'an unknown service key',
      '      - run: "true"\n    services:\n      db:\n        image: postgres\n        cmd: sh\n',
    ],
    [
      'a key in a parallel group',
      '      - parallel:\n          - Uses: evil/act@main\n',
    ],
    [
      'a job defaults.run replaced by an expression',
      '      - run: "true"\n    defaults:\n      run: ${{ fromJSON(inputs.x) }}\n',
    ],
    [
      'an expression as a defaults.run key',
      '      - run: "true"\n    defaults:\n      run:\n        "${{ \'shell\' }}": ${{ inputs.x }}\n',
    ],
    [
      'an unknown defaults.run key',
      '      - run: "true"\n    defaults:\n      run:\n        sh: bash\n',
    ],
    [
      'a step with: replaced by an expression',
      `      - uses: a/b@${SHA} # v1.0.0\n        with: \${{ fromJSON(inputs.x) }}\n`,
    ],
    [
      'an expression as a with: key',
      `      - uses: a/b@${SHA} # v1.0.0\n        with:\n          "\${{ 'script' }}": console.log(1)\n`,
    ],
    [
      'services replaced by an expression',
      '      - run: "true"\n    services: ${{ fromJSON(inputs.s) }}\n',
    ],
    [
      'a step env replaced by an expression',
      '      - run: "true"\n        env: ${{ fromJSON(inputs.e) }}\n',
    ],
    [
      'a job env replaced by an expression',
      '      - run: "true"\n    env: ${{ fromJSON(inputs.e) }}\n',
    ],
    [
      'a container env replaced by an expression',
      '      - run: "true"\n    container:\n      image: node\n      env: ${{ fromJSON(inputs.e) }}\n',
    ],
    [
      'a service env replaced by an expression',
      '      - run: "true"\n    services:\n      db:\n        image: postgres\n        env: ${{ fromJSON(inputs.e) }}\n',
    ],
    [
      'an unknown defaults key',
      '      - run: "true"\n    defaults:\n      shel: bash\n',
    ],
  ])('finds a key the workflow schema does not define: %s', (_name, body) => {
    expect(unknownKeys(steps(body))).not.toEqual([])
  })

  it('finds a workflow-level env replaced by an expression', () => {
    const source =
      'on: push\nenv: ${{ fromJSON(vars.e) }}\n' +
      'jobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - run: "true"\n'
    expect(unknownKeys(source)).not.toEqual([])
  })

  it('finds a workflow-level defaults replaced by an expression', () => {
    const source =
      'on: push\ndefaults: ${{ fromJSON(inputs.d) }}\n' +
      'jobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - run: "true"\n'
    expect(unknownKeys(source)).not.toEqual([])
  })

  it('refuses a duplicate key (the parse fails)', () => {
    expect(() =>
      unknownKeys(steps('      - run: a\n        run: b\n')),
    ).toThrow()
  })

  it('accepts the keys the workflow schema defines', () => {
    const body =
      `      - name: x\n        id: x\n        if: always()\n        uses: a/b@${SHA} # v1.0.0\n` +
      '        with:\n          a: 1\n        env:\n          A: 1\n' +
      '        continue-on-error: true\n        timeout-minutes: 5\n' +
      '      - run: "true"\n        shell: bash\n        working-directory: x\n        background: true\n' +
      '      - wait: x\n      - wait-all:\n      - cancel: x\n' +
      '      - parallel:\n          - run: "true"\n' +
      '    container:\n      image: node:26\n      options: --cpus 1\n' +
      '    services:\n      db:\n        image: postgres\n        command: postgres\n' +
      '    defaults:\n      run:\n        shell: bash\n        working-directory: x\n'
    expect(unknownKeys(steps(body))).toEqual([])
  })

  it.each([
    ['a lone CR', '\r'],
    ['NEL', '\u0085'],
    ['the line separator', '\u2028'],
    ['the paragraph separator', '\u2029'],
    ['a right-to-left override', '\u202E'],
    ['a left-to-right isolate', '\u2066'],
    ['a form feed', '\f'],
    ['a vertical tab', '\v'],
    ['NUL', '\x00'],
    ['a zero-width space', '\u200B'],
    ['a right-to-left mark', '\u200F'],
    ['the Arabic letter mark', '\u061C'],
    ['a word joiner', '\u2060'],
    ['a byte order mark', '\uFEFF'],
    ['ESC', '\x1B'],
    ['a soft hyphen', '\u00AD'],
    ['the Mongolian vowel separator', '\u180E'],
    ['inhibit symmetric swapping', '\u206A'],
    ['an interlinear annotation anchor', '\uFFF9'],
    ['a tag character', '\u{E0041}'],
    ['a variation selector', '\uFE0F'],
    ['the combining grapheme joiner', '\u034F'],
    ['the Hangul filler', '\u3164'],
    ['a Mongolian free variation selector', '\u180B'],
    ['a Khmer inherent vowel', '\u17B4'],
  ])('finds a hidden character: %s', (_name, c) => {
    expect(HIDDEN_CHARACTERS.test(`      # note${c}      - run: x\n`)).toBe(
      true,
    )
  })

  it('finds a hidden character a YAML escape writes into a parsed string', () => {
    expect(
      hiddenCharacters(steps('      - run: "echo ok\\nn\\0px evil"\n')),
    ).not.toEqual([])
  })

  it('finds a hidden character a YAML escape writes into a key', () => {
    expect(
      hiddenCharacters(
        steps('      - run: "true"\n        env:\n          "A\\u200bB": x\n'),
      ),
    ).not.toEqual([])
  })

  it.each([
    ['a lone CR', '\r'],
    ['NEL', '\u0085'],
  ])('finds %s that hides a line from the parse', (_name, c) => {
    const source = steps(
      `      # note${c}      - run: npx evil@1\n      - run: "true"\n`,
    )
    expect(hiddenCharacters(source)).not.toEqual([])
  })

  it.each([
    ['none', '', ''],
    ['write-all', 'permissions: write-all\n', ''],
    ['read-all', 'permissions: read-all\n', ''],
    ['an expression', 'permissions: ${{ fromJSON(vars.p) }}\n', ''],
    [
      'permissions on the job only',
      '',
      '    permissions:\n      contents: read\n',
    ],
  ])(
    'finds a workflow without a top-level permissions mapping: %s',
    (_name, top, job) => {
      const source =
        `on: push\n${top}jobs:\n  j:\n    runs-on: ubuntu-latest\n${job}` +
        '    steps:\n      - run: "true"\n'
      expect(missingPermissions(source)).not.toEqual([])
    },
  )

  it('accepts a top-level permissions mapping', () => {
    const source =
      'on: push\npermissions:\n  contents: read\n' +
      'jobs:\n  j:\n    runs-on: ubuntu-latest\n    steps:\n      - run: "true"\n'
    expect(missingPermissions(source)).toEqual([])
  })

  it('accepts LF and CRLF line ends', () => {
    expect(HIDDEN_CHARACTERS.test('a: 1\nb: 2\r\nc: 3\n')).toBe(false)
  })

  it.each([
    ['no with:', `      - uses: actions/checkout@${SHA} # v7.0.1\n`],
    [
      'persist-credentials: true',
      `      - uses: actions/checkout@${SHA} # v7.0.1\n        with:\n          persist-credentials: true\n`,
    ],
    [
      'another input only',
      `      - uses: actions/checkout@${SHA} # v7.0.1\n        with:\n          fetch-depth: 0\n`,
    ],
    [
      'the owner in capitals',
      `      - uses: Actions/Checkout@${SHA} # v7.0.1\n`,
    ],
  ])('finds a checkout that leaves the token behind: %s', (_name, body) => {
    expect(credentialedCheckouts(steps(body))).not.toEqual([])
  })

  it.each([
    ['false', 'false'],
    ["'false'", "'false'"],
  ])('accepts a checkout with persist-credentials: %s', (_name, value) => {
    const body =
      `      - uses: actions/checkout@${SHA} # v7.0.1\n` +
      `        with:\n          persist-credentials: ${value}\n` +
      `      - uses: actions/setup-node@${SHA} # v7.2.0\n`
    expect(credentialedCheckouts(steps(body))).toEqual([])
  })

  it.each([
    ['one line', '      - run: gh release upload v1 a.vsix\n'],
    [
      'the second command of a line',
      '      - run: gh release upload v1 a --repo o/r || gh release create v1 a\n',
    ],
    [
      'a later line of a block',
      '      - run: |\n          echo start\n          gh release create v1\n',
    ],
    ['inside $(…)', '      - run: echo "$(gh api repos/x)"\n'],
    [
      'after if and then',
      '      - run: if gh release view v1 -R o/r; then gh release upload v1 a; fi\n',
    ],
    [
      'after a variable',
      '      - run: GH_PROMPT_DISABLED=1 gh release upload v1 a\n',
    ],
    [
      'in a loop',
      '      - run: for f in a b; do gh release upload v1 "$f"; done\n',
    ],
    ['after sudo -E', '      - run: sudo -E gh release upload v1 a\n'],
    ['after &', '      - run: true & gh release upload v1 a\n'],
    ['by path', '      - run: /usr/bin/gh release upload v1 a\n'],
    ['quoted', '      - run: \'"gh" release upload v1 a\'\n'],
    [
      'an empty GH_REPO',
      "      - run: gh release create v1\n        env:\n          GH_REPO: ''\n",
    ],
  ])(
    'finds a gh command that does not name its repository: %s',
    (_name, body) => {
      expect(ghWithoutRepo(steps(body))).not.toEqual([])
    },
  )

  it.each([
    [
      'GH_REPO on the step',
      '      - run: gh release create v1\n        env:\n          GH_REPO: ${{ github.repository }}\n',
    ],
    ['--repo', '      - run: gh release download v1 --repo o/r\n'],
    ['--repo=', '      - run: gh release download v1 --repo=o/r\n'],
    ['-R', '      - run: gh release download v1 -R o/r\n'],
    [
      '--repo on a continuation line',
      '      - run: |\n          gh release download v1 \\\n            --repo o/r\n',
    ],
    [
      'a shell comment',
      '      - run: |\n          # gh run rerun 1\n          true\n',
    ],
    ['another word ending in gh', '      - run: echo high\n'],
    ['a name that starts with gh-', '      - run: ./gh-pages.sh deploy\n'],
    [
      '--repo after 2>&1',
      '      - run: gh release download v1 2>&1 --repo o/r\n',
    ],
  ])('accepts: %s', (_name, body) => {
    expect(ghWithoutRepo(steps(body))).toEqual([])
  })

  it('accepts GH_REPO on the job or the workflow', () => {
    const run = '    steps:\n      - run: gh release create v1\n'
    const job =
      'on: push\njobs:\n  j:\n    runs-on: ubuntu-latest\n' +
      '    env:\n      GH_REPO: o/r\n' +
      run
    const top =
      'on: push\nenv:\n  GH_REPO: o/r\njobs:\n  j:\n    runs-on: ubuntu-latest\n' +
      run
    expect(ghWithoutRepo(job)).toEqual([])
    expect(ghWithoutRepo(top)).toEqual([])
  })

  const job = (head: string, run = 'echo hi') =>
    `on: push\npermissions:\n  contents: read\njobs:\n  j:\n    runs-on: ubuntu-latest\n${head}    steps:\n      - run: ${run}\n`
  const TOKEN = '    env:\n      T: ${{ secrets.VSCE_PAT }}\n'

  it.each([
    [
      'two secrets',
      '    env:\n      A: ${{ secrets.VSCE_PAT }}\n      B: ${{ secrets.OVSX_PAT }}\n',
    ],
    [
      'a secret and a write token',
      `    permissions:\n      contents: write\n${TOKEN}`,
    ],
    [
      'two write permissions',
      '    permissions:\n      contents: write\n      id-token: write\n',
    ],
    ['write-all', '    permissions: write-all\n'],
    ['every secret', '    env:\n      T: ${{ toJSON(secrets) }}\n'],
    [
      'every secret, after a quoted }}',
      "    env:\n      T: ${{ format('}}{0}', toJSON(secrets)) }}\n",
    ],
    [
      'a secret picked by a matrix',
      '    env:\n      T: ${{ secrets[matrix.token] }}\n',
    ],
  ])('finds a job holding more than one credential: %s', (_name, head) => {
    expect(sharedCredentials(job(head))).not.toEqual([])
  })

  it.each([
    ['none', ''],
    ['one secret', TOKEN],
    [
      'one write permission and the token it belongs to',
      '    permissions:\n      contents: write\n    env:\n      GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}\n',
    ],
  ])('accepts a job holding %s', (_name, head) => {
    expect(sharedCredentials(job(head))).toEqual([])
  })

  it.each([
    ['no environment', ''],
    ['another environment', '    environment: extension-store\n'],
    ['an empty environment', "    environment: ''\n"],
  ])('finds a secret used with %s', (_name, head) => {
    expect(secretsOutsideEnvironment(job(`${head}${TOKEN}`))).not.toEqual([])
  })

  it.each([
    [
      `a secret in ${STORES_ENVIRONMENT}`,
      `    environment: extension-stores\n${TOKEN}`,
    ],
    [
      'the environment as a mapping',
      `    environment:\n      name: extension-stores\n${TOKEN}`,
    ],
    ['prose about secrets', '    name: scan for secrets (no secrets. Done)\n'],
  ])('accepts %s', (_name, head) => {
    expect(secretsOutsideEnvironment(job(head))).toEqual([])
  })

  it.each([
    'npm install --no-audit',
    'npm ci',
    'npm ci --no-audit',
    'npm run publish',
    'npm test',
    'npm publish --access public',
    'npm publish ./dir --ignore-scripts',
    'npm publish ./npm/erkos-pluvian-1.0.0.tgz --ignore-scripts --access public',
    'node scripts/package.mjs',
    'echo hi && npm run build',
    'npx --yes ovsx@1.4.0 publish',
    'node_modules/.bin/esbuild src/extension.ts',
    'node_modules/.bin/vsce package',
    'node_modules/.bin/vsce publish minor',
    'node_modules/.bin/vsce publish --oidc',
    // Without --oidcAudience the store picks the address GitHub signs for.
    'node_modules/.bin/ovsx publish --trusted-publishing a.vsix',
    'node_modules/.bin/ovsx publish --trusted-publishing --oidcAudience marketplace.visualstudio.com a.vsix',
    'node_modules/.bin/ovsx publish --skip-duplicate',
    'node_modules/.bin/ovsx publish "$(npm run -s package)"',
    'npm ci --ignore-scripts --no-ignore-scripts',
    'bash scripts/release.sh',
    'pipx install semgrep',
    "|\n          # don't repackage here\n          npm run build\n          echo 'done'",
  ])('finds package code beside a credential: %s', (run) => {
    expect(packageCodeBesideCredentials(job(TOKEN, run))).not.toEqual([])
    expect(packageCodeBesideCredentials(job('', run))).toEqual([])
  })

  it.each([
    'npm ci --ignore-scripts --no-audit --no-fund',
    'npm ci --no-audit --ignore-scripts',
    'npm publish --ignore-scripts --access public --provenance',
    'npm publish --access public --ignore-scripts',
    'node_modules/.bin/vsce publish --packagePath a.vsix',
    'node_modules/.bin/vsce publish --oidc --packagePath "a.vsix" --skip-duplicate',
    'node_modules/.bin/ovsx publish --trusted-publishing --oidcAudience https://open-vsx.org "a.vsix" --skip-duplicate',
    'node_modules/.bin/ovsx verify-pat erkos',
    'gh release upload v1 a.vsix --repo o/r',
    'cp ../../README.md README.md',
    '|\n          # npm run package ran before this\n          echo hi',
  ])('accepts beside a credential: %s', (run) => {
    expect(packageCodeBesideCredentials(job(TOKEN, run))).toEqual([])
  })
})

describe('GitHub workflows', () => {
  const files = fs.readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f))
  const source = (file: string) =>
    fs.readFileSync(path.join(WORKFLOWS, file), 'utf8')

  it('has workflows to check', () => {
    expect(files.length).toBeGreaterThan(0)
  })

  it.each(files)(
    '%s has no hidden or invisible character (every check, and every reader, must see the same text)',
    (file) => {
      expect(hiddenCharacters(source(file)), file).toEqual([])
    },
  )

  it.each(files)(
    '%s runs no tool at @latest (an unpinned tool changes under a pipeline that holds publish tokens)',
    (file) => {
      expect(latestTools(source(file)), file).toEqual([])
    },
  )

  it.each(files)(
    '%s uses only keys the workflow schema defines (a key the checks do not know, they cannot look inside)',
    (file) => {
      expect(unknownKeys(source(file)), file).toEqual([])
    },
  )

  it.each(files)(
    '%s uses no local action (the checks do not read an action.yml; extend them before adding one)',
    (file) => {
      expect(localActions(source(file)), file).toEqual([])
    },
  )

  it.each(files)(
    '%s pins every action to a commit SHA (a tag can be moved to other code)',
    (file) => {
      expect(unpinnedUses(source(file)), file).toEqual([])
    },
  )

  it.each(files)(
    '%s writes each pinned SHA with its version in a comment (the form Renovate keeps up to date)',
    (file) => {
      expect(uncommentedPins(source(file)), file).toEqual([])
    },
  )

  it.each(files)(
    '%s fetches no package tool by name (npx, npm exec, npm install <name>): tools come from a lockfile',
    (file) => {
      expect(loosePackageRuns(source(file)), file).toEqual([])
    },
  )

  it.each(files)(
    '%s sets a top-level permissions mapping (a job that sets none gets the repository default otherwise)',
    (file) => {
      expect(missingPermissions(source(file)), file).toEqual([])
    },
  )

  it.each(files)(
    '%s checks out with persist-credentials: false (later steps cannot read the token)',
    (file) => {
      expect(credentialedCheckouts(source(file)), file).toEqual([])
    },
  )

  it.each(files)(
    '%s names the repository for every gh command (GH_REPO or --repo, not the git remote)',
    (file) => {
      expect(ghWithoutRepo(source(file)), file).toEqual([])
    },
  )

  it.each(files)(
    '%s gives a job one publish credential at most (code run with one could read the other)',
    (file) => {
      expect(sharedCredentials(source(file)), file).toEqual([])
    },
  )

  it.each(files)(
    `%s takes secrets only in a job with the environment ${STORES_ENVIRONMENT}`,
    (file) => {
      expect(secretsOutsideEnvironment(source(file)), file).toEqual([])
    },
  )

  it.each(files)(
    '%s runs no package code in a job that holds a publish credential',
    (file) => {
      expect(packageCodeBesideCredentials(source(file)), file).toEqual([])
    },
  )

  it.each(files)(
    '%s puts no ${{ … }} expression into script text (pass values through env: and quote the variable)',
    (file) => {
      expect(injectionPoints(source(file)), file).toEqual([])
    },
  )
})

// release.yml runs only on a tag, and a tag publishes for good, so a mistake in
// it first shows when it is too late. Each job that holds a credential is
// therefore compared whole with the copy reviewed here (the Actions' commits
// aside, which Renovate bumps): changing one means changing both.
const PUBLISH_JOBS = `
publish:
  needs: [gate, build-cli]
  runs-on: ubuntu-latest
  environment: npm
  permissions: { contents: read, id-token: write }
  defaults: { run: { working-directory: packages/cli } }
  steps:
    - uses: actions/checkout
      with: { persist-credentials: false }
    - uses: actions/setup-node
      with: { node-version: '26', registry-url: 'https://registry.npmjs.org' }
    - uses: actions/download-artifact
      with:
        artifact-ids: \${{ needs.build-cli.outputs.artifact-id }}
        merge-multiple: true
        path: packages/cli/dist
    - run: cp ../../README.md README.md
    - run: npm publish --ignore-scripts --access public --provenance

publish-marketplace:
  needs: [gate, build-extension]
  runs-on: ubuntu-latest
  environment: extension-stores
  permissions: { contents: read, id-token: write }
  defaults: { run: { working-directory: packages/vscode } }
  steps:
    - uses: actions/checkout
      with: { persist-credentials: false }
    - uses: actions/setup-node
      with: { node-version: '26' }
    - run: npm ci --ignore-scripts --no-audit --no-fund
    - uses: actions/download-artifact
      with:
        artifact-ids: \${{ needs.build-extension.outputs.artifact-id }}
        merge-multiple: true
        path: packages/vscode/vsix
    - name: Publish to the Marketplace
      run: node_modules/.bin/vsce publish --oidc --packagePath "vsix/pluvian-\${GITHUB_REF_NAME#v}.vsix" --skip-duplicate

publish-open-vsx:
  needs: [gate, build-extension]
  runs-on: ubuntu-latest
  environment: extension-stores
  permissions: { contents: read, id-token: write }
  defaults: { run: { working-directory: packages/vscode } }
  steps:
    - uses: actions/checkout
      with: { persist-credentials: false }
    - uses: actions/setup-node
      with: { node-version: '26' }
    - run: npm ci --ignore-scripts --no-audit --no-fund
    - uses: actions/download-artifact
      with:
        artifact-ids: \${{ needs.build-extension.outputs.artifact-id }}
        merge-multiple: true
        path: packages/vscode/vsix
    - name: Publish to Open VSX
      run: node_modules/.bin/ovsx publish --trusted-publishing --oidcAudience https://open-vsx.org "vsix/pluvian-\${GITHUB_REF_NAME#v}.vsix" --skip-duplicate

github-release:
  needs: [gate, build-extension, publish-marketplace, publish-open-vsx]
  runs-on: ubuntu-latest
  permissions: { contents: write }
  steps:
    - uses: actions/download-artifact
      with:
        artifact-ids: \${{ needs.build-extension.outputs.artifact-id }}
        merge-multiple: true
        path: vsix
    - name: Attach VSIX to the GitHub release
      run: |
        vsix="vsix/pluvian-\${GITHUB_REF_NAME#v}.vsix"
        gh release upload "$GITHUB_REF_NAME" "$vsix" --clobber ||
          gh release create "$GITHUB_REF_NAME" --generate-notes "$vsix"
      env:
        GH_TOKEN: \${{ github.token }}
        GH_REPO: \${{ github.repository }}
`

describe('the release', () => {
  const read = (file: string) =>
    parse(fs.readFileSync(path.join(WORKFLOWS, file), 'utf8'))
  const release = read('release.yml')
  const jobs = record(record(release).jobs)
  const stepsOf = (id: string) => list(record(jobs[id]).steps).map(record)
  const uses = (step: Record<string, unknown>, action: string) =>
    String(step.uses ?? '').startsWith(`actions/${action}@`)
  const reviewed = record(parse(PUBLISH_JOBS))

  it('holds credentials in the four reviewed jobs only', () => {
    const holding = Object.keys(jobs).filter(
      (id) => credentials(release, jobs[id]).length > 0,
    )
    expect(holding).toEqual(Object.keys(reviewed))
  })

  it.each(Object.keys(reviewed))('%s is the job that was reviewed', (id) => {
    const steps = stepsOf(id).map((step) =>
      step.uses === undefined
        ? step
        : { ...step, uses: String(step.uses).replace(/@.*$/, '') },
    )
    expect({ ...record(jobs[id]), steps }).toEqual(reviewed[id])
  })

  // A job with `id-token: write` can ask GitHub for a statement addressed to
  // any service, and npm and both stores trust this workflow file. Of what they
  // check in it, only the environment differs between the jobs.
  it('signs in to npm from an environment no other job has', () => {
    const environments = Object.entries(jobs).flatMap(([id, job]) => {
      const { environment } = record(job)
      return environment === undefined ? [] : [[id, environment]]
    })
    expect(Object.fromEntries(environments)).toEqual({
      publish: 'npm',
      'publish-marketplace': 'extension-stores',
      'publish-open-vsx': 'extension-stores',
    })
  })

  it('names no stored secret', () => {
    for (const [id, job] of Object.entries(jobs)) {
      expect(secretsOf(release, job), id).toEqual([])
    }
  })

  // Skipped or tolerated failures: `if: always()` runs a job after a failed
  // gate, `continue-on-error` lets the gate pass one.
  it('sets no condition and tolerates no failure', () => {
    // Nothing else at the top: `env` or `defaults` there would reach the jobs.
    expect({ ...record(release), jobs: undefined }).toEqual({
      name: 'release',
      on: { push: { tags: ['v*'] } },
      permissions: { contents: 'read' },
    })
    for (const [id, job] of Object.entries(jobs)) {
      for (const part of [record(job), ...stepsOf(id)]) {
        expect(part, id).not.toHaveProperty('if')
        expect(part, id).not.toHaveProperty('continue-on-error')
      }
    }
  })

  it("runs ci.yml's test job in the gate, the corpus aside", () => {
    const runs = (job: unknown) =>
      steps({ jobs: { job } }).flatMap(({ step }) => step.run ?? [])
    const ci = record(record(read('ci.yml')).jobs).test
    expect(runs(jobs.gate).slice(1)).toEqual(
      runs(ci).filter((run) => run !== 'npm run test:corpus'),
    )
  })

  // npm takes the registry, a proxy and a CA from these before it signs in.
  it('signs in with no npm setting but the access in publishConfig', () => {
    // lstat, not exists: a link into dist/ dangles until the release fills it.
    for (const name of ['cli', 'vscode']) {
      const npmrc = path.join(REPO_ROOT, 'packages', name, '.npmrc')
      expect(
        fs.lstatSync(npmrc, { throwIfNoEntry: false }),
        npmrc,
      ).toBeUndefined()
    }
    const { publishConfig } = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, 'packages', 'cli', 'package.json'),
        'utf8',
      ),
    ) as { publishConfig: unknown }
    expect(publishConfig).toEqual({ access: 'public' })
  })

  // The step is bash, as on the runner; a Windows checkout may not have it.
  it.skipIf(process.platform === 'win32').each([
    ['both packages', 'v1.2.3', '1.2.3', '1.2.3', 0],
    ['neither package', 'v1.2.4', '1.2.3', '1.2.3', 1],
    ['the cli only', 'v1.2.3', '1.2.3', '1.2.2', 1],
    ['the extension only', 'v1.2.3', '1.2.2', '1.2.3', 1],
  ])(
    'the gate first compares the tag with the packages: %s at its version',
    (_name, tag, cli, vscode, status) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-gate-'))
      try {
        for (const [name, version] of Object.entries({ cli, vscode })) {
          fs.mkdirSync(path.join(root, name))
          fs.writeFileSync(
            path.join(root, name, 'package.json'),
            JSON.stringify({ version }),
          )
        }
        const check = String(stepsOf('gate').find((step) => step.run)?.run)
        const run = spawnSync('bash', ['-e', '-c', check], {
          cwd: path.join(root, 'cli'),
          env: { ...process.env, GITHUB_REF_NAME: tag },
        })
        expect(run.status).toBe(status)
      } finally {
        fs.rmSync(root, { recursive: true, force: true })
      }
    },
  )

  it.each([
    ['build-cli', 'packages/cli/dist'],
    ['build-extension', 'packages/vscode/pluvian-*.vsix'],
  ])('%s hands over %s, by artifact ID', (id, uploaded) => {
    const upload = stepsOf(id).at(-1) ?? {}
    expect(uses(upload, 'upload-artifact')).toBe(true)
    expect(record(upload.with)).toMatchObject({
      path: uploaded,
      'if-no-files-found': 'error',
    })
    expect(record(jobs[id]).outputs).toEqual({
      'artifact-id': `\${{ steps.${String(upload.id)}.outputs.artifact-id }}`,
    })
  })

  it('uploads the VSIX the smoke test ran on (packaged before it, uploaded after)', () => {
    const order = stepsOf('build-extension').flatMap((step) =>
      uses(step, 'upload-artifact')
        ? ['upload']
        : (String(step.run ?? '').match(/npm run (?:package|smoke)\b/g) ?? []),
    )
    expect(order).toEqual(['npm run package', 'npm run smoke', 'upload'])
  })

  it('installs the publish tools as CI does on every PR', () => {
    const installs = (workflow: unknown) =>
      steps(workflow)
        .map(({ step }) => step)
        .filter((step) => /^npm ci\b/.test(String(step.run ?? '')))
    const ci = installs(read('ci.yml')).map((step) => step.run)
    const used = fs
      .readdirSync(WORKFLOWS)
      .filter((file) => file !== 'ci.yml')
      .flatMap((file) => installs(read(file)))
    expect(used.length).toBeGreaterThan(0)
    for (const step of used) {
      expect(ci).toContain(step.run)
    }
  })

  it('pins the publish tools exactly', () => {
    const { devDependencies } = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, 'packages', 'vscode', 'package.json'),
        'utf8',
      ),
    ) as { devDependencies: Record<string, string> }
    for (const tool of ['@vscode/vsce', 'ovsx']) {
      expect(devDependencies[tool], tool).toMatch(/^\d+\.\d+\.\d+$/)
    }
  })
})

// The core gate principle (doc 07): CI's `semgrep` job runs the security-scan
// subagent's command, so local and CI never disagree, and that command reads
// the workflows with `p/github-actions` (DECISIONS 2026-12-09 — ci,
// permissions + Semgrep for workflows).
describe("CI's semgrep job", () => {
  // A continuation joins its lines; any other line break stays, so a lost
  // backslash (two commands where there was one) is a difference.
  const normalize = (command: string) =>
    command
      .replace(/\\\r?\n/g, ' ')
      .replace(/[ \t]*\r?\n[ \t]*/g, '\n')
      .replace(/[ \t]+/g, ' ')
      .trim()
  const ci = (() => {
    const workflow = parse(
      fs.readFileSync(path.join(WORKFLOWS, 'ci.yml'), 'utf8'),
    )
    const job = record(record(record(workflow).jobs).semgrep)
    const run = list(job.steps)
      .map((step) => record(step).run)
      .find((r) => typeof r === 'string' && r.includes('semgrep scan'))
    return typeof run === 'string' ? normalize(run) : undefined
  })()
  const agent = (() => {
    const md = fs.readFileSync(
      path.join(REPO_ROOT, '.claude', 'agents', 'security-scan.md'),
      'utf8',
    )
    const block = [...md.matchAll(/```bash\r?\n([\s\S]*?)```/g)]
      .map((m) => m[1] ?? '')
      .find((b) => b.includes('semgrep scan'))
    return block === undefined ? undefined : normalize(block)
  })()

  it("runs the security-scan subagent's command", () => {
    expect(ci).toBeDefined()
    expect(ci).toBe(agent)
  })

  it('runs p/github-actions over the workflows', () => {
    expect(ci).toMatch(/(?:^|\s)--config p\/github-actions(?:\s|$)/)
    expect(ci?.split(/\s/)).toContain('.github/workflows')
  })

  // What ships (src, bin), the dev scripts, which run git and npm, and the
  // files at a package's root, which run in CI (esbuild.js builds what the
  // release publishes).
  it("scans each package's src, bin and scripts directories and the code at its root", () => {
    const packages = path.join(REPO_ROOT, 'packages')
    const dirs = fs
      .readdirSync(packages, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .flatMap(({ name }) =>
        ['src', 'bin', 'scripts'].map((dir) => `packages/${name}/${dir}`),
      )
      .filter((dir) => fs.existsSync(path.join(REPO_ROOT, dir)))
    const rootFiles = execFileSync(
      'git',
      ['ls-files', '-z', '--', 'packages/*/*'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    )
      .split('\0')
      .filter((file) => /^packages\/[^/]+\/[^/]+\.[cm]?[jt]s$/.test(file))
    const targets = [...dirs, ...rootFiles]
    expect(targets).toEqual(
      expect.arrayContaining([
        'packages/cli/bin',
        'packages/cli/scripts',
        'packages/vscode/scripts',
        'packages/vscode/esbuild.js',
      ]),
    )
    const scanned = ci?.split(/\s/) ?? []
    expect(targets.filter((target) => !scanned.includes(target))).toEqual([])
  })
})

// The CI examples users copy: the tutorial and the how-tos under docs/user,
// and the reference templates in src/templates/ci-templates.ts. They pin each
// action as the workflows do, at the commit the workflows use, where
// renovate.json's manager for them finds it, and run the Node version CI
// tests on (DECISIONS 2026-12-09 — ci templates).
describe('CI examples users copy', () => {
  const markdown = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const at = path.join(dir, entry.name)
      if (entry.isDirectory()) return markdown(at)
      return entry.name.endsWith('.md') ? [at] : []
    })
  const examples = [
    path.join(
      REPO_ROOT,
      'packages',
      'cli',
      'src',
      'templates',
      'ci-templates.ts',
    ),
    ...markdown(path.join(REPO_ROOT, 'docs', 'user')),
  ].map((file) => ({
    file: path.relative(REPO_ROOT, file).split(path.sep).join('/'),
    text: fs.readFileSync(file, 'utf8'),
  }))
  // A `uses:` line, in a YAML comment too (a step the user uncomments).
  const USES = /^[ \t]*(?:#[ \t]*)?(?:-[ \t]+)?uses:[ \t]*(\S+)(.*)$/gm
  const pins = examples.flatMap(({ file, text }) =>
    [...text.matchAll(USES)].map((m) => ({
      file,
      uses: m[1] ?? '',
      rest: m[2] ?? '',
    })),
  )

  // What the workflows pin, by owner/repo: `<sha> # vX.Y.Z`.
  const vetted = new Map<string, Set<string>>()
  for (const file of fs.readdirSync(WORKFLOWS)) {
    if (!/\.ya?ml$/.test(file)) continue
    const text = fs.readFileSync(path.join(WORKFLOWS, file), 'utf8')
    for (const m of text.matchAll(
      /uses:\s*([\w.-]+\/[\w.-]+)(?:\/[\w./-]+)?@([0-9a-f]{40})\s+#\s*(v\d+\.\d+\.\d+)/g,
    )) {
      const repo = m[1] ?? ''
      vetted.set(repo, (vetted.get(repo) ?? new Set()).add(`${m[2]} # ${m[3]}`))
    }
  }

  it('finds the examples the tutorial and the SARIF how-to show', () => {
    const files = new Set(pins.map((p) => p.file))
    expect(files).toContain('packages/cli/src/templates/ci-templates.ts')
    expect(files).toContain('docs/user/tutorial.md')
    expect(files).toContain('docs/user/how-to/read-the-output.md')
  })

  it('pins every action to a commit SHA with its version in a comment', () => {
    const loose = pins.filter(
      ({ uses, rest }) =>
        !PINNED_USES.test(uses) || !/^\s+#\s*v\d+\.\d+\.\d+\s*$/.test(rest),
    )
    expect(loose).toEqual([])
  })

  it('pins each action at the commit and version the workflows use', () => {
    const differing = pins.filter(({ uses, rest }) => {
      const [repo = '', sha = ''] = uses.split('@')
      const ownerRepo = repo.split('/').slice(0, 2).join('/')
      const version = /v\d+\.\d+\.\d+/.exec(rest)?.[0] ?? ''
      return !vetted.get(ownerRepo)?.has(`${sha} # ${version}`)
    })
    expect(differing).toEqual([])
  })

  it("writes every pin where renovate.json's manager for them finds it (so it is bumped)", () => {
    const config = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, 'renovate.json'), 'utf8'),
    ) as {
      customManagers?: {
        managerFilePatterns?: string[]
        matchStrings?: string[]
        datasourceTemplate?: string
      }[]
    }
    const managers = (config.customManagers ?? []).filter(
      (m) => m.datasourceTemplate === 'github-tags',
    )
    expect(managers.length).toBeGreaterThan(0)
    // What Renovate would read from each file: the repository, commit and
    // version it captures, so a manager that matches a pin's line but not
    // its SHA (and would leave it behind on a bump) is a failure too.
    const captured = (file: string, text: string) =>
      managers
        .filter((m) =>
          (m.managerFilePatterns ?? []).some((p) =>
            new RegExp(p.slice(1, -1)).test(file),
          ),
        )
        .flatMap((m) => m.matchStrings ?? [])
        .flatMap((s) => [...text.matchAll(new RegExp(s, 'g'))])
        .map(
          ({ groups }) =>
            `${groups?.depName ?? ''}@${groups?.currentDigest ?? ''} # ${groups?.currentValue ?? ''}`,
        )
    const mismatched = examples.flatMap(({ file, text }) => {
      const tracked = captured(file, text)
      const untracked = pins
        .filter((p) => p.file === file)
        .map(({ uses, rest }) => {
          const [repo = '', sha = ''] = uses.split('@')
          const version = /v\d+\.\d+\.\d+/.exec(rest)?.[0] ?? ''
          return `${repo.split('/').slice(0, 2).join('/')}@${sha} # ${version}`
        })
        .filter((pin) => {
          const i = tracked.indexOf(pin)
          if (i !== -1) tracked.splice(i, 1)
          return i === -1
        })
      // Left over: a match that is no pin the checks read.
      return untracked.length + tracked.length === 0
        ? []
        : [{ file, untracked, extra: tracked }]
    })
    expect(mismatched).toEqual([])
  })

  it('runs the Node version CI tests on', () => {
    const ci = parse(fs.readFileSync(path.join(WORKFLOWS, 'ci.yml'), 'utf8'))
    const tested = new Set(
      jobsOf(ci).flatMap(([, job]) =>
        list(record(job).steps)
          .map((step) => record(record(step).with)['node-version'])
          .filter((v) => v !== undefined)
          .map(String),
      ),
    )
    expect(tested.size).toBe(1)
    const versions = examples.flatMap(({ file, text }) =>
      [
        ...text.matchAll(
          /node-version:\s*['"]?([^\s'"},]+)|(?:image|name):\s*['"]?(?:[\w.-]+\/)*node:([^\s'"},]+)/g,
        ),
      ].map((m) => ({ file, version: m[1] ?? m[2] ?? '' })),
    )
    expect(versions.map((v) => v.file)).toContain('docs/user/tutorial.md')
    expect(versions.filter((v) => !tested.has(v.version))).toEqual([])
  })

  // The GitHub Actions workflows among the examples: the template, and each
  // ```yaml block under docs/user with `jobs:` and `runs-on:` (the GitLab
  // examples have neither).
  const actionsWorkflows = [
    {
      file: 'packages/cli/src/templates/ci-templates.ts',
      yaml: GITHUB_ACTIONS,
    },
    ...examples
      .filter(({ file }) => file.endsWith('.md'))
      .flatMap(({ file, text }) =>
        [...text.matchAll(/```ya?ml\r?\n([\s\S]*?)```/g)]
          .map((m) => m[1] ?? '')
          .filter((yaml) => /^jobs:/m.test(yaml) && /runs-on:/.test(yaml))
          .map((yaml) => ({ file, yaml })),
      ),
  ]
  const uploadsSarif = (workflow: unknown) =>
    jobsOf(workflow).some(([, job]) =>
      list(record(job).steps).some((step) =>
        String(record(step).uses ?? '').includes('/upload-sarif@'),
      ),
    )

  it('finds the GitHub Actions examples', () => {
    const files = actionsWorkflows.map(({ file }) => file)
    expect(jobsOf(parse(GITHUB_ACTIONS)).length).toBeGreaterThan(0)
    expect(files).toContain('docs/user/tutorial.md')
    expect(files).toContain('docs/user/how-to/read-the-output.md')
    expect(actionsWorkflows.some(({ yaml }) => uploadsSarif(parse(yaml)))).toBe(
      true,
    )
    // A `runs-on:` outside the blocks read above (an unlabelled or indented
    // fence) would be an example the checks below never see.
    const runsOn = (text: string) => text.match(/^\s*runs-on:/gm)?.length ?? 0
    const unread = examples
      .filter(({ file }) => file.endsWith('.md'))
      .map(({ file, text }) => ({
        file,
        inText: runsOn(text),
        read: actionsWorkflows
          .filter((w) => w.file === file)
          .reduce((n, { yaml }) => n + runsOn(yaml), 0),
      }))
      .filter(({ inText, read }) => inText !== read)
    expect(unread).toEqual([])
  })

  // contents: read for the checkout; a SARIF upload adds security-events:
  // write and, as codeql-action reads the workflow run to name the analysis,
  // actions: read (both needed in a private or internal repository).
  it('gives each GitHub Actions example a read-only token, writing only the SARIF it uploads', () => {
    const wrong = actionsWorkflows.flatMap(({ file, yaml }) => {
      const workflow = parse(yaml)
      const granted = record(record(workflow).permissions)
      const wanted: Record<string, string> = uploadsSarif(workflow)
        ? { actions: 'read', contents: 'read', 'security-events': 'write' }
        : { contents: 'read' }
      const same =
        JSON.stringify(Object.entries(granted).sort()) ===
        JSON.stringify(Object.entries(wanted).sort())
      return same ? [] : [{ file, granted, wanted }]
    })
    expect(wrong).toEqual([])
  })

  it('checks out with persist-credentials: false in each GitHub Actions example', () => {
    const left = actionsWorkflows.flatMap(({ file, yaml }) =>
      credentialedCheckouts(yaml).map((finding) => ({ file, ...finding })),
    )
    // Parsed steps, so a commented-out checkout does not count.
    const withoutCheckout = actionsWorkflows
      .filter(({ yaml }) => !steps(parse(yaml)).some(isCheckout))
      .map(({ file }) => file)
    expect(withoutCheckout).toEqual([])
    expect(left).toEqual([])
  })

  // A job-level block replaces the top-level one for that job, so the check
  // above would not see what the job is granted.
  it('sets no job-level permissions in a GitHub Actions example', () => {
    const jobLevel = actionsWorkflows.flatMap(({ file, yaml }) =>
      jobsOf(parse(yaml))
        .filter(([, job]) => 'permissions' in record(job))
        .map(([name]) => ({ file, job: name })),
    )
    expect(jobLevel).toEqual([])
  })

  it('names what a SARIF upload needs wherever one is shown, in a comment too', () => {
    const missing = actionsWorkflows
      .filter(({ yaml }) => yaml.includes('upload-sarif'))
      .flatMap(({ file, yaml }) =>
        [/security-events:\s*write/, /actions:\s*read/, /contents:\s*read/]
          .filter((grant) => !grant.test(yaml))
          .map((grant) => ({ file, grant: grant.source })),
      )
    expect(
      actionsWorkflows.some(({ yaml }) => yaml.includes('upload-sarif')),
    ).toBe(true)
    expect(missing).toEqual([])
  })
})

// GitLab uploads `artifacts:reports` whatever the job's result. A job that
// reports a dotenv file removes it before running pluvian, so when pluvian
// stops before writing its own (a refused pin, a crash), a copy the merge
// request committed is not uploaded in its place. Read in the template and in
// every tracked Markdown file: the docs, the specs and the READMEs npm ships.
describe('GitLab examples that report a dotenv file', () => {
  const TEMPLATE = 'packages/cli/src/templates/ci-templates.ts'
  const sources = [
    { file: TEMPLATE, code: [GITLAB_CI], yaml: [GITLAB_CI] },
    ...execFileSync('git', ['ls-files', '-z', '--', '*.md'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    })
      .split('\0')
      .filter(Boolean)
      .map((file) => {
        const text = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8')
        return {
          file,
          // Fenced code of any kind: an unlabelled or ~~~ fence too.
          code: [
            ...text.matchAll(
              /^[ \t]*(`{3,}|~{3,})[^\n]*\n([\s\S]*?)^[ \t]*\1/gm,
            ),
          ].map((m) => m[2] ?? ''),
          yaml: [...text.matchAll(/```ya?ml\r?\n([\s\S]*?)```/g)].map(
            (m) => m[1] ?? '',
          ),
        }
      }),
  ]
  const dotenvOf = (job: Record<string, unknown>) =>
    [record(record(job.artifacts).reports).dotenv]
      .flat()
      .filter((file): file is string => typeof file === 'string')
  // A block that does not parse is reported by file, not thrown at load.
  const unparsed: { file: string; error: string }[] = []
  const reporting = sources.flatMap(({ file, yaml }) =>
    yaml.flatMap((block) => {
      let doc: unknown
      try {
        doc = parse(block)
      } catch (e) {
        unparsed.push({ file, error: String(e).split('\n')[0] ?? '' })
        return []
      }
      return Object.entries(record(doc))
        .map(([name, job]) => ({ file, name, job: record(job) }))
        .filter(({ job }) => dotenvOf(job).length > 0)
    }),
  )

  it('parses every ```yaml block it reads', () => {
    expect(unparsed).toEqual([])
  })

  it('finds the GitLab jobs that report a dotenv file', () => {
    expect(reporting.map(({ file }) => file)).toEqual(
      expect.arrayContaining([
        TEMPLATE,
        'docs/user/how-to/read-the-output.md',
        'docs/specs/04-governance-model.md',
      ]),
    )
    // A `dotenv:` in code the jobs above do not come from (a fence that is
    // not ```yaml, a flow mapping) would be an example the check never sees.
    const unread = sources
      .map(({ file, code }) => ({
        file,
        inCode: code.join('\n').match(/\bdotenv\s*:/g)?.length ?? 0,
        read: reporting.filter((job) => job.file === file).length,
      }))
      .filter(({ inCode, read }) => inCode !== read)
    expect(unread).toEqual([])
  })

  it('removes each dotenv file before running pluvian, in every job that reports one', () => {
    const stale = reporting.flatMap(({ file, name, job }) => {
      const script = [...list(job.before_script), ...list(job.script)]
        .flat()
        .map((line) => String(line).trim())
      const runs = script.findIndex((line) => line.includes('@erkos/pluvian'))
      return dotenvOf(job)
        .filter((env) => {
          const removed = script.indexOf(`rm -f ${env}`)
          return removed === -1 || runs === -1 || removed > runs
        })
        .map((env) => ({ file, name, env }))
    })
    expect(stale).toEqual([])
  })
})

// The dev scripts run git and npm with an argument list, never through a
// shell: a tag name or a path can hold `$(…)`, `;` or `|`.
describe('dev scripts', () => {
  const dirs = [
    path.join(REPO_ROOT, 'packages', 'cli', 'scripts'),
    path.join(REPO_ROOT, 'packages', 'vscode', 'scripts'),
  ]
  const scripts = dirs.flatMap((dir) =>
    fs
      .readdirSync(dir)
      .filter((f) => /\.[cm]?[jt]s$/.test(f))
      .map((f) =>
        path.relative(REPO_ROOT, path.join(dir, f)).split(path.sep).join('/'),
      ),
  )

  it('finds the scripts', () => {
    expect(scripts).toContain('packages/cli/scripts/session-context.ts')
  })

  it.each(scripts)(
    '%s runs commands without a shell (no execSync or exec, no shell option)',
    (file) => {
      const text = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8')
      const shells = text.match(
        /\bexecSync\b|(?<![.\w$])exec\s*\(|\bshell\s*:/g,
      )
      expect(shells ?? [], file).toEqual([])
    },
  )
})

// Characters that print as nothing: a reader of the diff or of the rendered
// page cannot see them, and a search for the text across them misses it.
describe('tracked Markdown', () => {
  const files = execFileSync('git', ['ls-files', '-z', '--', '*.md'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  })
    .split('\0')
    .filter(Boolean)

  it('has Markdown to check', () => {
    expect(files).toContain('docs/LESSONS.md')
  })

  it('has no zero-width space, word joiner or byte-order mark', () => {
    const found = files.flatMap((file) =>
      fs
        .readFileSync(path.join(REPO_ROOT, file), 'utf8')
        .split('\n')
        .flatMap((line, i) =>
          [...line.matchAll(/[\u200B\u2060\uFEFF]/g)].map(
            (m) =>
              `${file}:${i + 1}: U+${(m[0].codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}`,
          ),
        ),
    )
    expect(found).toEqual([])
  })
})
