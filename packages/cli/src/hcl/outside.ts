/**
 * Whether a value may be set from outside the `.tf` files: it reads a root
 * module variable. What pluvian knows of a root variable, its default or what a
 * `.tfvars` file gives (`var-files.ts`), is not its value when `-var`,
 * `-var-file` or `TF_VAR_*` sets it, and pluvian sees none of them — so it
 * must not decide which branch of a conditional is a resource link (2.5.0
 * dogfood review, fix 6) — and, planned, a `count` (ROADMAP,
 * "Resources a root never creates are checked as if created"). A branch that
 * is a plain value still takes the value pluvian knows.
 *
 * A module's own variable is written: in the call, or as its default (only a
 * call can override that). But the call may pass a root variable on
 * (`first = var.first`), and the module scope holds the value it resolved to,
 * which looks written. So `bindCallArguments` records, per argument, whether
 * the caller's text reads from outside (`argumentFromOutside`), and whether
 * the call's `for_each` does (`ELEMENT_FROM_OUTSIDE`, for `each.*`); the
 * module reads those marks, as it reads `argumentVerdict` (`unwritten.ts`).
 * A resource with a `for_each` sets `ELEMENT_FROM_OUTSIDE` again for its own
 * elements (`normalize.ts`).
 *
 * The same walk answers a second question (`readsGiven`): whether a value
 * reads a text that the call of this module gave. A call can give a variable
 * a text that the caller does not work out. The names in it are the caller's,
 * and the module can have a variable or a local of the same name: what the
 * module works out with such a text is not what Terraform gives (ROADMAP,
 * "Compound module-call arguments in the caller's scope"). A variable holds
 * such a text where its value has an expression (`holdsExpression`): a
 * default and a `.tfvars` file have none. The module can pass it on to a
 * module that it calls, and the value that this one gets can look written.
 * So `bindCallArguments` marks each argument whose text reads one
 * (`argumentGiven`, and `ELEMENT_GIVEN` for `each.*`), with the argument as
 * it is without such a text (`without-given.ts`). What says which environment
 * or region a resource is in reads the marks (`normalize.ts`): a rule that
 * goes by one must not go by a name that pluvian made up. So does the value of
 * an attribute (`isGiven`): the names in it are looked for among the resources.
 *
 * This walk says yes for a whole variable, where one part of it is such a
 * text. So a yes is no more than a reason to look: the value is then worked
 * out without what was given (`withoutGiven`), which says whether the part
 * that is read is one.
 */
import type { Scope } from './normalize'
import { ROOT_SCOPE } from './unwritten'

/**
 * Scope key: the caller's argument bound to `var.<name>` reads from outside.
 */
export const argumentFromOutside = (name: string): string =>
  `pluvian:outside:var.${name}`

/**
 * Scope key: the `for_each` that sets `each.*` reads from outside, so
 * `each.*` does — a module call's (`bindCallArguments`) or a resource's own
 * (`normalize.ts`, which also sets it for an element it cannot resolve).
 */
export const ELEMENT_FROM_OUTSIDE = 'pluvian:outside:each'

/**
 * Scope key: the caller's argument bound to `var.<name>` reads a text that
 * the caller itself was given, so what the variable holds was worked out with
 * the caller's names. Set where it does, to the argument as it is bound
 * without what the caller was given (`bindCallArguments`), worked out when it
 * is first read (`Later`, `without-given.ts`): a text in it with an
 * expression is not known, and no name in it is one of the module that reads
 * it.
 */
export const argumentGiven = (name: string): string =>
  `pluvian:given:var.${name}`

/**
 * Scope key: the `for_each` that sets `each.*` reads such a text. Of a module
 * call it is `true`: the module has no use for the element itself. A resource
 * sets it for its own elements (`normalize.ts`): `false`, or the element as
 * it is without what the module was given, for later.
 */
export const ELEMENT_GIVEN = 'pluvian:given:each'

