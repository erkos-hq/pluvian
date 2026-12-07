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
 * is left as written; one written as a template is the call's text, which
 * the child never evaluates or follows — `imports.ts`, 7c gate round 5):
 *
 *  1. Keyed call: `each.key`, `each.value` and `each.value.<field>` are
 *     replaced by this element (a whole-value reference by the element, a
 *     reference inside a string by its text when that is a plain scalar). The
 *     element — key and value — is caller text (`for_each = { a = var.cfg }`)
 *     and is resolved in the caller's scope first.
 *  2. What still names `each.*` or `count.index` (a function call, a ternary,
 *     a missing field, a directive, an escape) is evaluated now, against this
 *     element and the caller's scope (`settleIteration`); if it does not
 *     settle to a plain literal it becomes `MAYBE_CONSTANT_VALUE` where an
 *     operand or a branch's value may be a constant written in the file, and
 *     `UNKNOWN_ARGUMENT` otherwise (7c security gate round 24, the user's
 *     decision).
 *  3. An unkeyed call (no `for_each`, or an unresolvable one) has no element:
 *     its `each.*` names nothing, but the caller's values the argument's
 *     branches name are read the same way as in (2) — `var.c ? each.value :
 *     local.fallback` may be the constant (7c gates round 25).
 *  4. The caller's `var`/`local` refs resolve in the caller's scope, inside
 *     lists and maps too; a sole ref with no value there is `UNKNOWN_ARGUMENT`,
 *     never the child's variable of the same name. A resource ref — written
 *     as the argument, or the value of a sole ref — is passed on as written:
 *     the child looks it up in the caller's instance (`imports.ts`, n4).
 *     A compound expression that does not settle to a plain value
 *     (`merge(var.tags, …)`, `var.env == "prd" ? … : …`) is kept as written:
 *     the child reads the resource refs in it, and records it as the call's
 *     text, which no evaluator reads in the CHILD's scope (`imports.ts`,
 *     `writtenByCall`: its `var`/`local` refs are the caller's). A map key is
 *     kept as written too (resolving it here could merge two keys into one
 *     element); one written as a template is the call's text as well.
 *  5. Bounded: each sole ref (per hops left; aliases of one value share it)
 *     and each compound caller expression is resolved once per caller scope
 *     (remembered), an element is shared, not copied, and an argument whose
 *     expanded value passes `MAX_SIZE` is unknown. What names `each.*` depends
 *     on the element, so it is worked out per call. The unknown's name is
 *     never bound in any scope (`buildScope`, `bindCallArguments`, the call
 *     scope), so it can never get a value.
 */
import { markOwnIteration, provenanceOf, type Provenance } from './imports'
import {
  MAYBE_CONSTANT_VALUE,
  RESERVED_MAYBE_CONSTANT_VARIABLE,
  RESERVED_UNKNOWN_VARIABLE,
  carryConversion,
  declaredValue,
  elementsWrittenBy,
  mayHoldConstant,
  settledIn,
  unknownOf,
  resolveRaw,
  type ForEachElement,
  type Scope,
  type Settled,
} from './normalize'
import { asTemplateText, readOnce } from './template'

/**
 * An argument whose value cannot be known statically. A reference to a
 * variable no scope defines: every resolver already reports it as unresolved
 * (could-not-evaluate), the association index treats it as an unresolvable
 * var chain (never a bogus resource ref), and it overrides the child's default.
 */
export const UNKNOWN_ARGUMENT = '${var.' + RESERVED_UNKNOWN_VARIABLE + '}'

/** The scope key the unknown names. Never bound (see `RESERVED_UNKNOWN_VARIABLE`). */
const UNKNOWN_KEY = `var.${RESERVED_UNKNOWN_VARIABLE}`
/** The scope key the unknown that may be a constant names (`MAYBE_CONSTANT_VALUE`). */
const MAYBE_KEY = `var.${RESERVED_MAYBE_CONSTANT_VARIABLE}`

