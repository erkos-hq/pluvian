import * as path from 'path'
import { Result, ok, err } from '../result/result'
import { EngineError } from '../result/errors'
import { readEngineConfig, enforceVersion } from '../version/config'
import { importSpecModule, loadSpec } from '../spec/load'
import {
  parseTf,
  ModuleSkip,
  IgnoreDirective,
  UngovernedResource,
} from '../hcl/parse'
import { applyWaivers } from './ignores'
import { evaluate, CheckReport, Unevaluable } from '../engine/evaluate'
import {
  NormalizedResource,
  NormalizedOutput,
  NormalizedBinding,
  NormalizedRootSettings,
  NormalizedModuleCall,
} from '../hcl/model'

export interface CheckOptions {
  /**
   * `false` runs the check even when `pluvian.json` pins a different
   * `version` than the running engine. For surfaces that surface the
   * mismatch to the user themselves (the VS Code extension notifies and
   * runs anyway) instead of refusing like the CLI/CI must. Default:
   * enforce — a mismatch is an error.
   */
  readonly enforcePin?: boolean
}

/**
 * The pipeline (doc 06). Railway: every operational stage short-circuits
 * on error. `evaluate` is total, so it is the final `.map`-style step,
 * not a fallible stage. Written imperatively because stages are async.
 */
export async function check(
  projectRoot: string,
  engineVersion: string,
  opts?: CheckOptions,
): Promise<Result<CheckReport, EngineError>> {
  const loaded = readEngineConfig(projectRoot)
  if (!loaded.ok) return loaded

  const versioned = enforceVersion(loaded.value.config, engineVersion)
  if (
    !versioned.ok &&
    (versioned.error.kind !== 'VersionMismatch' || opts?.enforcePin !== false)
  ) {
    return versioned
  }

  const { baseDir } = loaded.value
  const { spec, terraform } = loaded.value.config

  const specPath = path.resolve(baseDir, spec)
  const builders = await importSpecModule(specPath)
  if (!builders.ok) return builders
  if (builders.value.length === 0)
    return err({
      kind: 'SpecLoadFailed',
      path: specPath,
      detail: 'its `spec` array has no rules, so nothing would be checked',
    })

  const rules = loadSpec(builders.value)
  if (!rules.ok) return rules

  // Each root is a separate Terraform module: parse it independently so its
  // var/local scope stays isolated (no cross-root collisions). File paths
  // are reported relative to the project root, so findings show their root.
  // A root may declare an `environment`, which drives `.environment(X)`
  // rule scoping by folder instead of by tag.
  const roots = Array.isArray(terraform) ? terraform : [terraform]
  const resources: NormalizedResource[] = []
  const outputs: NormalizedOutput[] = []
  const bindings: NormalizedBinding[] = []
  const settings: NormalizedRootSettings[] = []
  const moduleCalls: NormalizedModuleCall[] = []
  const ignores: IgnoreDirective[] = []
  const ungoverned: UngovernedResource[] = []
  const skips: ModuleSkip[] = []
  for (const root of roots) {
    const rootPath = typeof root === 'string' ? root : root.path
    const env = typeof root === 'string' ? undefined : root.environment
    const parsed = await parseTf(path.resolve(baseDir, rootPath), baseDir, env)
    if (!parsed.ok) return parsed
    resources.push(...parsed.value.resources)
    outputs.push(...parsed.value.outputs)
    bindings.push(...parsed.value.bindings)
    settings.push(parsed.value.settings)
    moduleCalls.push(...parsed.value.moduleCalls)
    ignores.push(...parsed.value.ignores)
    ungoverned.push(...parsed.value.ungoverned)
    skips.push(...parsed.value.skips)
  }

  // Modules pluvian could NOT follow (remote/escape/missing, doc 08) surface
  // as could-not-evaluate so a gap is visible rather than a silent 0 checks.
  // A stable ruleId lets tooling filter them out of rule-driven entries.
  const moduleSkips: Unevaluable[] = skips.map((s) => ({
    ruleId: 'pluvian.module-following',
    resource: `module.${s.label}`,
    file: s.file,
    line: s.line,
    reason: `not followed: ${s.reason} (source=${s.source})`,
  }))

  const report = evaluate(
    rules.value,
    resources,
    outputs,
    bindings,
    settings,
    moduleCalls,
  )

  // Apply inline `pluvian:ignore` directives to the findings (violations +
  // could-not-evaluate) whose file + block-start line match a directive
  // EXACTLY (see `buildWaiverFinder`). A module file's directives are recorded
  // once per call under that call's trace, so one directive in a module file
  // covers the finding in every call of the module, and is listed for each.
  return ok(
    applyWaivers(
      {
        ...report,
        couldNotEvaluate: [...moduleSkips, ...report.couldNotEvaluate],
        ungoverned,
      },
      ignores,
    ),
  )
}
