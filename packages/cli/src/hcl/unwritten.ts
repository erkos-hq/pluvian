/**
 * Whether a value is shown NOT to be written in the `.tf` files — what
 * `denyLiteral` needs to pass a secret (2.5.0, "the flip"). Anything not shown
 * is could-not-evaluate: an unknown no longer passes by default.
 *
 * Shown, here, means one of:
 *  - a reference to a resource or data source declared in the same module
 *    (`random_password.p.result`, `data.aws_ssm_parameter.s.value`), indexed
 *    or not — what the index is does not matter, the whole object is a value
 *    Terraform computes;
 *  - a root variable with no default (its value comes from outside the `.tf`
 *    files: `.tfvars`, `TF_VAR_*`, `-var`), or one whose default is `null`. This
 *    is asked of a scope without the values of `.tfvars` files
 *    (`without-files.ts`);
 *  - a `var`/`local`/`each` whose value is itself shown, all of it;
 *  - an expression built only from those, `null`, booleans and `""`: function
 *    calls, conditionals, operators. A quoted text or a number anywhere — an
 *    operand, a condition — and it is not shown.
 *
 * A module argument is judged where it is written, in the caller's scope:
 * `bindCallArguments` records the verdict (`argumentVerdict`), and the module
 * reads it instead of the text it was bound to, which names the caller's
 * variables.
 *
 * The expression is read from the text hcl2json keeps (`${…}` as written), by
 * a scanner that accepts only what it knows; everything else is "not shown".
 */
import type { Scope } from './normalize'
import { hasLost } from './object-type'

/**
 * The variable name pluvian reserves for an unknown module argument
 * (`call-args.ts`, `UNKNOWN_ARGUMENT` = `${var.<this>}`). It is never bound in
 * any scope: a declaration of that name would give every unknown a value.
 */
export const RESERVED_UNKNOWN_VARIABLE = '__pluvian_unknown_module_argument__'

/** A reference that never has a value: to the variable named above. */
export const NEVER_KNOWN = '${var.' + RESERVED_UNKNOWN_VARIABLE + '}'

/**
 * A sole `var.x` / `local.y` reference — the forms whose meaning depends on the
 * scope. A module call never passes one on (`call-args.ts`): in a module, such a
 * text is its own.
 */
export const SOLE_SCOPE_REF = /^\$\{\s*(?:var|local)\.[A-Za-z0-9_-]+\s*\}$/

// Scope keys pluvian adds. A `:` cannot appear in a Terraform reference, so
// none of them can be named by one.

/** Set on a root module's scope (`parseTf`): an absent variable is unset there. */
export const ROOT_SCOPE = 'pluvian:root'
/**
 * The resources (`type.name`) and data sources (`data.type.name`) the module
 * declares, as one set: a scope is copied for every `count`/`for_each`
 * instance, and one entry per declaration made those copies grow with the
 * module (1,500 resources × 10 instances: 2.5× slower).
 */
export const DECLARED = 'pluvian:declared'

export function isDeclared(scope: Scope, address: string): boolean {
  const set = scope.get(DECLARED)
  return set instanceof Set && set.has(address)
}

/** The caller's verdict on the argument bound to `var.<name>`. */
export const argumentVerdict = (name: string): string =>
  `pluvian:unwritten:var.${name}`

/**
 * Each `var`/`local` verdict, remembered. `buildScope` puts one here, so the
 * copies of a scope made per `count`/`for_each` instance share it: they differ
 * only in `each.*`/`count.index`, and a verdict that read `each.*` is not kept.
 */
export const MEMO = 'pluvian:memo'

/** How many values and expressions one question may visit: a guard against huge defaults. */
const MAX_VISITS = 10_000
/** How deeply expressions may nest: deeper is not followed (and the stack is safe). */
const MAX_DEPTH = 64
/**
 * Prefix of a remembered expression's key: no `${…}` text and no reference
 * key starts with it.
 */
const EXPRESSION = '\u0001'