/**
 * Scope key: the values are of a `dynamic` block whose elements the call of the
 * module gave, in full or in part. It holds the texts that are given.
 */
export const CONTENT_GIVEN = 'pluvian:given:content'

/**
 * The texts of the values of a `dynamic` block that the call of the module gave.
 * One that the module wrote, with the same text as one of those, counts as given:
 * that is only less certain.
 */
export class GivenTexts {
  private readonly texts = new Set<unknown>()
  /** What each list and map was compared with: many values can have the same. */
  private readonly compared = new Map<object, unknown>()
  has(text: unknown): boolean {
    return this.texts.has(text)
  }
  /** Adds each text in `here` that has another value in the same place of
   *  `there`, which is `here` without what was given (`without-given.ts`). */
  add(here: unknown, there: unknown): void {
    if (here === there) return
    if (typeof here === 'string') this.texts.add(here)
    if (here === null || typeof here !== 'object') return
    if (this.compared.has(here) && this.compared.get(here) === there) return
    this.compared.set(here, there)
    const others = Object(there) as Record<string, unknown>
    for (const [k, v] of Object.entries(here)) this.add(v, others[k])
  }
}

export const isGivenContent = (raw: unknown, scope: Scope): boolean => {
  const given = scope.get(CONTENT_GIVEN)
  return given instanceof GivenTexts && given.has(raw)
}

/** Whether a scope's `each.*` is marked, whatever the mark holds. */
const elementGiven = (scope: Scope): boolean => {
  const mark = scope.get(ELEMENT_GIVEN)
  return mark !== undefined && mark !== false
}

/**
 * What `holdsExpression` found in a list or a map. The instances of a module
 * get the same one where the call gives it by a reference.
 */
const expressionsHeld = new WeakMap<object, boolean>()

/**
 * Whether a value holds an expression, at any depth, in a text or in a key. A
 * variable holds one only where the call of the module gives it one: the
 * names in it are the caller's. A list or a map is looked through once.
 */
export function holdsExpression(value: unknown): boolean {
  if (typeof value === 'string') return value.includes('${')
  if (value === null || typeof value !== 'object') return false
  const had = expressionsHeld.get(value)
  if (had !== undefined) return had
  const held = Array.isArray(value)
    ? value.some(holdsExpression)
    : Object.entries(value).some(
        ([key, v]) => key.includes('${') || holdsExpression(v),
      )
  expressionsHeld.set(value, held)
  return held
}

/** A `var` / `local` / `each` reference inside an expression. */
const REF = /(?<![\w.])(var|local|each)\.([A-Za-z_][A-Za-z0-9_-]*)/g

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)

/**
 * How many steps one question may take — a value costs one when queued and
 * one when visited, so a list of 5,000 elements or more is past it, and each
 * distinct reference in a text costs one — past it, the answer is yes (safe).
 * A key of a map costs the same where it is read (`readsKeys`): only one
 * that holds an expression is.
 * A text with `${` or `%{` in it longer than `MAX_TEXT` is not scanned: a
 * yes (plain text names nothing, however long). What one question
 * reads needs no cap of its own: a text is scanned at most once per scope
 * (`Memo`) — once per root when shared (`SharedTexts`) — as `main` reads
 * each module instance's text once.
 */
const MAX_STEPS = 10_000
const MAX_TEXT = 100_000

/**
 * Maps too large to walk: with `n` values, a walk takes at least `2n + 1`
 * steps (each queued and visited), past `MAX_STEPS` once `2n >= MAX_STEPS`.
 * A list's length is known at once; a map's values are listed in full before
 * they can be counted, so one too large is remembered and listed once, not
 * once per question (one map passed by 1,000 module calls is asked about
 * 1,000 times). Its size does not depend on the scope, so the answer for it
 * holds everywhere.
 */
const TOO_LARGE = new WeakSet<object>()
const tooLarge = (n: number): boolean => 2 * n >= MAX_STEPS

/**
 * One reference found in a text. A class, so a reference waiting in a walk's
 * queue (`reads`) is told apart from a value: none is one.
 */
