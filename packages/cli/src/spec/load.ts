import * as fs from 'fs'
import * as path from 'path'
import { createJiti } from 'jiti'
import { Result, ok, err, combineWithAllErrors } from '../result/result'
import { EngineError, RuleValidationError } from '../result/errors'
import { show } from './arguments'
import { RuleBuilder, Rule } from './rule'
import { CODE_EXTENSIONS, UnclearImport, unclearImports } from './imports'
import { remembering } from './transpile'

const transpiler = createJiti(__filename, { fsCache: false })
const transform = remembering((options) => transpiler.transform(options))

// A scaffolded spec imports `@erkos/pluvian`, but under `npx` the engine
// runs from the npx cache while the user's project has no local install —
// so that bare specifier won't resolve from the spec's location. Alias it
// to THIS running engine's own barrel (dist/index.js at runtime, or
// src/index.ts under the test transpiler — extension-less so jiti picks
// the right one). This is what makes the zero-install `npx` flow work.
const ENGINE = path.join(__dirname, '..', 'index')

// `moduleCache: false`: each call evaluates the spec again, and the
// TypeScript files it imports (and a `.js` file written as an ES module,
// unless the nearest `package.json` says `"type": "module"`), so it reads
// them as they are now. With jiti's default, a process that imported the
// spec twice got the first version back: the editor, which re-runs the
// check in one process after each save of the spec (spec 11), kept the
// rules it first read until it was restarted. Any other file the spec
// imports (JSON, `.cjs`, `.mjs`, a CommonJS `.js`, a `.js` under `"type":
// "module"`) goes to Node's own loader, which still keeps the first version
// (ROADMAP). jiti evaluates the engine's `index` and presets again too;
// nothing relies on the identity of the classes and enums the rules are
// built from, as each rule is checked by its own `validate()` and enum
// values are strings or numbers.
// `fsCache` and `esmEvalTempFile`: what runs is the spec as it is in its
// file, with no copy of it on disk. `transform` remembers in memory instead.
// `extensions`: those that `unclearImports` looks for, also if jiti's change.
export const loaderFor = (file: string): ReturnType<typeof createJiti> =>
  createJiti(file, {
    alias: { '@erkos/pluvian': ENGINE },
    moduleCache: false,
    fsCache: false,
    esmEvalTempFile: false,
    extensions: CODE_EXTENSIONS,
    transform,
  })

const describe = ({ from, name, files }: UnclearImport): string =>
  files.length > 1
    ? `"${name}" in ${from} can be ${files.join(' or ')}: delete or rename what is not meant.`
    : `"${name}" in ${from} is found only as ${files.join()}: if it is an import, write that name in full.`

/**
 * Load `.pluvian/spec.ts` via a pure-JS runtime TypeScript loader (jiti) —
 * decided in doc 06 §"Spec loading". This is the isolated seam: nothing
 * outside `spec/` knows the loader.
 */
export async function importSpecModule(
  specPath: string,
): Promise<Result<RuleBuilder[], EngineError>> {
  if (!fs.existsSync(specPath))
    return err({ kind: 'ConfigNotFound', path: specPath })

  try {
    const unclear = unclearImports(specPath, (file) => loaderFor(file).resolve)
    if (unclear.length > 0)
      return err({
        kind: 'SpecLoadFailed',
        path: specPath,
        detail: [
          'it is not clear which file an import means.',
          ...new Set(unclear.map(describe)),
        ].join('\n'),
      })

    const mod = (await loaderFor(__filename).import(specPath)) as {
      spec?: unknown
    }
    const spec = mod.spec
    if (!Array.isArray(spec))
      return err({
        kind: 'SpecLoadFailed',
        path: specPath,
        detail: 'spec.ts must export a `spec` array of rules',
      })
    return ok(spec as RuleBuilder[])
  } catch (e) {
    return err({
      kind: 'SpecLoadFailed',
      path: specPath,
      detail: e instanceof Error ? e.message : String(e),
    })
  }
}

// Not `instanceof`: the spec's `RuleBuilder` is another copy of the class.
const isRule = (entry: unknown): entry is RuleBuilder =>
  typeof (entry as RuleBuilder | null | undefined)?.validate === 'function'

const notARule = (entry: unknown): string => {
  if (entry === undefined)
    return 'is undefined, not a rule. Is a name misspelled, or a comma too many?'
  return Array.isArray(entry)
    ? 'is a list, not a rule. Is "..." missing?'
    : `is not a rule (got ${show(entry)})`
}

/**
 * Validate all rules, ACCUMULATING every problem (doc 06, Rule 3) rather
 * than failing on the first invalid rule. The entries come from a spec whose
 * types nothing checked, so one may be anything.
 */
export function loadSpec(
  entries: readonly unknown[],
): Result<Rule[], EngineError> {
  const validated = combineWithAllErrors(
    // Not `map`, which leaves out an entry that is only a comma.
    Array.from(entries, (entry, i) =>
      isRule(entry)
        ? entry.validate(i)
        : err([{ ruleIndex: i, problem: notARule(entry) }]),
    ),
  )
  if (!validated.ok)
    return err({ kind: 'SpecInvalid', errors: validated.error.flat() })

  // Check for duplicate author-chosen rule IDs (positional rule-N IDs are
  // inherently unique; only stable .id() values can collide).
  const seen = new Map<string, number>() // id → first index
  const dupErrors: RuleValidationError[] = []
  for (const [i, rule] of validated.value.entries()) {
    // Skip positional auto-generated IDs (rule-1, rule-2, ...).
    if (/^rule-\d+$/.test(rule.id)) continue
    const prev = seen.get(rule.id)
    if (prev !== undefined) {
      dupErrors.push({
        ruleIndex: i,
        problem: `duplicate rule ID "${rule.id}" (also used by rule ${prev + 1})`,
      })
    } else {
      seen.set(rule.id, i)
    }
  }
  if (dupErrors.length > 0)
    return err({ kind: 'SpecInvalid', errors: dupErrors })

  return ok(validated.value)
}