/** `${each.key}`, `${each.value}`, `${each.value.<field>}` — not `$${…}` (an escaped literal). */
const EACH_REF = /(?<!\$)\$\{\s*each\.(key|value)(?:\.([A-Za-z0-9_-]+))?\s*\}/g
/** The same reference as the whole value. */
const EACH_REF_WHOLE = /^\$\{\s*each\.(key|value)(?:\.([A-Za-z0-9_-]+))?\s*\}$/
/**
 * Whether a text holds such a reference: a long argument with none is read
 * once for all the elements, not again for each (7c gates round 24).
 */
const namesElement = readOnce((s) => s.search(EACH_REF) !== -1)
/** A sole `var.x` / `local.y` reference — the forms whose meaning depends on the scope. */
const SOLE_SCOPE_REF = /^\$\{\s*(?:var|local)\.[A-Za-z0-9_-]+\s*\}$/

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

/**
 * A value that can be spliced into a string as text. A number keeps
 * JavaScript's text, as on `main`, even where Terraform writes it otherwise
 * (`1e21`): unknown here hid a constant from `denyLiteral` (7c gates round
 * 15; ROADMAP: a number spliced into a module argument).
 */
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
 * template counts too: it is settled in the caller like any other, and its
 * value, literal text that holds `${` / `%{`, is stored escaped
 * (`storedLiteral`). The opener and the name may be in different places: this
 * errs on the safe side (settled here, or unknown).
 */
const mentionsIteration = readOnce(
  (s): boolean => (s.includes('${') || s.includes('%{')) && ITERATION.test(s),
)

/**
 * A resolved literal as a raw scope value that reads back as itself — text
 * written with the template escape (`asTemplateText`); `undefined` for
 * anything else. Text holding `$` or `%` was refused, so the child read the
 * caller's conditional as unknown, and the text `${x}` bound raw would read
 * as a reference (7c security gate round 18). A raw value is read whole, so
 * a `$` at its end joins nothing; text spliced into a string still needs
 * `isInertText`. A list's items are not all text: a list a function built
 * may hold an item still as written (`concat(local.r, [])` keeps
 * `${var.a}`), so an item holding `$` or `%` makes the list unknown (7c
 * gates round 19: escaped, a live reference became text).
 */
function storedLiteral(v: unknown): unknown {
  const scalar = (x: unknown): boolean =>
    typeof x === 'number' || typeof x === 'boolean'
  if (typeof v === 'string') return asTemplateText(v)
  if (!Array.isArray(v)) return scalar(v) ? v : undefined
  return v.every((x) => scalar(x) || (typeof x === 'string' && isInertText(x)))
    ? v
    : undefined
}

// ── Sized values ──────────────────────────────────────────────────────────

/** A value resolved for the child, with its expanded size (see `MAX_SIZE`). */
interface Sized {
  readonly value: unknown
  readonly size: number
}

const one = (value: unknown): Sized => ({ value, size: 1 })
const UNKNOWN: Sized = one(UNKNOWN_ARGUMENT)
const MAYBE_CONSTANT: Sized = one(MAYBE_CONSTANT_VALUE)

/**
 * What text naming an iteration that does not settle becomes: the unknown
 * that may be a constant when an operand of it is one (`unknownOf`; 7c
 * security gate round 24 — `count.index == 0 ? "hunter2" : var.pw` passed).
 */
const unknownFor = (text: string): Sized =>
  unknownOf(text) === MAYBE_CONSTANT_VALUE ? MAYBE_CONSTANT : UNKNOWN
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

/** A literal `settledIn` found, if it is inert; what `orElse` gives otherwise. */
function literalOr(v: unknown, orElse: () => Sized): Sized {
  const lit = storedLiteral(v)
  if (lit === undefined) return orElse()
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
  /**
   * The text passed on as written that may be a constant, read here
   * (`passedConstant`, `ImportTable.constant`).
   */
  readonly constant: Set<string>
}

