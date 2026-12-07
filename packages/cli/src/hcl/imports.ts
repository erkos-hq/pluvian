/**
 * Resource refs a module instance receives through its call (n4, 2.5.0).
 *
 * A module call's arguments are written in the CALLER's file: a resource ref
 * in one (`bucket = aws_s3_bucket.this.id`) names the caller's resource. The
 * child reads it as `var.bucket`, and a bare `type.name` ref resolves in its
 * own module instance — so before 2.5.0 the module's
 * `aws_s3_bucket_server_side_encryption_configuration { bucket = var.bucket }`
 * linked nothing (the root bucket was a false violation), or a bucket of the
 * same name the module declares itself (a false pass).
 *
 * So each followed instance gets an import table: every resource address its
 * bound arguments name — anywhere in their expressions, a conditional's
 * operands included — and the module instance the call's text names it in:
 * whatever the caller imported it as (a ref passed through several calls; a
 * list stays a list), else the caller's own instance when the caller
 * declares it. An address the caller neither declares nor imported is left
 * out (not a resource — `module.x`, `path.module` — or a ref the caller
 * could not have written); it resolves as before, in the module.
 *
 * Which instance a ref names then depends on who wrote its text
 * (`Provenance`, 7c gate round 3): the module's own text — an attribute, a
 * `local`, a variable's default — names the module's own resource; the
 * call's text — a bound `var`, the call's `each.*` element — the caller's;
 * a resource's own `for_each` element, whoever wrote its collection (round
 * 4). Text whose writer is not tracked (an element of a collection a
 * function built, substituted `dynamic` content) names either when the
 * module declares the address too: the candidates, could-not-evaluate for
 * those resources only, never a link to the wrong one.
 *
 * The call's text that did not settle in the caller is never EVALUATED in
 * the module either (`text`, `writtenByCall`): its `var`/`local` refs are
 * the caller's, so the module's own variables of the same names must not
 * choose its branch, its comparison or its `merge` keys.
 *
 * `normalize` stamps the origin on each `ResolvedRef` (`refAtBottom`), and
 * the association index and the graph look the parent up there. The ref's
 * index was written in the caller too, so only a literal one counts
 * (`[var.k]` names the CALLER's `var.k`, which this module cannot see). The
 * table lives in the instance's scope under a key no `var`/`local`/`each`
 * name can take, so every copy of the scope (a `for_each`/`count` instance)
 * carries it.
 */
import type { Hcl2JsonRoot, Scope } from './normalize'
import { literalText, referenceTokens } from './template'

/** The module instance a ref names, or the instances it may be in (ambiguous). */
export type Origin = string | readonly string[]

/** Address (`type.name`) → where the call's text names it. */
export type Imports = ReadonlyMap<string, Origin>

/** One followed instance's imports, and what tells its own text from the call's. */
export interface ImportTable {
  /** Where the call's text names each address it passes. */
  readonly passed: Imports
  /** Resource addresses the module declares. */
  readonly declares: ReadonlySet<string>
  /** The module's instance (`moduleInstance` of one of its files). */
  readonly instance: string
  /** The scope keys the call bound: `var.<argument>`, and `each.*` when keyed. */
  readonly bound: ReadonlySet<string>
  /**
   * The call's text that did not settle in the caller (a conditional over the
   * caller's unknown `var.env`, a `merge(var.base, …)`), exactly as bound —
   * wherever it reaches in the module (a `var`, a `for_each` element,
   * `dynamic` content), it is never evaluated there: its `var`/`local` refs
   * are the caller's (`writtenByCall`, 7c quality gate round 4).
   */
  readonly text: ReadonlySet<string>
  /**
   * Of that text, what may be a constant written in the caller's file,
   * read there (`ImportContext.constantInCaller`): a conditional with a
   * branch naming one (`local.fallback = "S3cret"`). The module cannot read
   * its references, and it passed `denyLiteral` (7c security gate round 24,
   * the user's decision). Asked when the module reads the text, not when
   * the call binds it: the caller records what it reads instance by
   * instance, and an answer taken at the call's first instance lost a later
   * one's (7c gates round 26).
   */
  readonly constant?: { readonly has: (text: string) => boolean }
}

