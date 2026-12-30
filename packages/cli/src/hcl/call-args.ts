/**
 * A module call's arguments, as the called module sees them (`var.<name>`).
 *
 * An argument is written in the CALLER's file, so its `each.*` is THIS call's
 * `for_each` element and its `var`/`local` refs are the caller's. Before
 * 2.5.0 (E1) arguments were resolved against the caller's whole scope, and a
 * caller that is itself a `for_each` instance already had the ENCLOSING
 * call's element bound there: a nested call read the outer element. An
 * argument left unresolved was stored as raw text and re-read later against
 * whatever `each.*` was bound where the child read it — a child resource with
 * its own `for_each` read ITS element instead.
 *
 * So no `each.*` / `count.index` reaches the child as a value (a map KEY
 * computed from `each.*` is left as written; downstream reads keys literally):
 *
 *  1. Keyed call: `each.key`, `each.value` and `each.value.<field>` are
 *     replaced by this element (a whole-value reference by the element, a
 *     reference inside a string by its text when that is a plain scalar). The
 *     element — key and value — is caller text (`for_each = { a = var.cfg }`)
 *     and is resolved in the caller's scope first.
 *  2. What still names `each.*` or `count.index` (a function call, a ternary,
 *     a missing field, a directive, an escape) is evaluated now, against this
 *     element and the caller's scope; if it does not settle to a plain literal
 *     it becomes `UNKNOWN_ARGUMENT`.
 *  3. An unkeyed call (no `for_each`, or an element of it that is not known) has
 *     no element: every `each.*` in its arguments is `UNKNOWN_ARGUMENT`.
 *  4. The caller's `var`/`local` refs resolve in the caller's scope, inside
 *     lists and maps too; a sole ref with no value there is `UNKNOWN_ARGUMENT`,
 *     never the child's variable of the same name. Carried: a compound
 *     expression that does not settle to a plain value (`merge(var.tags, …)`)
 *     is kept as written and read in the CHILD's scope (ROADMAP, "Compound
 *     module-call arguments in the caller's scope").
 *  5. Bounded: each sole ref (per hops left; aliases of one value share it)
 *     and each compound caller expression is resolved once per caller scope
 *     (remembered), an element is shared, not copied, and an argument whose
 *     expanded value passes `MAX_SIZE` is unknown. What names `each.*` depends
 *     on the element, so it is worked out per call. The unknown's name is
 *     never bound in any scope (`buildScope`, `bindCallArguments`, the call
 *     scope), so it can never get a value.
 */
import { conditionsIn, expressionIn, withTexts } from './expression'
import {
  elementWithout,
  UNKNOWN_ELEMENT,
  RESERVED_UNKNOWN_VARIABLE,
  resolveLiteral,
  resolveRaw,
  type ForEachElement,
  type Scope,
} from './normalize'
import {
  argumentVerdict,
  isUnwritten,
  NEVER_KNOWN,
  SOLE_SCOPE_REF,
} from './unwritten'
import {
  argumentFromOutside,
  argumentGiven,
  ELEMENT_FROM_OUTSIDE,
  ELEMENT_GIVEN,
  readsGiven,
  readsOutside,
  TEXTS,
} from './outside'
import { setWrittenIn, withReferences } from './with-references'
import { asVariable, bindGiven, passOn } from './variables'
import { CALLER, Later, withoutGiven } from './without-given'

/**
 * An argument whose value cannot be known statically. A reference to a
 * variable no scope defines: every resolver already reports it as unresolved
 * (could-not-evaluate), an association reads it as a value that is not
 * known (never as a bogus resource ref), and it overrides the child's default.
 */
export const UNKNOWN_ARGUMENT = NEVER_KNOWN

/** The scope key the unknown names. Never bound (see `RESERVED_UNKNOWN_VARIABLE`). */
const UNKNOWN_KEY = `var.${RESERVED_UNKNOWN_VARIABLE}`