/**
 * Per caller scope, each sole ref (per hops left) and each compound
 * expression resolved once (neither depends on the call's element). A scope
 * is only written while it is built (`buildScope`, then `bindCallArguments`
 * and `withImports`), before it serves as a caller scope, so a remembered
 * result never goes stale.
 */
const memos = new WeakMap<Scope, Memo>()

function memoOf(scope: Scope): Memo {
  let m = memos.get(scope)
  if (m === undefined) {
    m = { done: new Map(), active: new Set(), constant: new Set() }
    memos.set(scope, m)
  }
  return m
}

/**
 * Whether `text`, which a call from `callerScope` passed on as written, may
 * be a constant written in the caller's file — as `compound` and `passKey`
 * read it there, with the provenance of whoever wrote it (7c security gate
 * round 24, the user's decision). `parse.ts` hands this to the module as
 * `ImportContext.constantInCaller`. Round 25: it was read again in
 * `parse.ts` with no writer, so a module's own argument that read the same
 * as its call's text took that text's answer.
 */
export function passedConstant(callerScope: Scope, text: string): boolean {
  return memos.get(callerScope)?.constant.has(text) === true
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

/**
 * One resource ref as a whole value, with at most a literal index:
 * `${aws_kms_key.main.arn}`, `${aws_s3_bucket.data["a"].id}`. Not `data.`,
 * `module.` or the other non-resource prefixes, and not a computed index
 * (`[var.k]` would be read in the child's scope).
 */
const WHOLE_RESOURCE_REF =
  /^\$\{(?!(?:var|local|data|module|each|count|path|self|terraform)\.)[a-z][a-z0-9_]*\.[A-Za-z0-9_-]+(?:\[(?:"[^"\\$%]*"|\d+)\])?(?:\.[A-Za-z0-9_-]+)*\}$/

/**
 * The value a sole ref's chain ends at, as written — when it is one resource
 * ref (`WHOLE_RESOURCE_REF`); `undefined` otherwise. Passed on like a written
 * one: the child looks it up where it was written (`imports.ts`, n4).
 */
function resourceRefAt(ref: string, scope: Scope): string | undefined {
  const last = ALIAS.exec(lastAlias(ref, scope))
  const v = last === null ? undefined : scope.get(`${last[1]}.${last[2]}`)
  return typeof v === 'string' && WHOLE_RESOURCE_REF.test(v) ? v : undefined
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
    // Who wrote what the chain ends at: the call's text, for a variable it
    // bound (`resolveRaw`'s `from`).
    const from: { provenance: Provenance } = { provenance: 'unknown' }
    const raw = resolveRaw(ref, scope, 8, from)
    const passed = raw === undefined ? resourceRefAt(ref, scope) : undefined
    const out =
      raw !== undefined && hops > 0
        ? inCaller(raw, scope, hops - 1, from.provenance)
        : passed !== undefined
          ? one(passed)
          : settledRef(ref, scope, hops)
    m.done.set(key, out)
    return out
  } finally {
    m.active.delete(ref)
  }
}

/** A sole ref read here once: its literal, else what `unsettled` makes of it. */
function settledRef(ref: string, scope: Scope, hops: number): Sized {
  const s = settledIn(ref, scope, 'own')
  return literalOr(s.literal, () => unsettled(ref, scope, hops, s))
}

/**
 * A sole ref whose chain ends at text that does not settle and may be a
 * constant written in the file — a conditional with a constant operand, a
 * directive splicing nothing in (`mayHoldConstant`): that text, as the call
 * passes it written in place (`inCaller`). The module reads whether it is
 * hardcoded, and never evaluates it (`writtenByCall`). It was unknown, which
 * reads as a reference, and `denyLiteral` passed a hardcoded `local` passed
 * into a module (7c gates round 24; `main` flagged it, reading a directive as
 * its text). So is text a branch of which names such a constant, read here
 * (`s`, `settledIn`: a caller's local, or what this module's caller read of
 * its text — 7c security gate round 24, the user's decision). Any other text
 * stays unknown: a `data.`/`module.` ref or one with a computed index would
 * be read where the module is.
 */
function unsettled(ref: string, scope: Scope, hops: number, s: Settled): Sized {
  const end = lastAlias(ref, scope)
  if (end === MAYBE_CONSTANT_VALUE) return one(end)
  const last = ALIAS.exec(end)
  const key = last === null ? undefined : `${last[1]}.${last[2]}`
  const v = key === undefined ? undefined : scope.get(key)
  return key !== undefined &&
    typeof v === 'string' &&
    hops > 0 &&
    (mayHoldConstant(v) || s.mayBeConstant)
    ? inCaller(v, scope, hops - 1, provenanceOf(scope, key))
    : UNKNOWN
}

/**
 * A compound expression written by `provenance`, evaluated in `scope` once.
 * One that does not settle is kept as written — recorded where it may be a
 * constant (`passedConstant`); one naming `each.*`/`count.index` is unknown
 * (`settleIteration`) — never raw text a child would read against its own
 * iteration.
 */
function compound(text: string, scope: Scope, provenance: Provenance): Sized {
  const m = memoOf(scope)
  const key = `${provenance}\0${text}`
  const hit = m.done.get(key)
  if (hit !== undefined) return hit
  const s = settledIn(text, scope, provenance)
  const out = mentionsIteration(text)
    ? settleIteration(text, s)
    : literalOr(s.literal, () => one(text))
  if (out.value === text && s.mayBeConstant) m.constant.add(text)
  m.done.set(key, out)
  return out
}

/**
 * Text naming an iteration, as `settledIn` read it: its literal, else the
 * unknown — the one that may be a constant where an operand is written in
 * the file (`unknownFor`), or a branch names a value that is (7c security
 * gate round 24, the user's decision: `var.c ? each.value : var.pw` passed).
 */
function settleIteration(text: string, s: Settled): Sized {
  return literalOr(s.literal, () =>
    s.mayBeConstant ? MAYBE_CONSTANT : unknownFor(text),
  )
}

/**
 * A map key the call passes as written, recorded where it may be a constant
 * (`passedConstant`), read once a scope: it becomes a module's `each.key`
 * (7c gates round 25). One naming an iteration is not read here: in the
 * call's own argument it is settled with the call's element (`ownKey`); in
 * text the caller's call passed, the element it names is that call's.
 */
function passKey(k: string, scope: Scope, provenance: Provenance): string {
  if ((!k.includes('${') && !k.includes('%{')) || mentionsIteration(k)) return k
  const m = memoOf(scope)
  const key = `k${provenance}\0${k}`
  if (m.done.has(key)) return k
  m.done.set(key, UNKNOWN)
  const s = settledIn(k, scope, provenance)
  if (s.literal !== undefined || s.mayBeConstant) m.constant.add(k)
  return k
}

/**
 * Resolve the caller's `var`/`local` refs in the CALLER's scope, at every
 * depth (inside lists and maps, and inside what a ref resolves to). Raw, they
 * would be read later against the child's variables of the same name. A sole
 * ref with no value here is unknown — never the child's variable of that
 * name. A resource/data/module ref written as the argument, or as an element
 * of a list (also a list a `local` holds), is passed on as a ref, and so is a
 * sole ref whose value is one resource ref (`local.kms` =
 * `aws_kms_key.main.arn`, `resourceRefAt`): the child looks a resource ref up
 * in the instance that wrote it (`imports.ts`, n4). A sole ref whose value is
 * a data/module ref, or a ref with a computed index, stays unknown (nothing
 * re-scopes those). Caller text that names `each.*`/`count.index` (an element
 * value, a local) is the caller's own iteration: settled here, or unknown. A
 * compound string that does not settle is kept raw: the child never evaluates
 * it (`imports.ts`, `writtenByCall`). `provenance` is who wrote `v`: text the
 * caller's own call bound (`caller`) is never read here either — only
 * whether it may be a constant, as its caller read it (7c gates round 25:
 * read by value, the caller's own text that read the same was the call's).
 */
function inCaller(
  v: unknown,
  scope: Scope,
  hops: number,
  provenance: Provenance,
): Sized {
  if (typeof v === 'string') {
    // Passed on as it is (one that may be a constant, `unsettled`).
    if (v === UNKNOWN_ARGUMENT) return UNKNOWN
    if (mentionsIteration(v)) return compound(v, scope, provenance)
    // A directive is text that reads values too: hcl2json writes
    // `"${var.c ? each.key : "x"}"` as `%{if var.c}…%{endif}` (7c gates
    // round 26: passed on unread, a key that may be a constant was the plain
    // unknown at the next call, and `denyLiteral` passed).
    if (!v.includes('${') && !v.includes('%{')) return one(v)
    if (provenance !== 'caller' && SOLE_SCOPE_REF.test(v))
      return soleRef(v, scope, hops)
    // No caller var/local: resource/data/module refs, `path.*`, a function
    // of literals — passed on as written.
    if (!/\b(var|local)\./.test(v)) return one(v)
    return compound(v, scope, provenance)
  }
  if (Array.isArray(v))
    return list(v.map((x) => inCaller(x, scope, hops, provenance)))
  if (isPlainObject(v))
    return map(
      Object.entries(v).map(
        ([k, x]) =>
          [
            passKey(k, scope, provenance),
            inCaller(x, scope, hops, provenance),
          ] as const,
      ),
    )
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

/**
 * A resolved key, as `each.key` text: a plain scalar's text; else the
 * unknown — the one that may be a constant where the caller recorded the
 * key so (`passedConstant`: 7c test gate round 26, a hardcoded key the
 * call's caller wrote as `"${local.key}"` passed `denyLiteral` through a call
 * made inside the module).
 */
function keyText(k: unknown, scope: Scope): string {
  if (typeof k === 'number' || typeof k === 'boolean') return String(k)
  if (typeof k === 'string' && !k.includes('${') && !k.includes('%{')) return k
  return typeof k === 'string' &&
    (k === MAYBE_CONSTANT_VALUE || passedConstant(scope, k))
    ? MAYBE_CONSTANT_VALUE
    : UNKNOWN_ARGUMENT
}

/**
 * A call's element and scopes. The element was written where the call's
 * `for_each` collection was (`elementsWrittenBy`): a collection the caller's
 * own call passed is that call's text, never read in the caller (7c gates
 * round 25: read there by `each.value`, the caller's own constant chose).
 * The call's scope binds `each.value` as written, so what it names is read
 * with whoever wrote that (7c gates round 26: `{ a = var.cidr }` written in
 * the module, bound already resolved to the call's text and marked the
 * module's own, read that text with the module's names). What is bound into
 * the called module is resolved (`value`).
 */
function call(el: ForEachElement, callerScope: Scope, forEach?: unknown): Call {
  const writer: Provenance =
    forEach === undefined ? 'own' : elementsWrittenBy(forEach, callerScope)
  const value = el.unkeyed
    ? UNKNOWN
    : inCaller(el.value, callerScope, MAX_HOPS, writer)
  const element: ForEachElement = el.unkeyed
    ? el
    : {
        ...el,
        key: keyText(
          inCaller(el.key, callerScope, MAX_HOPS, writer).value,
          callerScope,
        ),
        // Past MAX_SIZE this is TOO_BIG, whose value is the unknown.
        value: value.value,
      }
  let scope: Scope | undefined
  const callScope = (): Scope => {
    if (scope !== undefined) return scope
    scope = new Map(callerScope)
    scope.delete(UNKNOWN_KEY)
    scope.delete(MAYBE_KEY)
    scope.delete('each.key')
    scope.delete('each.value')
    if (!element.unkeyed) {
      scope.set('each.key', element.key)
      scope.set('each.value', el.value)
    }
    markOwnIteration(scope, writer)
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
  // A part of a value that may be a constant may be one.
  if (v === MAYBE_CONSTANT_VALUE) return one(v)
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
    if (namesElement(v))
      v = v.replace(
        EACH_REF,
        (ref, which: string, field?: string) =>
          asText(part(c, which, field)?.value) ?? ref,
      )
  }
  // The argument is the caller's own text; an unkeyed call has no element,
  // but the caller's values its branches name are read all the same (7c
  // gates round 25: read as text alone, `local.fallback` passed).
  if (mentionsIteration(v))
    return settleIteration(v, settledIn(v, c.callScope(), 'own'))
  return inCaller(v, c.callerScope, MAX_HOPS, 'own')
}

/**
 * A map key of the call's own argument. One naming the call's element is
 * read with it, as a value is (`ownText`): the text it settles to, or the
 * text with the element written in that the call passes as written
 * (recorded where it may be a constant, as a value's is); one that names
 * the iteration still, in the unknown it became, is kept as written and
 * recorded where it may be a constant (7c quality gate round 26: left as
 * written, `"${each.key}-S3cret"` named nothing in the module, and passed
 * `denyLiteral`). Any other key is passed as written (`passKey`).
 */
function ownKey(k: string, c: Call): string {
  if (!mentionsIteration(k)) return passKey(k, c.callerScope, 'own')
  const v = ownText(k, c).value
  if (typeof v === 'number' || typeof v === 'boolean') return String(v)
  if (
    typeof v === 'string' &&
    v !== UNKNOWN_ARGUMENT &&
    v !== MAYBE_CONSTANT_VALUE
  )
    return v
  if (v === MAYBE_CONSTANT_VALUE) memoOf(c.callerScope).constant.add(k)
  return k
}

/** Walk the argument once; an inserted element is shared, never copied or walked. */
function own(v: unknown, c: Call): Sized {
  if (typeof v === 'string') return ownText(v, c)
  if (Array.isArray(v)) return list(v.map((x) => own(x, c)))
  if (isPlainObject(v)) {
    const entries = Object.entries(v)
    const keys = entries.map(([k]) => ownKey(k, c))
    // Keys settled to one text are kept as written: which entry Terraform
    // keeps is not known here (hcl2json sorts a map's keys).
    const seen = new Map<string, number>()
    for (const k of keys) seen.set(k, (seen.get(k) ?? 0) + 1)
    return map(
      entries.map(
        ([k, x], i) =>
          [(seen.get(keys[i]!) ?? 0) > 1 ? k : keys[i]!, own(x, c)] as const,
      ),
    )
  }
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
  forEach?: unknown,
): unknown {
  return argumentOf(call(el, callerScope, forEach), value)
}

/**
 * Bind a call's arguments (`var.<name>`) and its element (`each.*`, the
 * pluvian convention of doc 08 tranche 5; none when unkeyed) into the called
 * module's scope, which already holds the module's own defaults and locals.
 * An argument is converted to the variable's declared type, as Terraform
 * converts it (`declaredValue`: `"1.0"` for a `number` is 1). An argument
 * that is a caller's value of a declared type carries that type into the
 * module (`carryConversion`; `forEach` is the call's own, for `each.value`),
 * so `==` reads it as Terraform does. Last, the unknown's name is removed,
 * in case a caller argument has it.
 */
export function bindCallArguments(
  moduleScope: Scope,
  args: Iterable<readonly [string, unknown]>,
  el: ForEachElement,
  callerScope: Scope,
  forEach?: unknown,
): void {
  const c = call(el, callerScope, forEach)
  for (const [name, value] of args) {
    const arg = argumentOf(c, value)
    moduleScope.set(`var.${name}`, declaredValue(moduleScope, name, arg))
    carryConversion(moduleScope, name, value, arg, callerScope, forEach, el)
  }
  // An `unkeyed` element has no each.*: binding a synthetic key would hand the
  // child a literal no rule objects to — a silent pass instead of
  // could-not-evaluate.
  if (!c.element.unkeyed) {
    moduleScope.set('each.value', c.element.value)
    moduleScope.set('each.key', c.element.key)
  }
  moduleScope.delete(UNKNOWN_KEY)
  moduleScope.delete(MAYBE_KEY)
}