interface Walk {
  visits: number
  depth: number
  /** Whether the verdict being worked out read `each.*`. */
  iterated: boolean
  readonly memo: Map<string, boolean>
  readonly active: Set<string>
}

/**
 * For a scope `buildScope` did not make (tests, call scopes, a scope without
 * what the call gave): one memo each.
 */
const memos = new WeakMap<Scope, Map<string, boolean>>()

function memoOf(scope: Scope): Map<string, boolean> {
  const shared = scope.get(MEMO)
  if (shared instanceof Map) return shared as Map<string, boolean>
  let memo = memos.get(scope)
  if (memo === undefined) {
    memo = new Map()
    memos.set(scope, memo)
  }
  return memo
}

export function isUnwritten(raw: unknown, scope: Scope): boolean {
  const w: Walk = {
    visits: 0,
    depth: 0,
    iterated: false,
    memo: memoOf(scope),
    active: new Set(),
  }
  return value(raw, scope, w)
}

function value(v: unknown, scope: Scope, w: Walk): boolean {
  if (++w.visits > MAX_VISITS) return false
  if (v === null || typeof v === 'boolean') return true
  if (typeof v === 'string') return text(v, scope, w)
  // Loops, not `Object.values(…).every`: one call can have a thousand
  // instances, each judging the same large argument; the first written
  // element ends the walk without copying the rest.
  if (Array.isArray(v)) {
    for (const x of v) if (!value(x, scope, w)) return false
    return true
  }
  if (typeof v === 'object') {
    // What it has lost can be a text, which is written all the same.
    if (hasLost(v)) return false
    const o = v as Record<string, unknown>
    for (const k in o)
      if (Object.hasOwn(o, k) && !value(o[k], scope, w)) return false
    return true
  }
  return false // a number, or anything else
}

/**
 * One whole `${…}`, nothing around it; any other text is written. The verdict
 * is remembered by the text (it cannot be mistaken for a reference key: those
 * do not start with `${`), unless it read `each.*`.
 */
function text(s: string, scope: Scope, w: Walk): boolean {
  if (s === '') return true
  if (!s.startsWith('${') || !s.endsWith('}')) return false
  const hit = w.memo.get(s)
  if (hit !== undefined) return hit
  const outer = w.iterated
  w.iterated = false
  try {
    const out = expression(s.slice(2, -1), scope, w)
    if (!w.iterated) w.memo.set(s, out)
    return out
  } finally {
    w.iterated = outer || w.iterated
  }
}

const SPACE = /\s/
/** A traversal: a root and its `.name` / `.0` / `.*` steps (an index is scanned apart). */
const TRAVERSAL = /([A-Za-z_][\w-]*)((?:\s*\.\s*(?:[A-Za-z_][\w-]*|\d+|\*))*)/y
const STEP = /\s*\.\s*(?:[A-Za-z_][\w-]*|\d+|\*)/y
const OPERATOR = new Set([...'!=&|<>+-*/'])
const OPENS: Record<string, string> = { '(': ')', '[': ']', '{': '}' }
/** An object key that is a name: an identifier, or quoted text with no template. */
const KEY = /^(?:[A-Za-z_][\w-]*|"[^"\\$%{}]*")$/

/** Where a plain string (no escape, no template) that opens at `open` closes; -1 otherwise. */
function stringEnd(body: string, open: number): number {
  for (let i = open + 1; i < body.length; i++) {
    const c = body[i] as string
    if (c === '"') return i
    if ('\\$%{}'.includes(c)) return -1
  }
  return -1
}

/**
 * The positions of the characters `wanted` at the top level of `body` (outside
 * brackets and strings); `undefined` when a string is not plain or a bracket
 * does not close.
 */