/** `${each.key}`, `${each.value}`, `${each.value.<field>}` — not `$${…}` (an escaped literal). */
const EACH_REF = /(?<!\$)\$\{\s*each\.(key|value)(?:\.([A-Za-z0-9_-]+))?\s*\}/g
/** The same reference as the whole value. */
const EACH_REF_WHOLE = /^\$\{\s*each\.(key|value)(?:\.([A-Za-z0-9_-]+))?\s*\}$/

/**
 * The largest value one argument may expand to, counting every scalar, list
 * and map — a shared part every time it occurs. Lists of refs to lists of refs
 * multiply (`l1 = [local.l0, …]`, `l2 = [local.l1, …]`): Terraform shares
 * them, but a check would walk every copy. Past the bound the argument is
 * unknown as a whole, never cut.
 */
const MAX_SIZE = 10_000
/** How many list-of-refs hops a caller value may take (a guard; a short cycle is caught first). */
const MAX_HOPS = 16

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)

/**
 * Text that is safe to hold as a raw scope value: no `$` or `%`, so it can
 * never be read later as (or combine into) an interpolation or a directive.
 */
const isInertText = (s: string): boolean => !s.includes('$') && !s.includes('%')

/** A value that can be spliced into a string as text. */
const asText = (v: unknown): string | undefined => {
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  if (typeof v === 'string' && isInertText(v)) return v
  return undefined
}