class Ref {
  constructor(
    readonly root: string,
    readonly key: string,
    /** For a `var`: its `argumentFromOutside` key, built once per text. */
    readonly mark?: string,
    /** For a `var`: its `argumentGiven` key, the same. */
    readonly given?: string,
  ) {}
}

/**
 * What a text names: its distinct references; `null`, a yes whenever read
 * (too long to scan, or naming more references than a walk may take).
 */
type Named = readonly Ref[] | null
type Texts = Map<string, Named>

/**
 * What one root's `SharedTexts` may hold, counted in characters, each
 * reference it keeps as 100 (its object and key strings: a text dense with
 * references costs several times its length).
 */
const MAX_SHARED = 10_000_000
const REF_COST = 100

/**
 * What texts name, shared by a root and every module under it (`TEXTS`). A
 * text names the same in every scope, and a module's text is the same in
 * each of its instances, so it is scanned once, not once per instance. It
 * lives as long as the root's scopes, and so do the texts it holds: only a
 * text that was scanned and names something is kept (or names too many: a
 * yes, kept without its references), and only up to `MAX_SHARED` — a module
 * instance's resolved arguments are texts of their own (8,000 instances of a
 * 600,000-character argument, each kept: out of memory). The rest is kept
 * for its scope's life (`Memo`): plain text (no `${`/`%{`, cheap to read
 * again: what resolved values mostly are), text too long to scan, and text
 * that names only resources (scanned once per scope).
 */
export class SharedTexts {
  private readonly named = new Map<string, Named>()
  private size = 0
  get(t: string): Named | undefined {
    return this.named.get(t)
  }
  /** Keep what `t` names, unless that would pass `MAX_SHARED`: false. */
  keep(t: string, named: Named): boolean {
    const size = t.length + REF_COST * (named?.length ?? 0)
    if (this.size + size > MAX_SHARED) return false
    this.size += size
    this.named.set(t, named)
    return true
  }
}

/**
 * Scope key: the root's `SharedTexts`, set on its scope (`parseTf`, each
 * root of a run its own) and passed into every module scope under it
 * (`bindCallArguments`); an instance's copy carries it. A scope without it
 * keeps its own texts only (`Memo`).
 */
export const TEXTS = 'pluvian:outside:texts'

/**
 * What one scope's questions have worked out, kept for the scope's life. A
 * scope is complete before it is first asked about (`buildScope`, then
 * `bindCallArguments`; an instance's copy is set up before use), so nothing
 * here goes stale. Kept: what each text it read names, unless shared
 * (`SharedTexts`); and per reference and meaning of `each.*`, whether it
 * reads from outside. A module call asks once per argument, and every
 * argument may name the same long local: without this, its text was scanned
 * again for each (4,000 arguments: 32 s, `main` 1.4 s).
 */
interface Memo {
  readonly refs: Texts
  readonly answers: Answers
  /** The same for `readsGiven`: each question has its own answers. */
  readonly given: Answers
}
/** Indexed by what `each.*` means: `[element false, element true]`. */
type Answers = readonly [Map<string, boolean>, Map<string, boolean>]
const memos = new WeakMap<Scope, Memo>()

function memoOf(scope: Scope): Memo {
  let m = memos.get(scope)
  if (m === undefined) {
    m = {
      refs: new Map(),
      answers: [new Map(), new Map()],
      given: [new Map(), new Map()],
    }
    memos.set(scope, m)
  }
  return m
}

/** A reference being walked in one question (`reads`). */
interface Frame {
  readonly key: string
  /** The length of the queue before its value was queued. */
  readonly depth: number
  /**
   * The lowest frame its walk has read while that frame was still being
   * walked (its own index if none) — reading a `WAITING` reference counts as
   * reading the frame now holding it: its answer waits on that frame's.
   */
  low: number
  /** References walked to the end inside its walk, waiting on its answer. */
  waiting: Waiting
}

/** References waiting on the answer of the frame at index `at`. */
interface Waiting {
  at: number
  readonly keys: string[]
}