function topLevel(body: string, wanted: string): number[] | undefined {
  const found: number[] = []
  const closers: string[] = []
  for (let i = 0; i < body.length; i++) {
    const c = body[i] as string
    if (c === '"') {
      i = stringEnd(body, i)
      if (i < 0) return undefined
    } else if (OPENS[c] !== undefined) closers.push(OPENS[c] as string)
    else if (c === ')' || c === ']' || c === '}') {
      if (closers.pop() !== c) return undefined
    } else if (closers.length === 0 && wanted.includes(c)) found.push(i)
  }
  return closers.length === 0 ? found : undefined
}

/** Where the bracket that opens at `open` closes; -1 if a string is not plain or it does not close. */
function closing(body: string, open: number): number {
  const closers: string[] = []
  for (let i = open; i < body.length; i++) {
    const c = body[i] as string
    if (c === '"') {
      i = stringEnd(body, i)
      if (i < 0) return -1
    } else if (OPENS[c] !== undefined) closers.push(OPENS[c] as string)
    else if (c === ')' || c === ']' || c === '}') {
      if (closers.pop() !== c) return -1
      if (closers.length === 0) return i
    }
  }
  return -1
}

/** The parts between top-level `separators`, trimmed, empty ones dropped. */
function parts(body: string, separators: string): string[] | undefined {
  const at = topLevel(body, separators)
  if (at === undefined) return undefined
  const out: string[] = []
  let from = 0
  for (const i of [...at, body.length]) {
    const part = body.slice(from, i).trim()
    if (part !== '') out.push(part)
    from = i + 1
  }
  return out
}

/**
 * An expression: a conditional is judged by its branches — its condition never
 * reaches the value — anything else by its operands. Quoted text, a number,
 * `$`, `%`, a heredoc or a comment anywhere it is judged: not shown.
 */
function expression(body: string, scope: Scope, w: Walk): boolean {
  if (++w.visits > MAX_VISITS || w.depth >= MAX_DEPTH) return false
  // Remembered unless it read `each.*`: an argument naming `each.value` is
  // judged again for every instance, but its other branches only once.
  const key = EXPRESSION + body
  const hit = w.memo.get(key)
  if (hit !== undefined) return hit
  const outer = w.iterated
  w.iterated = false
  w.depth++
  try {
    const out = conditional(body, scope, w)
    if (!w.iterated) w.memo.set(key, out)
    return out
  } finally {
    w.depth--
    w.iterated = outer || w.iterated
  }
}