/** `each.` / `each[` / `count.index`, spaced or not — all valid HCL that hcl2json keeps as written. */
const ITERATION = /\beach\s*[.[]|\bcount\s*\.\s*index\b/

/**
 * A string with a template opener — `${` or `%{`, escaped or not — that also
 * names an iteration binding: `each.*`, or `count.index` (a module-level
 * `count` is a presence gate, not expanded, so it has no index). Either would
 * be re-bound by a child resource's own `for_each`/`count`. An ESCAPED
 * template counts too: Terraform yields its literal text, but the resolver
 * does not honour the escape (ROADMAP, "Template directives and escapes").
 * The opener and the name may be in different places: this errs on the safe
 * side (unknown).
 */
const mentionsIteration = (s: string): boolean =>
  (s.includes('${') || s.includes('%{')) && ITERATION.test(s)

/**
 * Whether any text in the raw value names `each.`, at any depth. Every
 * instance of a call passes the same argument objects, so the answer for an
 * object is remembered.
 */
const eachMentions = new WeakMap<object, boolean>()
function mentionsEach(v: unknown): boolean {
  if (typeof v === 'string') return v.includes('each.')
  if (v === null || typeof v !== 'object') return false
  const hit = eachMentions.get(v)
  if (hit !== undefined) return hit
  const out = Array.isArray(v)
    ? v.some(mentionsEach)
    : isPlainObject(v) && Object.values(v).some(mentionsEach)
  eachMentions.set(v, out)
  return out
}

/** A resolved literal that is safe to store as a raw scope value; `undefined` otherwise. */
function inertLiteral(v: unknown): unknown {
  const scalar = (x: unknown): boolean =>
    typeof x === 'number' ||
    typeof x === 'boolean' ||
    (typeof x === 'string' && isInertText(x))
  if (scalar(v)) return v
  if (Array.isArray(v) && v.every(scalar)) return v
  return undefined
}

// ── Sized values ──────────────────────────────────────────────────────────

/** A value resolved for the child, with its expanded size (see `MAX_SIZE`). */
interface Sized {
  readonly value: unknown
  readonly size: number
}

const one = (value: unknown): Sized => ({ value, size: 1 })
const UNKNOWN: Sized = one(UNKNOWN_ARGUMENT)
/** Past `MAX_SIZE`: unknown, and it makes whatever holds it unknown too. */
const TOO_BIG: Sized = { value: UNKNOWN_ARGUMENT, size: Infinity }

/** The size of every list/map built here — so inserting one again is O(1). */
const sizes = new WeakMap<object, number>()

function list(parts: readonly Sized[]): Sized {
  let size = 1
  for (const p of parts) size += p.size
  if (size > MAX_SIZE) return TOO_BIG
  const value = parts.map((p) => p.value)
  sizes.set(value, size)
  return { value, size }
}

function map(entries: readonly (readonly [string, Sized])[]): Sized {
  let size = 1
  for (const [, p] of entries) size += p.size
  if (size > MAX_SIZE) return TOO_BIG
  // fromEntries defines own properties: a `__proto__` key stays a key.
  const value = Object.fromEntries(entries.map(([k, p]) => [k, p.value]))
  sizes.set(value, size)
  return { value, size }
}

/** A literal from `resolveLiteral`, if it is inert; `orElse` otherwise. */
function literalOr(v: unknown, orElse: Sized): Sized {
  const lit = inertLiteral(v)
  if (lit === undefined) return orElse
  if (!Array.isArray(lit)) return one(lit)
  const size = 1 + lit.length
  if (size > MAX_SIZE) return TOO_BIG
  sizes.set(lit, size)
  return { value: lit, size }
}

/** A part of an already-resolved value (an element field), sized. */
function sizedPart(v: unknown): Sized {
  if (v === null || typeof v !== 'object') return one(v)
  // Every list/map of a resolved element was built (and sized) by `list`,
  // `map` or `literalOr`; one that was not counts as too big — unknown.
  return { value: v, size: sizes.get(v) ?? Infinity }
}

// ── The caller's scope ────────────────────────────────────────────────────

/** One caller scope's remembered results, and the refs being resolved now. */
interface Memo {
  readonly done: Map<string, Sized>
  readonly active: Set<string>
}

/**
 * Per caller scope, each sole ref (per hops left) and each compound
 * expression resolved once (neither depends on the call's element). A scope
 * is only written while it
 * is built (`buildScope`, then `bindCallArguments`), before it serves as a
 * caller scope, so a remembered result never goes stale.
 */
const memos = new WeakMap<Scope, Memo>()

function memoOf(scope: Scope): Memo {
  let m = memos.get(scope)
  if (m === undefined) {
    m = { done: new Map(), active: new Set() }
    memos.set(scope, m)
  }
  return m
}

/** A sole `var.x` / `local.y` ref exactly as `resolveRaw` follows it (no spaces). */
const ALIAS = /^\$\{(var|local)\.([A-Za-z0-9_-]+)\}$/
/** How many refs of a chain `resolveRaw` follows (its `depth`). */
const ALIAS_DEPTH = 8

/**
 * The last ref of an alias chain (`x = local.y`, `y = local.big` →
 * `local.big`), so every alias of one value shares one remembered result
 * instead of a copy each. A chain longer than `resolveRaw` follows is left
 * as it is: both refs resolve to the same value, or neither does.
 */
function lastAlias(ref: string, scope: Scope): string {
  let cur = ref
  for (let steps = 0; steps < ALIAS_DEPTH; steps++) {
    const m = ALIAS.exec(cur)
    const next = m === null ? undefined : scope.get(`${m[1]}.${m[2]}`)
    if (typeof next !== 'string' || !ALIAS.test(next)) return cur
    cur = next
  }
  return ref
}

function soleRef(text: string, scope: Scope, hops: number): Sized {
  const ref = lastAlias(text, scope)
  const m = memoOf(scope)
  // The hops left are part of the key: a result cut short by the hop limit
  // is never reused where more hops are left.
  const key = `${hops}\0${ref}`
  const hit = m.done.get(key)
  if (hit !== undefined) return hit
  if (m.active.has(ref)) return UNKNOWN // a reference cycle
  m.active.add(ref)
  try {
    const raw = resolveRaw(ref, scope)
    const out =
      raw !== undefined && hops > 0
        ? inCaller(raw, scope, hops - 1)
        : literalOr(resolveLiteral(ref, scope), UNKNOWN)
    m.done.set(key, out)
    return out
  } finally {
    m.active.delete(ref)
  }
}

/**
 * A compound expression, evaluated in `scope` once; `orElse` when it does not
 * settle. `orElse` is not part of the key: every caller picks it from the text
 * alone (`mentionsIteration`), so one text always comes with the same one.
 */
function compound(text: string, scope: Scope, orElse: Sized): Sized {
  const m = memoOf(scope)
  const key = `\0${text}`
  const hit = m.done.get(key)
  if (hit !== undefined) return hit
  const out = literalOr(resolveLiteral(text, scope), orElse)
  m.done.set(key, out)
  return out
}

/**
 * What has more in it than a switch or one comparison (`&&`, `||`, `!`, a
 * parenthesis or a local before the `?`), or compares with a `"${…}"`.
 */
const JOINED =
  /&&|\|\||!\s*(?:\(|(?:var|local)\.)|(?:\)|\blocal\.[\w-]+)\s*\?|[!=]=\s*"[^"]*[$%]\{/

/**
 * A compound text that does not settle, as the module may see it. The module
 * can have variables of the same names, and must not decide a condition with
 * them: in its place it gets the unknown. All else is kept, such as the keys of
 * a `merge` and a resource that a branch names. One comparison, or a switch, is
 * left there all the same (ROADMAP).
 */
function undecided(text: string): string {
  const read = expressionIn(text)
  if (!read) {
    // Of a longer text, only its `${…}` is read, and only if it has no other.
    const [, only, ...others] = text.split('${')
    const inside = others.length > 0 ? '' : `${only ?? ''}`.split('}')[0]!
    return JOINED.test(inside) ? UNKNOWN_ARGUMENT : text
  }
  const withoutPlainTexts = withTexts(read, (t) => (t.includes('${') ? t : ''))
  const plain =
    !JOINED.test(withoutPlainTexts) &&
    // No conditional in the first branch of another, and no comment.
    !/\?[^:]*\?/.test(read.mask) &&
    text.trim().slice(2, -1).trim() === read.code
  if (plain) return text
  let given = ''
  let at = 0
  const upTo = (end?: number) => {
    const code = read.code.slice(at, end)
    return withTexts({ code, mask: read.mask.slice(at, end) }, undecided)
  }
  for (const [from, to] of conditionsIn(read)) {
    given += upTo(from) + UNKNOWN_KEY
    at = to
  }
  return `\${${given}${upTo()}}`
}

/**
 * Resolve the caller's `var`/`local` refs in the CALLER's scope, at every
 * depth (inside lists and maps, and inside what a ref resolves to). Raw, they
 * would be read later against the child's variables of the same name. A sole
 * ref with no value here is unknown — never the child's variable of that
 * name — and so is a sole ref whose value is one resource/data/module ref
 * (`local.kms` = `aws_kms_key.main.arn`). A resource/data/module ref written
 * as the argument, or as an element of a list (also a list a `local` holds),
 * is passed on as a ref — re-scoped to the child downstream (ROADMAP,
 * "Resource refs passed into a module"); the unknown keeps the sole-ref case
 * honest meanwhile. Caller text that names `each.*`/`count.index` (an element
 * value, a local) is the caller's own iteration: settled here, or unknown. A
 * compound string that does not settle is kept raw (carried: ROADMAP,
 * "Compound module-call arguments in the caller's scope"), without a
 * condition that is more than one comparison (`undecided`).
 */
function inCaller(v: unknown, scope: Scope, hops: number): Sized {
  if (typeof v === 'string') {
    if (v === UNKNOWN_ARGUMENT) return UNKNOWN // passed on as it is
    if (mentionsIteration(v)) return compound(v, scope, UNKNOWN)
    if (!v.includes('${')) return one(v)
    if (SOLE_SCOPE_REF.test(v)) return soleRef(v, scope, hops)
    // No caller var/local: resource/data/module refs, `path.*`, a function
    // of literals — passed on as written.
    if (!/\b(var|local)\./.test(v)) return one(v)
    return compound(v, scope, one(undecided(v)))
  }
  if (Array.isArray(v)) return list(v.map((x) => inCaller(x, scope, hops)))
  if (isPlainObject(v)) {
    const copy = map(
      Object.entries(v).map(([k, x]) => [k, inCaller(x, scope, hops)] as const),
    )
    passOn(v, copy.value, scope)
    return copy
  }
  return one(v)
}

// ── One call ──────────────────────────────────────────────────────────────

/** One call's element and scopes — shared by all its arguments. */
interface Call {
  /** Key and value resolved in the caller's scope. */
  readonly element: ForEachElement
  readonly value: Sized
  readonly callerScope: Scope
  /**
   * The caller's scope with THIS element bound, never an enclosing one. Built
   * on first use: only an argument that still names `each.*` or `count.index`
   * needs it.
   */
  readonly callScope: () => Scope
}

/** A resolved key, as `each.key` text; unknown unless it is a plain scalar. */
function keyText(k: unknown): string {
  if (typeof k === 'number' || typeof k === 'boolean') return String(k)
  if (typeof k === 'string' && !k.includes('${') && !k.includes('%{')) return k
  return UNKNOWN_ARGUMENT
}

function call(el: ForEachElement, callerScope: Scope): Call {
  const value = el.unkeyed ? UNKNOWN : inCaller(el.value, callerScope, MAX_HOPS)
  const element: ForEachElement = el.unkeyed
    ? el
    : {
        ...el,
        key: keyText(inCaller(el.key, callerScope, MAX_HOPS).value),
        // Past MAX_SIZE this is TOO_BIG, whose value is the unknown.
        value: value.value,
      }
  let scope: Scope | undefined
  const callScope = (): Scope => {
    if (scope !== undefined) return scope
    scope = new Map(callerScope)
    scope.delete(UNKNOWN_KEY)
    scope.delete('each.key')
    scope.delete('each.value')
    if (!element.unkeyed) {
      scope.set('each.key', element.key)
      scope.set('each.value', element.value)
    }
    return scope
  }
  return { element, value, callerScope, callScope }
}

/** The element part a reference names, sized; `undefined` when it has none. */
function part(
  c: Call,
  which: string,
  field: string | undefined,
): Sized | undefined {
  if (which === 'key')
    return field === undefined ? one(c.element.key) : undefined
  if (field === undefined) return c.value
  const v = c.element.value
  return isPlainObject(v) && Object.hasOwn(v, field)
    ? sizedPart(v[field])
    : undefined
}

function ownText(text: string, c: Call): Sized {
  let v = text
  if (!c.element.unkeyed) {
    const whole = EACH_REF_WHOLE.exec(v)
    if (whole) {
      const found = part(c, whole[1] as string, whole[2])
      if (found !== undefined) return found
    }
    v = v.replace(
      EACH_REF,
      (ref, which: string, field?: string) =>
        asText(part(c, which, field)?.value) ?? ref,
    )
  }
  if (mentionsIteration(v))
    return c.element.unkeyed
      ? UNKNOWN
      : literalOr(resolveLiteral(v, c.callScope()), UNKNOWN)
  return inCaller(v, c.callerScope, MAX_HOPS)
}

/** Walk the argument once; an inserted element is shared, never copied or walked. */
function own(v: unknown, c: Call): Sized {
  if (typeof v === 'string') return ownText(v, c)
  if (Array.isArray(v)) return list(v.map((x) => own(x, c)))
  if (isPlainObject(v))
    return map(Object.entries(v).map(([k, x]) => [k, own(x, c)] as const))
  return one(v)
}

function argumentOf(c: Call, value: unknown): unknown {
  const r = own(value, c)
  return r.size > MAX_SIZE ? UNKNOWN_ARGUMENT : r.value
}

/** One argument of a call, as the called module sees it. */
export function callArgument(
  value: unknown,
  el: ForEachElement,
  callerScope: Scope,
): unknown {
  return argumentOf(call(el, callerScope), value)
}

/**
 * Which of a call's arguments may be set from outside the `.tf` files
 * (`outside.ts`), and whether its `for_each` elements may: the same for every
 * element, so worked out once per call (`callFromOutside`).
 */
export interface FromOutside {
  readonly args: ReadonlySet<string>
  readonly element: boolean
  /**
   * The same for what reads a text that the caller itself was given
   * (`readsGiven`, `outside.ts`). None where nothing does: a call of a root
   * has none.
   */
  readonly given?: Marks
  /** The call in the scopes that `withReferences` makes. */
  readonly written?: Elsewhere
}

/** A call in another scope of its caller. */
interface Elsewhere {
  /**
   * The call there, for each scope of the caller that it is bound in (with the
   * `.tfvars` files, and without).
   */
  readonly calls: Map<Scope, CallThere>
  /** The `for_each` of the call, as written. */
  readonly forEach: unknown
}

/** The arguments of a call that are marked, and whether its elements are. The call is
 *  as it is without what the caller was given. */
interface Marks extends Elsewhere {
  readonly args: ReadonlySet<string>
  readonly element: boolean
}

/** Nothing from outside: a call `bindCallArguments` is given no marks for. */
const WRITTEN: FromOutside = { args: new Set(), element: false }

/**
 * A call's `FromOutside`, judged on the caller's text in the caller's scope:
 * an argument reads a root variable (here, or through the caller's own
 * arguments), or it names `each.*` and THIS call's `for_each` (as written)
 * does — never the element the caller itself was called with (E1).
 */
export function callFromOutside(
  args: Iterable<readonly [string, unknown]>,
  forEach: unknown,
  callerScope: Scope,
): FromOutside {
  const element = readsOutside(forEach, callerScope)
  const out = new Set<string>()
  for (const [name, value] of args)
    if (readsOutside(value, callerScope, element)) out.add(name)
  const given = callGiven(args, forEach, callerScope)
  const written = { calls: new Map(), forEach }
  return given === undefined
    ? { args: out, element, written }
    : { args: out, element, written, given }
}

/** What of a call reads a text that the caller was given: as `callFromOutside`. */
function callGiven(
  args: Iterable<readonly [string, unknown]>,
  forEach: unknown,
  callerScope: Scope,
): Marks | undefined {
  const element = readsGiven(forEach, callerScope)
  const out = new Set<string>()
  for (const [name, value] of args)
    if (readsGiven(value, callerScope, element)) out.add(name)
  return element || out.size > 0
    ? { args: out, element, calls: new Map(), forEach }
    : undefined
}

/**
 * One call in another scope of the caller, without what the caller was given
 * (`withoutGiven`), say: what its marked arguments are there. The elements of a
 * call share it, so an argument that names no `each.*` is bound once for all
 * of them, and they get the same value: what reads it reads it once
 * (`mapsRead`, `normalize.ts`). Nothing is worked out before a mark is read.
 */
class CallThere {
  private readonly shared = new Map<string, Later<unknown>>()
  private readonly scope: Later<Scope>
  private readonly element: Later<(el: ForEachElement) => ForEachElement>

  constructor(
    forEach: unknown,
    callerScope: Scope,
    there: (scope: Scope) => Scope,
  ) {
    this.scope = new Later(() => there(callerScope))
    // The element in the same place there; not known where there is none.
    this.element = new Later(() =>
      elementWithout(forEach, callerScope, this.scope.value),
    )
  }

  /** The call of one element there. */
  call(el: ForEachElement): Call {
    return call(this.element.value(el), this.scope.value)
  }

  /** An argument that is the same for each element. */
  same(name: string, value: unknown): Later<unknown> {
    let later = this.shared.get(name)
    if (later === undefined) {
      later = new Later(() =>
        argumentOf(call(UNKNOWN_ELEMENT, this.scope.value), value),
      )
      this.shared.set(name, later)
    }
    return later
  }
}

/**
 * What the arguments of one element of a call are in another scope of the caller
 * (`there`), for later. The marked ones are marked with that, without what the caller
 * was given.
 */
function argumentsIn(
  there: (scope: Scope) => Scope,
  { calls, forEach }: Elsewhere,
  el: ForEachElement,
  callerScope: Scope,
): (name: string, value: unknown) => Later<unknown> {
  const shared =
    calls.get(callerScope) ?? new CallThere(forEach, callerScope, there)
  calls.set(callerScope, shared)
  // This element's call there, made for the first mark that is read.
  const own = new Later(() => shared.call(el))
  return (name, value) =>
    mentionsEach(value)
      ? new Later(() => argumentOf(own.value, value))
      : shared.same(name, value)
}

/**
 * Bind a call's arguments (`var.<name>`) and its element (`each.*`, the
 * pluvian convention of doc 08 tranche 5; none when unkeyed) into the called
 * module's scope, which already holds the module's own defaults and locals.
 * Last, the unknown's name is removed, in case a caller argument has it.
 *
 * With each argument goes the caller's verdict on whether it is written in the
 * `.tf` files (`unwritten.ts`), judged on the caller's text in the caller's
 * scope with this element bound. The module reads the verdict, not the bound
 * value: that is the unknown for a caller variable with no value, and the
 * caller's text for a compound it does not settle — both are judged wrongly
 * in the module's scope. And, from `fromOutside`, the marks of what may be
 * set from outside the `.tf` files (`outside.ts`), for the same reason, and
 * of what reads a text that the caller was given. Such an argument is marked
 * with what it is bound to in the caller's scope without what the caller was
 * given (`without-given.ts`), for later: the same binding, in a scope that
 * differs. The bound value is as it was: the marks are for what reads them.
 *
 * Each is bound as one of the type of the module's variable, with what the call
 * leaves open about it (`bindGiven`).
 *
 * The scope also remembers how to work out the arguments where each single value
 * with a name is a reference (`with-references.ts`), for the rule on secrets in an
 * environment.
 */
export function bindCallArguments(
  moduleScope: Scope,
  args: Iterable<readonly [string, unknown]>,
  el: ForEachElement,
  callerScope: Scope,
  fromOutside: FromOutside = WRITTEN,
): void {
  const c = call(el, callerScope)
  const given = fromOutside.given
  const markOf = given && argumentsIn(withoutGiven, given, el, callerScope)
  // The caller's scope: the marks are bound in that scope without what was
  // given, which `withoutGiven` makes first.
  if (given) moduleScope.set(CALLER, callerScope)
  for (const [name, value] of args) {
    bindGiven(moduleScope, name, argumentOf(c, value), value, callerScope)
    // Only each.* differs between the two scopes, so an argument that never
    // names it is judged without copying the caller's scope.
    const scope = mentionsEach(value) ? c.callScope() : callerScope
    moduleScope.set(argumentVerdict(name), isUnwritten(value, scope))
    if (fromOutside.args.has(name))
      moduleScope.set(argumentFromOutside(name), true)
    if (markOf && given.args.has(name)) {
      const mark = markOf(name, value)
      moduleScope.set(
        argumentGiven(name),
        new Later(() => asVariable(moduleScope, name, mark.value)),
      )
    }
  }
  const written = fromOutside.written ?? {
    calls: new Map(),
    forEach: undefined,
  }
  setWrittenIn(moduleScope, {
    scope: callerScope,
    args: () => {
      const valueOf = argumentsIn(withReferences, written, el, callerScope)
      return Array.from(args, ([name, value]) => [
        name,
        valueOf(name, value).value,
      ])
    },
  })
  // An `unkeyed` element has no each.*: binding a synthetic key would hand the
  // child a literal no rule objects to — a silent pass instead of
  // could-not-evaluate.
  if (!c.element.unkeyed) {
    moduleScope.set('each.value', c.element.value)
    moduleScope.set('each.key', c.element.key)
    if (fromOutside.element) moduleScope.set(ELEMENT_FROM_OUTSIDE, true)
    if (given?.element) moduleScope.set(ELEMENT_GIVEN, true)
  }
  // A root and every module under it share what each text names
  // (`SharedTexts`, `outside.ts`).
  const texts = callerScope.get(TEXTS)
  if (texts !== undefined) moduleScope.set(TEXTS, texts)
  moduleScope.delete(UNKNOWN_KEY)
  // Nor a mark: what reads the marks would give the unknown a value.
  moduleScope.delete(argumentGiven(RESERVED_UNKNOWN_VARIABLE))
}