/** Followed in a walk, walked to the end, its answer waiting on another's. */
const WAITING = -1

/** What a walk asks of the variables that a text names (`reads`). */
interface Asked {
  /** Its answers among those kept for a scope. */
  readonly answers: (memo: Memo) => Answers
  /** Whether a variable is a yes at once. */
  readonly variable: (r: Ref, scope: Scope, inRoot: boolean) => boolean
  /** Whether what a variable holds is walked, where it is no yes at once. */
  readonly walksVariables: boolean
  /** Whether a key of a map is read, where it has an expression. */
  readonly readsKeys: boolean
}

/** A root variable, and a variable of a module that the call marked. */
const OUTSIDE: Asked = {
  answers: (memo) => memo.answers,
  variable: (r, scope, inRoot) =>
    inRoot || (r.mark !== undefined && scope.get(r.mark) === true),
  walksVariables: true,
  // Which branch of a conditional is a resource link is not said by a key.
  readsKeys: false,
}

/**
 * A variable that the call marked, and one that holds an expression. What
 * another one holds is its default or what the caller worked out: it names
 * nothing, so it is not walked, however long it is. A key of a map that the
 * module writes can be such a text too (`{ "${var.e}" = … }`), and it is the
 * key of an element where the map is a `for_each`.
 */
const GIVEN: Asked = {
  answers: (memo) => memo.given,
  variable: (r, scope) =>
    (r.given !== undefined && scope.has(r.given)) ||
    holdsExpression(scope.get(r.key)),
  walksVariables: false,
  readsKeys: true,
}

/**
 * Whether `v` (text as written, or a list or map of it) reads, through any
 * chain of `local`s and `var`s, a value that may be set from outside the
 * `.tf` files (see the module comment). A walk cut short answers yes: a
 * conditional it decides stays undecided, which is what pluvian did before.
 *
 * `each.*` reads from outside when the scope is marked so
 * (`ELEMENT_FROM_OUTSIDE`), unless `element` says otherwise: a module call's
 * argument names THIS call's element, never the one its caller was called
 * with (`callFromOutside`).
 *
 * The walk is depth-first, and a reference is followed only when its turn
 * comes, so the references being walked are always one chain, each read by
 * the one before. Remembered (`Memo`): a yes for each reference on the chain
 * that led to it, and for each reference waiting on one of them (below) —
 * also a yes for a walk cut short, the safe answer, which asked again would
 * cost the same walk (1,000 arguments naming one large local in 1,000 module
 * instances: 74 s, `main` 2.9 s); a no for a reference
 * as soon as its value has been walked to the end, whatever the question's
 * answer (10,000 arguments, each `[var.v, local.B]`: `local.B` walked for
 * each, 1.0 s, `main` 0.33 s) — unless its walk read a reference on the
 * chain below it, or one waiting on such a reference: a ring (not valid
 * Terraform, but pluvian may see one — a module reads a caller's unsettled
 * argument text in its own scope, ROADMAP "Compound module-call arguments in
 * the caller's scope"). Then its answer is that reference's, remembered with
 * it once that one is walked to the end, or as a yes as soon as the question
 * turns yes (Tarjan's strongly connected components).
 *
 * A walk cut short is charged to the reference whose value was being walked,
 * the references on the chain to it, and those waiting on them. That value
 * is only part of why the walk ran long (values queued before it count too),
 * so once a walk passes its limits, the order questions are asked in can
 * change an answer — only toward yes, which leaves a conditional undecided,
 * never decides one. No walk on the dogfood repositories comes near the
 * limits.
 */
export function readsOutside(
  v: unknown,
  scope: Scope,
  element: boolean = scope.get(ELEMENT_FROM_OUTSIDE) === true,
): boolean {
  return reads(v, scope, element, OUTSIDE)
}