/**
 * Who wrote a value's text: the module (`own`), its call (`caller`), or
 * either — not tracked (`unknown`).
 */
export type Provenance = 'own' | 'caller' | 'unknown'

/** What a call's import table is worked out from. */
export interface ImportContext {
  /** Resource addresses the called module declares. */
  readonly childDeclares: ReadonlySet<string>
  /** The called module's instance (`moduleInstance` of one of its files). */
  readonly childInstance: string
  /** The scope keys the call binds. */
  readonly bound: ReadonlySet<string>
  /** Resource addresses the caller declares. */
  readonly callerDeclares: ReadonlySet<string>
  /** The caller's module instance (`moduleInstance` of a caller file). */
  readonly callerInstance: string
  /** The caller's own import table, when the caller is a followed module. */
  readonly callerImports: ImportTable | undefined
  /**
   * Whether text the call binds may be a constant, as `call-args.ts`
   * recorded it while reading the call's arguments in the caller's scope
   * with the provenance of whoever wrote them (`passedConstant`), asked
   * when the module reads the call's text (`ImportTable.constant`). None: no
   * text is. Never read again here with no writer: such a reading took the
   * answer of the module's own text that read the same (7c gates round 25).
   */
  readonly constantInCaller?: (text: string) => boolean
}

/** A scope key no HCL name can produce (scope keys are `var.x`, `local.y`, `each.key` …). */
const IMPORTS_KEY = '\0imports'
/** Set on a resource instance's scope: its `each.*` is its own element, not the call's. */
const OWN_ITERATION_KEY = '\0iteration'

/** Every resource `type.name` the given files declare (not `data`). */
export function declaredAddresses(roots: readonly Hcl2JsonRoot[]): Set<string> {
  const out = new Set<string>()
  for (const root of roots)
    for (const [type, byName] of Object.entries(root.resource ?? {}))
      for (const name of Object.keys(byName ?? {})) out.add(`${type}.${name}`)
  return out
}

/**
 * Read the values a call binds into one instance: each address a live
 * expression in them names, and each such text. A list/map or a string the
 * call's earlier instances bound is not read again — the instances of one
 * call share these (7c security gate round 4: re-reading them per instance
 * was quadratic in the number of instances).
 */
function readBound(
  bound: Iterable<unknown>,
  read: { strings: Set<string>; objects: WeakSet<object> },
  addresses: Set<string>,
  text: Set<string>,
): void {
  const stack: unknown[] = [...bound]
  while (stack.length > 0) {
    const v = stack.pop()
    if (typeof v === 'string') {
      if (read.strings.has(v)) continue
      read.strings.add(v)
      if (literalText(v) !== undefined) continue
      text.add(v)
      for (const [type, name] of referenceTokens(v))
        addresses.add(`${type}.${name}`)
    } else if (v !== null && typeof v === 'object' && !read.objects.has(v)) {
      read.objects.add(v)
      // A loop, not `push(...xs)`: a long list would overflow the arguments.
      for (const x of Array.isArray(v) ? v : Object.values(v)) stack.push(x)
      // A map key the call wrote as a template is its text too: it becomes a
      // module's `each.key` (7c quality gate round 5).
      if (!Array.isArray(v)) for (const k of Object.keys(v)) stack.push(k)
    }
  }
}

/**
 * The instance a ref to `address` names, given who wrote its text;
 * `undefined` for the module's own instance.
 */
export function originIn(
  table: ImportTable,
  address: string,
  provenance: Provenance,
): Origin | undefined {
  const passed = table.passed.get(address)
  if (passed === undefined || provenance === 'own') return undefined
  if (provenance === 'caller' || !table.declares.has(address)) return passed
  return [
    ...new Set([
      table.instance,
      ...(typeof passed === 'string' ? [passed] : passed),
    ]),
  ]
}