function conditional(body: string, scope: Scope, w: Walk): boolean {
  if (body.trim() === '' || /<<|#|\/\/|\/\*|::/.test(body)) return false
  const marks = topLevel(body, '?:')
  if (marks === undefined) return false
  if (marks.length === 0) return operands(body, scope, w)
  if (body[marks[0] as number] !== '?') return false
  let open = 0
  for (const i of marks) {
    open += body[i] === '?' ? 1 : -1
    if (open === 0)
      return (
        expression(body.slice((marks[0] as number) + 1, i), scope, w) &&
        expression(body.slice(i + 1), scope, w)
      )
  }
  return false // a `?` with no `:`
}

/**
 * Each element of a tuple or argument of a call (split on `,`: a newline
 * inside brackets means nothing), or entry of an object (`,` or a newline).
 */
function each(
  inner: string,
  separators: string,
  judge: (part: string) => boolean,
): boolean {
  const list = parts(inner, separators)
  return list !== undefined && list.every(judge)
}

/** An object entry: a key that is a name, `=` or `:`, a value judged. */
function entry(part: string, scope: Scope, w: Walk): boolean {
  const at = topLevel(part, '=:')
  const i = at?.find(
    (j) => part[j] === ':' || !'=!<>'.includes(part[j + 1] ?? ''),
  )
  if (i === undefined) return false
  if (part[i] === '=' && '=!<>'.includes(part[i - 1] ?? '')) return false
  return (
    KEY.test(part.slice(0, i).trim()) && expression(part.slice(i + 1), scope, w)
  )
}

/**
 * A sequence of operands and operators, with no conditional at the top level.
 * Operators' results are computed from their operands: arithmetic on
 * references, or a boolean — neither is text written in the file.
 */
function operands(body: string, scope: Scope, w: Walk): boolean {
  let i = 0
  let afterOperand = false // a `[` here indexes, and a `.` steps into, it
  while (i < body.length) {
    const ch = body[i] as string
    if (SPACE.test(ch)) {
      i++
      continue
    }
    if (ch === '.' && afterOperand) {
      STEP.lastIndex = i
      if (!STEP.test(body)) return false
      i = STEP.lastIndex
      continue
    }
    if (OPENS[ch] !== undefined) {
      const end = closing(body, i)
      if (end < 0) return false
      const inner = body.slice(i + 1, end)
      // An index: what it holds does not matter, the whole object is judged.
      const ok =
        ch === '[' && afterOperand
          ? true
          : ch === '{'
            ? each(inner, ',\n', (p) => entry(p, scope, w))
            : ch === '['
              ? each(inner, ',', (p) => expression(p, scope, w))
              : expression(inner, scope, w) // a group
      if (!ok) return false
      i = end + 1
      afterOperand = true
      continue
    }
    if (ch === '"') {
      if (body[i + 1] !== '"') return false // only "" is no text
      i += 2
      afterOperand = true
      continue
    }
    TRAVERSAL.lastIndex = i
    const m = TRAVERSAL.exec(body)
    if (m) {
      i = TRAVERSAL.lastIndex
      let j = i
      while (j < body.length && SPACE.test(body[j] as string)) j++
      if (body[j] === '(' && m[2] === '') {
        // A function: each argument is judged.
        const end = closing(body, j)
        if (end < 0) return false
        if (!each(body.slice(j + 1, end), ',', (p) => expression(p, scope, w)))
          return false
        i = end + 1
        afterOperand = true
        continue
      }
      const steps = (m[2] as string)
        .split('.')
        .map((s) => s.trim())
        .filter((s) => s !== '')
      if (!reference(m[1] as string, steps, scope, w)) return false
      afterOperand = true
      continue
    }
    if (OPERATOR.has(ch)) {
      i++
      afterOperand = false
      continue
    }
    return false
  }
  return true
}

function reference(
  root: string,
  steps: readonly string[],
  scope: Scope,
  w: Walk,
): boolean {
  const first = steps[0]
  switch (root) {
    case 'true':
    case 'false':
    case 'null':
      return steps.length === 0
    case 'var':
    case 'local':
      return first !== undefined && bound(`${root}.${first}`, scope, w)
    case 'each':
      return (
        (first === 'value' || first === 'key') &&
        bound(`each.${first}`, scope, w)
      )
    case 'data':
      return (
        steps.length >= 2 &&
        isDeclared(scope, `data.${first}.${steps[1] as string}`)
      )
    default:
      // A resource declared in this module. Anything else — a dynamic block's
      // iterator, a `for` variable, `module`, `path`, `self`, `count`,
      // `terraform` — is not shown.
      return first !== undefined && isDeclared(scope, `${root}.${first}`)
  }
}

/** A `var` / `local` / `each.*` reference, by what the scope says about it. */
function bound(key: string, scope: Scope, w: Walk): boolean {
  if (key === `var.${RESERVED_UNKNOWN_VARIABLE}`) return false
  if (key.startsWith('var.')) {
    const verdict = scope.get(argumentVerdict(key.slice(4)))
    if (typeof verdict === 'boolean') return verdict
  }
  const iteration = key.startsWith('each.')
  if (iteration) w.iterated = true
  if (!scope.has(key)) return key.startsWith('var.') && scope.has(ROOT_SCOPE)
  const hit = iteration ? undefined : w.memo.get(key)
  if (hit !== undefined) return hit
  if (w.active.has(key)) return false // a cycle
  w.active.add(key)
  const outer = w.iterated
  w.iterated = false
  try {
    const out = value(scope.get(key), scope, w)
    if (!w.iterated && !iteration) w.memo.set(key, out)
    return out
  } finally {
    w.iterated = outer || w.iterated || iteration
    w.active.delete(key)
  }
}
