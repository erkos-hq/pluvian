/**
 * JSON text, read with the place of everything in it. `JSON.parse` gives no
 * places, and where a name stands twice in an object it keeps the last one
 * only: in a `.tf.json` file both are blocks, and the first would go unchecked.
 */
export interface Place {
  /** Where it starts in the text, and where it ends. */
  readonly at: number
  readonly end: number
}

export type JsonNode = Place &
  (
    | { readonly kind: 'object'; readonly entries: readonly JsonEntry[] }
    | { readonly kind: 'array'; readonly items: readonly JsonNode[] }
    | { readonly kind: 'string'; readonly value: string }
    | { readonly kind: 'other'; readonly value: number | boolean | null }
  )

export interface JsonEntry {
  readonly name: string
  /** The name's own place, quotes included. */
  readonly nameAt: Place
  readonly value: JsonNode
}

/** What is wrong with the text, and where. */
export class JsonError extends Error {
  constructor(
    message: string,
    readonly place: Place,
  ) {
    super(message)
  }
}

/** Far more than a configuration has, and little enough to read by recursion. */
const MAX_DEPTH = 500

const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y
const WORDS = { true: true, false: false, null: null }

export function readJson(text: string): JsonNode {
  // Some editors write a byte order mark first. It is no part of the JSON.
  let i = text.startsWith('\uFEFF') ? 1 : 0
  let depth = 0

  const skipSpace = (): void => {
    while (' \t\r\n'.includes(text[i] ?? '?')) i++
  }
  const missing = (what: string): JsonError =>
    i < text.length
      ? new JsonError(`Invalid JSON; ${what}.`, { at: i, end: i + 1 })
      : new JsonError('Invalid JSON; the file ends too early.', {
          at: i,
          end: i,
        })
  /** Whether `c` comes next. If so, it is read. */
  const next = (c: string): boolean => {
    skipSpace()
    if (text[i] !== c) return false
    i++
    return true
  }

  function readString(): Place & { value: string } {
    const at = i
    i++
    while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1
    if (i >= text.length)
      throw new JsonError('Invalid JSON; this text has no end.', {
        at,
        end: text.length,
      })
    i++
    const place = { at, end: i }
    try {
      return { ...place, value: JSON.parse(text.slice(at, i)) as string }
    } catch {
      // Its own message would repeat the text, which can be a secret.
      throw new JsonError(
        'Invalid JSON; this text has a character or an escape that JSON does not allow.',
        place,
      )
    }
  }

  /** What stands between `{` or `[`, already read, and `close`. */
  function readList<T>(close: string, read: () => T): T[] {
    const out: T[] = []
    if (next(close)) return out
    do out.push(read())
    while (next(','))
    if (!next(close)) throw missing(`a "," or "${close}" is missing here`)
    return out
  }

  function readEntry(): JsonEntry {
    skipSpace()
    if (text[i] !== '"')
      throw missing('a name in double quotes is missing here')
    const { value: name, ...nameAt } = readString()
    if (!next(':')) throw missing('a ":" is missing here')
    return { name, nameAt, value: readValue() }
  }

  function readValue(): JsonNode {
    skipSpace()
    const at = i
    const c = text[i]
    if (c === '"') return { kind: 'string', ...readString() }
    if (c === '{' || c === '[') {
      if (++depth > MAX_DEPTH)
        throw new JsonError('Nested too deeply.', { at, end: at + 1 })
      i++
      const node =
        c === '{'
          ? ({ kind: 'object', entries: readList('}', readEntry) } as const)
          : ({ kind: 'array', items: readList(']', readValue) } as const)
      depth--
      return { ...node, at, end: i }
    }
    NUMBER.lastIndex = i
    const number = NUMBER.exec(text)?.[0]
    if (number !== undefined) {
      i += number.length
      return { kind: 'other', value: Number(number), at, end: i }
    }
    for (const [word, value] of Object.entries(WORDS))
      if (text.startsWith(word, i)) {
        i += word.length
        return { kind: 'other', value, at, end: i }
      }
    throw missing('a value is missing here')
  }

  const node = readValue()
  skipSpace()
  if (i < text.length) throw missing('the file should end here')
  return node
}