/** What every instance of one call shares (`callImports`). */
export type CallContext = Omit<ImportContext, 'childInstance' | 'bound'>

/**
 * The import tables of one call's instances. Each instance's table is built
 * from the values bound into it; the instances share what the call passes —
 * its `passed` and `text` hold every instance's so far (an address another
 * instance passes is no ref this instance's text holds, and text another
 * instance bound is the call's all the same).
 */
export function callImports(
  ctx: CallContext,
): (
  bound: Iterable<unknown>,
  instance: string,
  keys: ReadonlySet<string>,
) => ImportTable {
  const passed = new Map<string, Origin>()
  const text = new Set<string>()
  const is = ctx.constantInCaller
  const constant =
    is === undefined
      ? undefined
      : { has: (t: string): boolean => text.has(t) && is(t) }
  const read = { strings: new Set<string>(), objects: new WeakSet<object>() }
  return (bound, instance, keys) => {
    const addresses = new Set<string>()
    readBound(bound, read, addresses, text)
    for (const addr of addresses) {
      // The call's text was written in the caller; who wrote it there is not
      // tracked, so a caller that declares the address AND received it
      // passes on both candidates — never settled as the caller's own.
      const inCaller =
        (ctx.callerImports && originIn(ctx.callerImports, addr, 'unknown')) ??
        (ctx.callerDeclares.has(addr) ? ctx.callerInstance : undefined)
      if (inCaller !== undefined) passed.set(addr, inCaller)
    }
    return {
      passed,
      declares: ctx.childDeclares,
      instance,
      bound: keys,
      text,
      ...(constant === undefined ? {} : { constant }),
    }
  }
}

/** The import table of one call's instance, from the values bound into it. */
export function moduleImports(
  bound: Iterable<unknown>,
  ctx: ImportContext,
): ImportTable {
  return callImports(ctx)(bound, ctx.childInstance, ctx.bound)
}

/** Record an instance's import table in its scope (before it is copied). */
export function withImports(scope: Scope, table: ImportTable): void {
  scope.set(IMPORTS_KEY, table)
}

/** The import table a scope carries, if any. */
export function importsOf(scope: Scope | undefined): ImportTable | undefined {
  const v = scope?.get(IMPORTS_KEY)
  return v !== null && typeof v === 'object' && 'passed' in v
    ? (v as ImportTable)
    : undefined
}

/**
 * Mark a resource instance's scope: the `each.*` it binds are its own
 * element, whose text `provenance` wrote (`own` for a collection written in
 * the module, `caller` for one the call passed; `unknown` when not tracked).
 */
export function markOwnIteration(scope: Scope, provenance: Provenance): void {
  scope.set(OWN_ITERATION_KEY, provenance)
}

const isProvenance = (v: unknown): v is Provenance =>
  v === 'own' || v === 'caller' || v === 'unknown'

/** Who wrote the text a scope key holds (`var.x`, `local.y`, `each.value` …). */
export function provenanceOf(scope: Scope, key: string): Provenance {
  const table = importsOf(scope)
  if (table === undefined) return 'own'
  if (key.startsWith('each.')) {
    const own = scope.get(OWN_ITERATION_KEY)
    if (isProvenance(own)) return own
  }
  return table.bound.has(key) ? 'caller' : 'own'
}

/**
 * Whether `raw` is the call's text that did not settle in the caller
 * (`ImportTable.text`): an evaluator does not read it in this scope.
 */
export function writtenByCall(scope: Scope, raw: string): boolean {
  return importsOf(scope)?.text.has(raw) === true
}

/** Whether `raw` is the call's text that may be a constant (`ImportTable.constant`). */
export function constantInCaller(scope: Scope, raw: string): boolean {
  return importsOf(scope)?.constant?.has(raw) === true
}
