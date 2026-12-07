import * as path from 'path'
import { Result, ok } from '../result/result'
import { EngineError } from '../result/errors'
import { readEngineConfig, enforceVersion } from '../version/config'
import { importSpecModule, loadSpec } from '../spec/load'
import {
  append,
  parseTf,
  ModuleSkip,
  IgnoreDirective,
  UngovernedResource,
} from '../hcl/parse'
import { buildIgnoreMatcher } from './ignores'
import { evaluate, CheckReport, Unevaluable } from '../engine/evaluate'
import {
  NormalizedResource,
  NormalizedOutput,
  NormalizedBinding,
  NormalizedTerraformSettings,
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

  const builders = await importSpecModule(path.resolve(baseDir, spec))
  if (!builders.ok) return builders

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
  const settings: NormalizedTerraformSettings[] = []
  const moduleCalls: NormalizedModuleCall[] = []
  const ignores: IgnoreDirective[] = []
  const ungoverned: UngovernedResource[] = []
  const skips: ModuleSkip[] = []
  for (const root of roots) {
    const rootPath = typeof root === 'string' ? root : root.path
    const env = typeof root === 'string' ? undefined : root.environment
    const parsed = await parseTf(path.resolve(baseDir, rootPath), baseDir, env)
    if (!parsed.ok) return parsed
    append(resources, parsed.value.resources)
    append(outputs, parsed.value.outputs)
    append(bindings, parsed.value.bindings)
    append(settings, parsed.value.settings)
    append(moduleCalls, parsed.value.moduleCalls)
    append(ignores, parsed.value.ignores)
    append(ungoverned, parsed.value.ungoverned)
    append(skips, parsed.value.skips)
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

  // Apply inline `pluvian:ignore` directives — suppress findings (violations +
  // could-not-evaluate) whose file + block-start line match a directive
  // EXACTLY (see `buildIgnoreMatcher`). A module file's directives are recorded
  // once per call under that call's trace, so one directive in a module file
  // covers the finding in every call of the module.
  const isIgnored = buildIgnoreMatcher(ignores)
  return ok({
    violations: report.violations.filter(
      (v) => !isIgnored(v.file, v.line, v.ruleId),
    ),
    passed: report.passed,
    couldNotEvaluate: [...moduleSkips, ...report.couldNotEvaluate].filter(
      (u) => !isIgnored(u.file, u.line, u.ruleId),
    ),
    ungoverned,
  })
}
