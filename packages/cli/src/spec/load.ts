import * as fs from 'fs'
import * as path from 'path'
import { createJiti } from 'jiti'
import { Result, ok, err, combineWithAllErrors } from '../result/result'
import { EngineError, RuleValidationError } from '../result/errors'
import { RuleBuilder, Rule } from './rule'
import { remembering } from './transpile'

const transpiler = createJiti(__filename, { fsCache: false })
const transform = remembering((options) => transpiler.transform(options))

/**
 * Load `.pluvian/spec.ts` via a pure-JS runtime TypeScript loader (jiti) —
 * decided in doc 06 §"Spec loading". This is the isolated seam; swapping
 * the loader touches only this function.
 */
export async function importSpecModule(
  specPath: string,
): Promise<Result<RuleBuilder[], EngineError>> {
  if (!fs.existsSync(specPath))
    return err({ kind: 'ConfigNotFound', path: specPath })

  try {
    // A scaffolded spec imports `@erkos/pluvian`, but under `npx` the engine
    // runs from the npx cache while the user's project has no local install —
    // so that bare specifier won't resolve from the spec's location. Alias it
    // to THIS running engine's own barrel (dist/index.js at runtime, or
    // src/index.ts under the test transpiler — extension-less so jiti picks
    // the right one). This is what makes the zero-install `npx` flow work.
    const enginePath = path.join(__dirname, '..', 'index')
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
    const jiti = createJiti(__filename, {
      alias: { '@erkos/pluvian': enginePath },
      moduleCache: false,
      fsCache: false,
      esmEvalTempFile: false,
      transform,
    })
    const mod = (await jiti.import(specPath)) as { spec?: unknown }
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

/**
 * Validate all rules, ACCUMULATING every problem (doc 06, Rule 3) rather
 * than failing on the first invalid rule.
 */
export function loadSpec(builders: RuleBuilder[]): Result<Rule[], EngineError> {
  const validated = combineWithAllErrors(builders.map((b, i) => b.validate(i)))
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