/**
 * Whether `v` reads, through any chain of `local`s, a text that the call of
 * this module gave (see the module comment): a variable that holds an
 * expression, one that the call marked (`argumentGiven`), or `each.*` where
 * the scope is marked so (`ELEMENT_GIVEN`), unless `element` says otherwise.
 * Never in a root: no call gives its variables a value. The walk is that of
 * `readsOutside`, and one cut short answers yes here too: then the
 * environment or the region is not known, where a name could be wrong.
 */
export function readsGiven(
  v: unknown,
  scope: Scope,
  element: boolean = elementGiven(scope),
): boolean {
  return !scope.has(ROOT_SCOPE) && reads(v, scope, element, GIVEN)
}

/** The walk of `readsOutside` and of `readsGiven`: `asked` says which. */
function reads(
  v: unknown,
  scope: Scope,
  element: boolean,
  asked: Asked,
): boolean {
  const memo = memoOf(scope)
  const answers = asked.answers(memo)[element ? 1 : 0]
  const inRoot = scope.has(ROOT_SCOPE)
  /**
   * Each reference followed in this walk: its frame's index while being
   * walked; `WAITING` once walked to the end with its answer waiting on
   * another's. Read only while it has no answer (`follow` checks `answers`
   * first): a reference remembered as a no keeps a stale entry.
   */
  const followed = new Map<string, number>()
  /** The reference each followed reference was found in (none: in `v`). */
  const foundIn = new Map<string, string | undefined>()
  // Each value, or reference to follow, with the reference it is part of.
  const todo: unknown[] = [v]
  const owners: (string | undefined)[] = [undefined]
  const frames: Frame[] = []
  /** For each `WAITING` reference, the list it is in (its frame's). */
  const heldBy = new Map<string, Waiting>()
  let steps = 0
  /** Queue `xs`, part of `owner`'s value; false once the walk is too long. */
  const queue = (xs: Iterable<unknown>, owner: string | undefined): boolean => {
    for (const x of xs) {
      if (++steps > MAX_STEPS) return false
      todo.push(x)
      owners.push(owner)
    }
    return true
  }
  const known = scope.get(TEXTS)
  const shared = known instanceof SharedTexts ? known : undefined
  /**
   * A yes in `owner`'s value (or cut short there): so for its whole chain,
   * and for every reference waiting on a frame of it — each reaches that
   * frame (a ring), a yes (a ladder of rings, 1,200 locals, walked again per
   * question: 253 ms per scope).
   */
  const yes = (owner: string | undefined): true => {
    for (let k = owner; k !== undefined; k = foundIn.get(k))
      answers.set(k, true)
    for (const f of frames) for (const k of f.waiting.keys) answers.set(k, true)
    return true
  }
  /** What `t` names, remembered. */
  const refsIn = (t: string): Named => {
    // `null` is an answer (a yes), not a miss.
    const known = shared?.get(t)
    const hit = known !== undefined ? known : memo.refs.get(t)
    if (hit !== undefined) return hit
    // Plain text names nothing; text too long to scan is a yes.
    const live = t.includes('${') || t.includes('%{')
    let named: Named = []
    if (live && t.length > MAX_TEXT) named = null
    else if (live) {
      const found = new Map<string, Ref>()
      for (const m of t.matchAll(REF)) {
        const [, root, name] = m as unknown as [string, string, string]
        const key = `${root}.${name}`
        if (found.has(key)) continue
        // Each reference costs a step: more than a walk may take is a yes.
        if (found.size === MAX_STEPS) {
          found.clear()
          named = null
          break
        }
        found.set(
          key,
          root === 'var'
            ? new Ref(root, key, argumentFromOutside(name), argumentGiven(name))
            : new Ref(root, key),
        )
      }
      if (named !== null) named = [...found.values()]
    }
    const scanned = live && t.length <= MAX_TEXT
    const names = named === null || named.length > 0
    if (!scanned || !names || shared?.keep(t, named) !== true)
      memo.refs.set(t, named)
    return named
  }
  /** Follow `r`, found in `owner`'s value; false once the walk is too long. */
  const follow = (r: Ref, owner: string | undefined): boolean => {
    if (answers.get(r.key) === false) return true
    const at = followed.get(r.key)
    if (at !== undefined) {
      // Read again: being walked (a ring), or waiting on the frame holding
      // it (whose own `low` already counts what it waits on).
      const top = frames.at(-1)
      const on = at === WAITING ? (heldBy.get(r.key)?.at ?? 0) : at
      if (top !== undefined) top.low = Math.min(top.low, on)
      return true
    }
    followed.set(r.key, frames.length)
    foundIn.set(r.key, owner)
    frames.push({
      key: r.key,
      depth: todo.length,
      low: frames.length,
      waiting: { at: frames.length, keys: [] },
    })
    return queue([scope.get(r.key)], r.key)
  }
  while (todo.length > 0) {
    // A reference whose value is walked to the end, with nothing from outside
    // in it, is a no — with the references waiting on it — unless it waits
    // on one below it, which then takes them on.
    for (let f = frames.at(-1); f !== undefined && todo.length <= f.depth;) {
      frames.pop()
      const below = frames.at(-1)
      if (below === undefined || f.low >= frames.length) {
        answers.set(f.key, false)
        for (const k of f.waiting.keys) answers.set(k, false)
      } else {
        followed.set(f.key, WAITING)
        below.low = Math.min(below.low, f.low)
        // The longer list takes the shorter: each reference moves O(log n).
        if (f.waiting.keys.length > below.waiting.keys.length) {
          ;[f.waiting, below.waiting] = [below.waiting, f.waiting]
          below.waiting.at = frames.length - 1
        }
        const into = below.waiting
        into.keys.push(f.key)
        heldBy.set(f.key, into)
        for (const k of f.waiting.keys) {
          into.keys.push(k)
          heldBy.set(k, into)
        }
      }
      f = below
    }
    const x = todo.pop()
    const owner = owners.pop()
    if (x instanceof Ref) {
      // Cut short queueing its value: charged to the value being walked,
      // not to `x`, which may be cheap (asked on its own, a written `x` is a
      // no).
      if (!follow(x, owner)) return yes(owner)
      continue
    }
    if (++steps > MAX_STEPS) return yes(owner)
    if (Array.isArray(x)) {
      if (tooLarge(x.length) || !queue(x, owner)) return yes(owner)
    } else if (isPlainObject(x)) {
      if (TOO_LARGE.has(x)) return yes(owner)
      const values = Object.values(x)
      if (tooLarge(values.length)) {
        TOO_LARGE.add(x)
        return yes(owner)
      }
      if (!queue(values, owner)) return yes(owner)
      // Only a map that holds an expression can have one in a key, and that
      // is looked up once for a map (`holdsExpression`).
      if (
        asked.readsKeys &&
        holdsExpression(x) &&
        !queue(Object.keys(x).filter(holdsExpression), owner)
      )
        return yes(owner)
    } else if (typeof x === 'string') {
      const refs = refsIn(x)
      if (refs === null) return yes(owner)
      // Each reference costs a step: a text naming more than a walk may take
      // is a yes at once (12,000 per argument per module instance: 4.7 s,
      // `main` 1.8 s).
      steps += refs.length
      if (steps > MAX_STEPS) return yes(owner)
      // Checked here, followed in turn (queued last first: in text order).
      const next: Ref[] = []
      for (const r of refs) {
        if (r.root === 'each') {
          if (element) return yes(owner)
          continue
        }
        if (r.root === 'var') {
          if (asked.variable(r, scope, inRoot)) return yes(owner)
          if (!asked.walksVariables) continue
        }
        if (!scope.has(r.key)) continue
        const answer = answers.get(r.key)
        if (answer === true) return yes(owner)
        if (answer === false) continue
        next.push(r)
      }
      for (let i = next.length - 1; i >= 0; i--) {
        todo.push(next[i])
        owners.push(owner)
      }
    }
  }
  for (const k of foundIn.keys()) answers.set(k, false)
  return false
}
