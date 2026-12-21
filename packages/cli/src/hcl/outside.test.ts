import { describe, it, expect, vi } from 'vitest'
import type { Scope } from './normalize'
import { ROOT_SCOPE } from './unwritten'
import {
  argumentFromOutside,
  argumentGiven,
  ELEMENT_FROM_OUTSIDE,
  ELEMENT_GIVEN,
  GivenTexts,
  holdsExpression,
  readsGiven,
  readsOutside,
  SharedTexts,
  TEXTS,
} from './outside'

const scope = (entries: Record<string, unknown>, root = false): Scope => {
  const s: Scope = new Map(Object.entries(entries))
  if (root) s.set(ROOT_SCOPE, true)
  return s
}

describe('readsOutside', () => {
  it('reads from outside when it names a root variable, with a default or not', () => {
    expect(
      readsOutside('${var.first}', scope({ 'var.first': true }, true)),
    ).toBe(true)
    expect(readsOutside('${var.unset}', scope({}, true))).toBe(true)
  })

  it('reads from outside through a chain of locals, inside lists and maps', () => {
    const s = scope(
      {
        'var.first': true,
        'local.a': '${local.b}',
        'local.b': ['x', { k: '${var.first && true}' }],
      },
      true,
    )
    expect(readsOutside('${local.a}', s)).toBe(true)
  })

  it('does not when every value it reads is written in the files', () => {
    const s = scope({ 'local.a': '${local.b}', 'local.b': true }, true)
    expect(readsOutside('${local.a}', s)).toBe(false)
    expect(readsOutside(true, s)).toBe(false)
    expect(readsOutside('var.first is only text', s)).toBe(false)
  })

  it("does not for a module's own variable: written in the call, or its default", () => {
    expect(readsOutside('${var.first}', scope({ 'var.first': true }))).toBe(
      false,
    )
  })

  it('does for a module argument the caller derived from outside', () => {
    const s = scope({ 'var.first': true, [argumentFromOutside('first')]: true })
    expect(readsOutside('${var.first}', s)).toBe(true)
  })

  it('does for each.* when the call iterates over a value from outside', () => {
    expect(readsOutside('${each.value}', scope({ 'each.value': true }))).toBe(
      false,
    )
    expect(
      readsOutside(
        '${each.value}',
        scope({ 'each.value': true, [ELEMENT_FROM_OUTSIDE]: true }),
      ),
    ).toBe(true)
  })

  it('ends on a cycle of locals', () => {
    const s = scope({ 'local.a': '${local.b}', 'local.b': '${local.a}' })
    expect(readsOutside('${local.a}', s)).toBe(false)
  })

  // Cut short: the safe answer, and never a crash (a list spread onto the
  // stack in one call overflowed it past ~124k elements).
  it('answers yes for a list or map too large to walk, without failing', () => {
    const list = Array.from({ length: 200_000 }, () => 'x')
    expect(readsOutside(list, scope({}))).toBe(true)
    const map = Object.fromEntries(list.map((x, i) => [`k${i}`, x]))
    expect(readsOutside(map, scope({}))).toBe(true)
  })

  // A map's values are listed in full before they can be counted, so one
  // too large to walk is remembered: listed once, not once per question
  // (1,000 module calls passing one 200k-key map: 39.6 s, `main` 7.8 s).
  it('lists a map too large to walk once, however often it is asked about', () => {
    let listed = 0
    const map = new Proxy(
      Object.fromEntries(
        Array.from({ length: 20_000 }, (_, i) => [`k${i}`, 'x']),
      ),
      {
        ownKeys(t) {
          listed++
          return Reflect.ownKeys(t)
        },
      },
    )
    expect(readsOutside(map, scope({}))).toBe(true)
    expect(readsOutside(['a', map], scope({}))).toBe(true)
    expect(listed).toBe(1)
  })

  it('answers yes when many values, each small, are too many together', () => {
    const list = (n: number) => Array.from({ length: n }, () => 'x')
    const map = (n: number) =>
      Object.fromEntries(list(n).map((x, i) => [`k${i}`, x]))
    expect(readsOutside([list(4_000), list(4_000)], scope({}))).toBe(true)
    expect(readsOutside([map(4_000), map(4_000)], scope({}))).toBe(true)
    // A chain of locals, one value each.
    const chain = scope(
      Object.fromEntries(
        Array.from({ length: 6_000 }, (_, i) => [
          `local.l${i}`,
          '${local.l' + String(i + 1) + '}',
        ]),
      ),
    )
    expect(readsOutside('${local.l0}', chain)).toBe(true)
  })

  it('answers yes at once for a text too long to scan', () => {
    // Built without a template escape (CodeQL reads `\$` as a regexp escape).
    const long = '${local.b} ' + 'x'.repeat(200_000)
    expect(readsOutside(long, scope({}))).toBe(true)
  })

  // Asked once per argument of every module call (4,000 arguments naming one
  // long local: 32 s, `main` 1.4 s): the answers are remembered per scope.
  it('follows a reference once per scope, however often it is asked about', () => {
    let reads = 0
    class Counting extends Map<string, unknown> {
      override get(k: string): unknown {
        if (k === 'local.s') reads++
        return super.get(k)
      }
    }
    const s: Scope = new Counting([
      ['local.s', '${local.t} ' + 'x'.repeat(50_000)],
      ['local.t', true],
    ])
    for (let i = 0; i < 100; i++) {
      expect(readsOutside('${local.s}', s)).toBe(false)
      expect(readsOutside('${local.s}-' + String(i), s)).toBe(false)
    }
    expect(reads).toBe(1)
  })

  it('remembers a yes for the reference it started from', () => {
    let reads = 0
    class Counting extends Map<string, unknown> {
      override get(k: string): unknown {
        if (k === 'local.s') reads++
        return super.get(k)
      }
    }
    const s: Scope = new Counting([
      ['local.s', '${var.x}'],
      [ROOT_SCOPE, true],
    ])
    expect(readsOutside('${local.s}', s)).toBe(true)
    expect(readsOutside('${local.s} again', s)).toBe(true)
    expect(reads).toBe(1)
  })

  // Cut short, a walk answers yes, and remembers it along the references it
  // was following: asked again, it would cost the same walk (1,000 arguments
  // naming one large local in 1,000 module instances: 74 s, `main` 2.9 s).
  const strings = (n: number) => Array.from({ length: n }, () => 'x')
  const keyed = (n: number) =>
    Object.fromEntries(strings(n).map((x, i) => [`k${i}`, x]))
  const foundTooLarge = keyed(6_000)
  // Each case ends the walk at a different place. `first`: `local.p`, named
  // first, is walked before `local.m` (its 3,000 strings use 6,002 steps),
  // so queueing `local.m`'s 4,999 values runs out.
  it.each([
    ['between values', Array.from({ length: 4_000 }, () => ['x', 'y']), false],
    ['queueing a list', strings(4_999), true],
    ['queueing a map', keyed(4_999), true],
    ['at a list too large', strings(6_000), false],
    ['at a map too large', keyed(6_000), false],
    ['at a map found too large before', foundTooLarge, false],
  ] as const)(
    'remembers a walk cut short %s as a yes for the references it followed',
    (_, big, first) => {
      readsOutside(foundTooLarge, new Map())
      let reads = 0
      class Counting extends Map<string, unknown> {
        override get(k: string): unknown {
          if (k === 'local.m') reads++
          return super.get(k)
        }
      }
      const s: Scope = new Counting([
        ['local.l', first ? '${local.p} ${local.m}' : '${local.m}'],
        ['local.p', strings(3_000)],
        ['local.m', big],
      ])
      expect(readsOutside('${local.l}', s)).toBe(true)
      expect(readsOutside('${local.l}', s)).toBe(true)
      expect(readsOutside('${local.l}-x', s)).toBe(true)
      expect(reads).toBe(1)
    },
  )

  // Sized so the walk is cut queueing `local.a`'s value: 4 steps reach the
  // list, 4,997 queue it, 4,996 visit the plain texts, 1 the first text and 2
  // its references — 10,000 — and queueing `local.a`'s value is one past.
  // The cut is charged to the value being walked (`local.l`), never to the
  // reference about to be followed: `local.a` is written, and asked on its
  // own it is a no.
  it("remembers a walk cut short queueing a reference's value", () => {
    let reads = 0
    class Counting extends Map<string, unknown> {
      override get(k: string): unknown {
        if (k === 'local.l') reads++
        return super.get(k)
      }
    }
    const s: Scope = new Counting([
      ['local.l', ['${local.a} ${local.m}', ...strings(4_996)]],
      ['local.a', 'x'],
      ['local.m', 'y'],
    ])
    expect(readsOutside('${local.l}', s)).toBe(true)
    expect(readsOutside('${local.l}', s)).toBe(true)
    expect(reads).toBe(1)
    expect(readsOutside('${local.a}', s)).toBe(false)
  })

  // Each reference in a text costs a step: a text naming more than a walk
  // may take is a yes at once, not 12,000 checks per argument per module
  // instance (a crafted module: 4.7 s, `main` 1.8 s).
  it('answers yes at once for a text naming more references than a walk may take', () => {
    // Distinct names of letters only (`a`…`zzz`), so the text stays short.
    const name = (i: number): string => {
      let n = ''
      for (let k = i + 1; k > 0; k = Math.floor((k - 1) / 26))
        n = String.fromCharCode(97 + ((k - 1) % 26)) + n
      return n
    }
    const refs = (n: number) =>
      Array.from({ length: n }, (_, i) => '${var.' + name(i) + '}').join('')
    expect(refs(10_001).length).toBeLessThan(100_000) // not the text cap
    expect(readsOutside(refs(10_001), scope({}))).toBe(true)
    expect(readsOutside(refs(100), scope({}))).toBe(false)
    // Kept as a yes, with none of its references (each costs memory), and
    // read back: not scanned, nor counted against the cap, again.
    const texts = new SharedTexts()
    const keep = vi.spyOn(texts, 'keep')
    const s = scope({ [TEXTS]: texts })
    expect(readsOutside(refs(10_001), s)).toBe(true)
    expect(readsOutside(refs(10_001), s)).toBe(true)
    expect(texts.get(refs(10_001))).toBeNull()
    expect(keep).toHaveBeenCalledTimes(1)
  })

  // A text is scanned at most once per scope (`Memo`), so what one question
  // reads is not capped as a whole: only one text longer than `MAX_TEXT` is
  // a yes.
  it('scans every text under the cap, however much text one question reads', () => {
    const s = scope({
      'local.a': '${local.b} ' + 'x'.repeat(60_000),
      'local.b': '${local.c} ' + 'y'.repeat(60_000),
      'local.c': true,
    })
    expect(readsOutside('${local.a}', s)).toBe(false)
  })

  // A text's references are counted once each: a text naming one reference
  // 12,000 times takes one step for it, not 12,000.
  it('counts a reference named many times in one text once', () => {
    const text = '${var.a}'.repeat(12_000)
    expect(text.length).toBeLessThan(100_000) // not the text cap
    expect(readsOutside(text, scope({ 'var.a': 'x' }))).toBe(false)
  })

  // A module's text is the same in each of its instances: a root shares
  // what each text names (`TEXTS`, set on its scope and passed into every
  // module scope under it by `bindCallArguments`).
  it("reads a text's references from the root's shared texts", () => {
    const texts = new SharedTexts()
    texts.keep('${local.x}', [])
    const s = scope({ 'local.x': '${var.y}', [TEXTS]: texts }, true)
    expect(readsOutside('${local.x}', s)).toBe(false)
    expect(readsOutside('${local.x} ', s)).toBe(true)
    expect(texts.get('${local.x} ')).toEqual([
      { root: 'local', key: 'local.x' },
    ])
  })

  // Shared texts live as long as the root's scopes, the texts they hold too:
  // a module instance's resolved arguments, each distinct, were all kept past
  // the instance (8,000 instances of a 600,000-character text: out of
  // memory). A text that names nothing, or one too long to scan, is kept
  // only as long as the scope (`Memo`).
  it('shares only a text that names something and is short enough to scan', () => {
    const texts = new SharedTexts()
    const s = scope({ [TEXTS]: texts })
    const plain = 'x'.repeat(600_000)
    const resources = '${aws_s3_bucket.b.id}'
    const long = '${local.y}' + 'x'.repeat(100_000)
    expect(readsOutside(plain, s)).toBe(false)
    expect(readsOutside(resources, s)).toBe(false)
    expect(readsOutside([long, '${local.y}'], s)).toBe(true)
    expect(texts.get(plain)).toBeUndefined()
    expect(texts.get(resources)).toBeUndefined()
    expect(texts.get(long)).toBeUndefined()
    expect(texts.get('${local.y}')).toEqual([{ root: 'local', key: 'local.y' }])
  })

  // Measured in characters, a reference counting as 100 (its object and key
  // strings): a text dense with references costs far more than its length.
  it('shares no more than 10,000,000 characters of text, a reference as 100', () => {
    const texts = new SharedTexts()
    const s = scope({ [TEXTS]: texts })
    // 101 distinct texts of 99,899 characters, each naming one local: 99,999.
    const t = (i: number) =>
      '${local.y' + String(i).padStart(3, '0') + '}' + 'x'.repeat(99_886)
    const all = Array.from({ length: 101 }, (_, i) => t(i))
    expect(all.every((x) => x.length === 99_899)).toBe(true)
    expect(readsOutside(all, s)).toBe(false)
    const kept = all.filter((x) => texts.get(x) !== undefined)
    expect(kept).toHaveLength(100)
    expect(readsOutside(all, s)).toBe(false)
  })

  it('counts each reference a shared text names against what it may hold', () => {
    const texts = new SharedTexts()
    const s = scope({ [TEXTS]: texts })
    // 100 distinct texts, each naming 1,000 locals: 100,000 + its length.
    const t = (i: number) =>
      Array.from(
        { length: 1_000 },
        (_, k) => '${local.t' + String(i) + '_' + String(k) + '}',
      ).join('')
    const all = Array.from({ length: 100 }, (_, i) => t(i))
    for (const x of all) expect(readsOutside(x, s)).toBe(false)
    const kept = all.filter((x) => texts.get(x) !== undefined)
    const cost = (x: string) => x.length + 100 * 1_000
    let fits = 0
    for (let total = 0; fits < all.length; fits++) {
      total += cost(all[fits] as string)
      if (total > 10_000_000) break
    }
    expect(fits).toBeLessThan(100)
    expect(kept).toHaveLength(fits)
  })

  // A reference walked to the end with no value from outside is a no, even
  // when another part of the question is a yes: 10,000 arguments, each
  // `[var.v, local.B]` with a 4,000-element `local.B`, walked `local.B` for
  // each (1.0 s, `main` 0.33 s).
  it('remembers a no for a reference walked to the end, though the question is a yes', () => {
    let reads = 0
    class Counting extends Map<string, unknown> {
      override get(k: string): unknown {
        if (k === 'local.B') reads++
        return super.get(k)
      }
    }
    const s: Scope = new Counting([
      [ROOT_SCOPE, true],
      ['local.B', strings(4_000)],
    ])
    for (let i = 0; i < 100; i++)
      expect(readsOutside(['${var.v}', '${local.B}'], s)).toBe(true)
    expect(readsOutside('${local.B}', s)).toBe(false)
    expect(reads).toBe(1)
  })

  // `local.b` reads `local.a`, still being walked when `local.b` ends: its
  // no would hold only if `local.a` were a no, and `local.a` reads a root
  // variable. So it is not remembered.
  it('does not remember a no for a reference that reads one still being walked', () => {
    const s = scope(
      {
        'local.a': ['${var.v}', '${local.b}'],
        'local.b': '${local.a}',
      },
      true,
    )
    expect(readsOutside('${local.a}', s)).toBe(true)
    expect(readsOutside('${local.b}', s)).toBe(true)
  })

  // `local.c` is walked to the end before `local.b` reads it again: its no
  // was remembered then, so reading it again leaves `local.b`'s no standing.
  it('remembers a no for a reference that reads one already walked to the end', () => {
    let reads = 0
    class Counting extends Map<string, unknown> {
      override get(k: string): unknown {
        if (k === 'local.b') reads++
        return super.get(k)
      }
    }
    const s: Scope = new Counting([
      [ROOT_SCOPE, true],
      ['local.a', ['${var.v}', '${local.b}', '${local.c}']],
      ['local.b', '${local.c}'],
      ['local.c', 'x'],
    ])
    expect(readsOutside('${local.a}', s)).toBe(true)
    expect(readsOutside('${local.b}', s)).toBe(false)
    expect(reads).toBe(1)
  })

  // `local.x` reads `local.z`, walked to the end already but not remembered:
  // `local.z` read `local.w`, still being walked. So `local.x`'s no is not
  // remembered either — `local.w` reads a root variable.
  it('does not remember a no for a reference that reads one not remembered', () => {
    let reads = 0
    class Counting extends Map<string, unknown> {
      override get(k: string): unknown {
        if (k === 'local.z') reads++
        return super.get(k)
      }
    }
    const s: Scope = new Counting([
      [ROOT_SCOPE, true],
      ['local.w', ['${var.v}', '${local.x}', '${local.z}']],
      ['local.z', '${local.w}'],
      ['local.x', '${local.z}'],
    ])
    expect(readsOutside('${local.w}', s)).toBe(true)
    expect(reads).toBe(1) // `local.z`, waiting, is not walked again
    expect(readsOutside('${local.x}', s)).toBe(true)
    expect(readsOutside('${local.z}', s)).toBe(true)
  })

  // A diamond, valid Terraform: `local.d` names `local.s` and `local.B`, and
  // `local.B` names `local.s` too. References are followed in turn: `local.d`
  // walks `local.s`, a no, then `local.B`, which reads it a no already — all
  // remembered (opened together, `local.B` read `local.s` still queued and
  // none was: 1,000 arguments × 1,000 instances, 100.7 s, `main` 1.6 s).
  it('remembers a no through a diamond, though the question is a yes', () => {
    let reads = 0
    class Counting extends Map<string, unknown> {
      override get(k: string): unknown {
        if (k === 'local.B') reads++
        return super.get(k)
      }
    }
    const s: Scope = new Counting([
      [ROOT_SCOPE, true],
      ['local.d', '${concat(local.s, local.B)}'],
      ['local.B', [...strings(4_000), '${local.s}']],
      ['local.s', ['x']],
    ])
    for (let i = 0; i < 100; i++)
      expect(readsOutside(['${var.w}', '${local.d}'], s)).toBe(true)
    expect(reads).toBe(1)
    for (const k of ['local.d', 'local.B', 'local.s'])
      expect(readsOutside('${' + k + '}', s)).toBe(false)
    expect(reads).toBe(1)
  })

  // A ring (not valid Terraform, but pluvian may see one: see
  // `readsOutside`): `local.r0` … `local.r2` read each other. Once
  // `local.r0`, where the ring was entered, is walked to the end, the whole
  // ring is a no.
  it('remembers a no for a ring once the reference it was entered by is walked', () => {
    let reads = 0
    class Counting extends Map<string, unknown> {
      override get(k: string): unknown {
        if (k.startsWith('local.r')) reads++
        return super.get(k)
      }
    }
    const s: Scope = new Counting([
      [ROOT_SCOPE, true],
      ['local.r0', '${local.r1}'],
      ['local.r1', ['${local.r2}', '${local.r0}']],
      ['local.r2', '${local.r0}'],
    ])
    expect(readsOutside(['${var.v}', '${local.r0}'], s)).toBe(true)
    expect(reads).toBe(3)
    for (const k of ['local.r0', 'local.r1', 'local.r2'])
      expect(readsOutside('${' + k + '}', s)).toBe(false)
    expect(reads).toBe(3)
  })

  // `local.r2` reads `local.r0`, where the ring was entered: `local.r1`,
  // walked to the end before it, waits on `local.r0` too, which then reads a
  // root variable. Neither is remembered as a no.
  it('does not remember a no for a ring whose entry reads from outside', () => {
    const s = scope(
      {
        'local.r0': ['${var.v}', '${local.r1}'],
        'local.r1': '${local.r2}',
        'local.r2': '${local.r0}',
      },
      true,
    )
    expect(readsOutside('${local.r0}', s)).toBe(true)
    expect(readsOutside('${local.r1}', s)).toBe(true)
    expect(readsOutside('${local.r2}', s)).toBe(true)
  })

  // A ring entered above the first frame (`local.e`, which reads a root
  // variable after it): it settles when `local.r0`, where it was entered, is
  // walked to the end. `local.a` and `local.b` each lead back to `local.r0`,
  // so each hands down a list of references waiting on it, and both lists
  // are merged.
  it('remembers a no for a ring entered above the first frame', () => {
    let reads = 0
    class Counting extends Map<string, unknown> {
      override get(k: string): unknown {
        if (k !== 'local.e' && k.startsWith('local.')) reads++
        return super.get(k)
      }
    }
    const s: Scope = new Counting([
      [ROOT_SCOPE, true],
      ['local.e', ['${var.v}', '${local.r0}']],
      ['local.r0', ['${local.a}', '${local.b}']],
      ['local.a', '${local.a1}'],
      ['local.a1', '${local.r0}'],
      ['local.b', '${local.b1}'],
      ['local.b1', '${local.r0}'],
    ])
    expect(readsOutside('${local.e}', s)).toBe(true)
    expect(reads).toBe(5)
    for (const k of ['r0', 'a', 'a1', 'b', 'b1'])
      expect(readsOutside('${local.' + k + '}', s)).toBe(false)
    expect(reads).toBe(5)
  })

  // `local.q` reads `local.r2` while it waits on `local.r0`, still being
  // walked: `local.q` waits on `local.r0` too — not on the first frame
  // (`local.e`, which then reads a root variable, and nothing was remembered:
  // a ring a module sees in a caller's unsettled argument, 1,000 × 1,000:
  // 136.8 s).
  it('waits on the frame a waiting reference waits on, when it reads it again', () => {
    let reads = 0
    class Counting extends Map<string, unknown> {
      override get(k: string): unknown {
        if (k !== 'local.e' && k.startsWith('local.')) reads++
        return super.get(k)
      }
    }
    const s: Scope = new Counting([
      [ROOT_SCOPE, true],
      ['local.e', ['${var.v}', '${local.r0}']],
      ['local.r0', ['${local.q}', '${local.r1}']],
      ['local.r1', '${local.r2}'],
      ['local.r2', '${local.r0}'],
      ['local.q', '${local.r2}'],
    ])
    expect(readsOutside('${local.e}', s)).toBe(true)
    expect(reads).toBe(4)
    for (const k of ['r0', 'r1', 'r2', 'q'])
      expect(readsOutside('${local.' + k + '}', s)).toBe(false)
    expect(reads).toBe(4)
  })

  // `local.a`'s list (`local.a1`, waiting on `local.r0`) is handed to
  // `local.r0` whole: it now waits on `local.r0`'s frame, not `local.a`'s.
  // `local.q`, walked next in `local.a`'s place, reads `local.a1`: it waits
  // on `local.r0`, which reads a root variable — so `local.q` is a yes.
  it('waits on the frame now holding a list handed down, not the one it came from', () => {
    const s = scope(
      {
        'local.e': '${local.r0}',
        'local.r0': ['${var.v}', '${local.q}', '${local.a}'],
        'local.a': '${local.a1}',
        'local.a1': '${local.r0}',
        'local.q': '${local.a1}',
      },
      true,
    )
    expect(readsOutside('${local.e}', s)).toBe(true)
    expect(readsOutside('${local.q}', s)).toBe(true)
    expect(readsOutside('${local.a}', s)).toBe(true)
  })

  // `local.b`'s list is handed to `local.r0` whole; `local.a`'s, shorter, is
  // moved into it key by key, and each key moved now waits on `local.r0`.
  // `local.q`, read in a frame reusing the index `local.a`'s list had, reads
  // `local.a1`: it waits on `local.r0`, which reads a root variable.
  it('waits on the frame holding each key moved from a shorter list', () => {
    const s = scope(
      {
        'local.r0': ['${var.v}', '${local.q}', '${local.a}', '${local.b}'],
        'local.b': '${local.b1}',
        'local.b1': '${local.r0}',
        'local.a': '${local.a1}',
        'local.a1': '${local.r0}',
        'local.q': '${local.a1}',
      },
      true,
    )
    expect(readsOutside('${local.r0}', s)).toBe(true)
    expect(readsOutside('${local.q}', s)).toBe(true)
  })

  // `local.a` reads itself, then `local.r0` below it: what it waits on is the
  // lower of the two, never the last one read.
  it('waits on the lowest frame read, not the last', () => {
    const s = scope(
      {
        'local.r0': ['${var.v}', '${local.a}'],
        'local.a': ['${local.a}', '${local.r0}'],
      },
      true,
    )
    expect(readsOutside('${local.r0}', s)).toBe(true)
    expect(readsOutside('${local.a}', s)).toBe(true)
  })

  // `local.s` is named after `local.B` but walked inside it: by its turn it is
  // a no, and is not followed again.
  it('does not follow again a reference that became a no before its turn', () => {
    let reads = 0
    class Counting extends Map<string, unknown> {
      override get(k: string): unknown {
        if (k === 'local.s') reads++
        return super.get(k)
      }
    }
    const s: Scope = new Counting([
      ['local.d', '${local.B} ${local.s}'],
      ['local.B', '${local.s}'],
      ['local.s', 'x'],
    ])
    expect(readsOutside('${local.d}', s)).toBe(false)
    expect(reads).toBe(1)
  })

  // A yes found while references wait on a frame of the chain: each reaches
  // that frame, a yes, so each is a yes too — remembered, not walked again
  // (a ladder of rings, 1,200 locals: 253 ms per scope).
  it('remembers a yes for the references waiting when the question turns yes', () => {
    let reads = 0
    class Counting extends Map<string, unknown> {
      override get(k: string): unknown {
        if (k === 'local.r1' || k === 'local.r2') reads++
        return super.get(k)
      }
    }
    const s: Scope = new Counting([
      [ROOT_SCOPE, true],
      ['local.r0', ['${var.v}', '${local.r1}']],
      ['local.r1', '${local.r2}'],
      ['local.r2', '${local.r0}'],
    ])
    expect(readsOutside('${local.r0}', s)).toBe(true)
    expect(reads).toBe(2)
    expect(readsOutside('${local.r1}', s)).toBe(true)
    expect(readsOutside('${local.r2}', s)).toBe(true)
    expect(reads).toBe(2)
  })

  // `local.r1` waits on `local.r0`'s frame, below `local.a`'s, which finds
  // the yes: every open frame's waiting references, not only the top one's.
  it('remembers a yes for the references waiting on a frame below the yes', () => {
    let reads = 0
    class Counting extends Map<string, unknown> {
      override get(k: string): unknown {
        if (k === 'local.r1') reads++
        return super.get(k)
      }
    }
    const s: Scope = new Counting([
      [ROOT_SCOPE, true],
      ['local.r0', ['${local.a}', '${local.r1}']],
      ['local.r1', '${local.r0}'],
      ['local.a', '${var.v}'],
    ])
    expect(readsOutside('${local.r0}', s)).toBe(true)
    expect(reads).toBe(1)
    expect(readsOutside('${local.r1}', s)).toBe(true)
    expect(reads).toBe(1)
  })

  it('remembers each.* answers apart, by what each.* means', () => {
    const s = scope({ 'local.e': '${each.value}' })
    expect(readsOutside('${local.e}', s, false)).toBe(false)
    expect(readsOutside('${local.e}', s, true)).toBe(true)
  })

  it('still walks a list of ordinary size', () => {
    const list = Array.from({ length: 2_000 }, () => 'x')
    expect(readsOutside(list, scope({}))).toBe(false)
  })
})

describe('holdsExpression', () => {
  it('finds one in a text, in a list and in a map, at any depth', () => {
    expect(holdsExpression('${var.a}')).toBe(true)
    expect(holdsExpression(['x', { k: ['${var.a}'] }])).toBe(true)
    expect(holdsExpression('plain')).toBe(false)
    expect(holdsExpression(['x', { k: [1, true, null] }])).toBe(false)
    expect(holdsExpression(undefined)).toBe(false)
  })

  it('finds one in a key', () => {
    expect(holdsExpression({ '${var.a}': 'x' })).toBe(true)
  })

  it('looks through a list or a map once', () => {
    let reads = 0
    const map = new Proxy(
      { a: 'x' },
      {
        ownKeys(target) {
          reads++
          return Reflect.ownKeys(target)
        },
      },
    )
    expect(holdsExpression(map)).toBe(false)
    expect(holdsExpression(map)).toBe(false)
    expect(reads).toBe(1)
  })
})

describe('GivenTexts', () => {
  const given = (here: unknown, there: unknown, texts: string[]) => {
    const all = new GivenTexts()
    all.add(here, there)
    return texts.filter((text) => all.has(text))
  }
  const texts = ['a', 'b', 'c']

  it('has each text that is another one in the same place', () => {
    expect(given('a', 'a', texts)).toEqual([])
    expect(given('a', '?', texts)).toEqual(['a'])
    expect(given(['a', 'b'], ['a', '?'], texts)).toEqual(['b'])
    const here = { x: 'a', y: [{ z: 'b' }, 'c'] }
    expect(given(here, { x: 'a', y: [{ z: '?' }, 'c'] }, texts)).toEqual(['b'])
  })

  it('has each text that has no place there', () => {
    const here = { x: 'a', y: ['b', null, 1] }
    for (const there of [undefined, null, '?', {}, { x: '?', y: null }])
      expect(given(here, there, texts)).toEqual(['a', 'b'])
    expect(given(null, undefined, texts)).toEqual([])
  })

  it('compares a value with each other one, and once', () => {
    let reads = 0
    const here = {
      get x() {
        reads++
        return 'a'
      },
    }
    const all = new GivenTexts()
    const same = { x: 'a' }
    for (const there of [same, same, same]) all.add(here, there)
    expect([reads, all.has('a')]).toEqual([1, false])
    all.add(here, { x: '?' })
    expect(all.has('a')).toBe(true)
  })
})

describe('readsGiven', () => {
  const GIVEN = { environment: '${var.env}' }

  it('never in a root: its variables hold no text of a call', () => {
    const s = scope({ 'var.tags': GIVEN, [argumentGiven('tags')]: true }, true)
    expect(readsGiven('${var.tags}', s)).toBe(false)
    expect(readsGiven('${each.key}', s, true)).toBe(false)
  })

  it('reads a variable that holds an expression: the call of the module gave it', () => {
    const s = scope({
      'var.tags': GIVEN,
      'var.one': '${var.env}',
      'var.own': { environment: 'production' },
    })
    expect(readsGiven('${var.tags}', s)).toBe(true)
    expect(readsGiven('${var.one}', s)).toBe(true)
    expect(readsGiven('${lower(var.one)}', s)).toBe(true)
    expect(readsGiven({ a: ['${var.tags.environment}'] }, s)).toBe(true)
    expect(readsGiven('${var.own}', s)).toBe(false)
    expect(readsGiven('${var.none}', s)).toBe(false)
    expect(readsGiven('plain', s)).toBe(false)
  })

  it('an expression in a key of what the variable holds counts', () => {
    const s = scope({ 'var.sets': { '${var.pre}uction': 'x' } })
    expect(readsGiven('${var.sets}', s)).toBe(true)
  })

  it('reads a key of a map that the module writes, where the key is such a text', () => {
    const s = scope({
      'var.e': '${var.live ? "production" : "development"}',
      'var.own': 'staging',
      'local.sets': { '${var.e}': 'x' },
      'local.owns': { '${var.own}': 'x', 'a${"b"}': { n: 1 } },
    })
    expect(readsGiven({ '${var.e}': { n: 1 } }, s)).toBe(true)
    expect(readsGiven({ 'pre-${var.e}': 'x', plain: 'y' }, s)).toBe(true)
    expect(readsGiven([{ a: { '${var.e}': 'x' } }], s)).toBe(true)
    expect(readsGiven('${local.sets}', s)).toBe(true)
    // A key with a name of the module itself, or with no name.
    expect(readsGiven({ '${var.own}': 'x' }, s)).toBe(false)
    expect(readsGiven('${local.owns}', s)).toBe(false)
  })

  it('leaves the keys to readsOutside as they were: only values are read there', () => {
    const s = scope({ 'var.first': true }, true)
    expect(readsOutside({ '${var.first}': 'x' }, s)).toBe(false)
    expect(readsOutside({ a: '${var.first}' }, s)).toBe(true)
  })

  it('counts the keys that it reads as steps of the walk', () => {
    // Each of 2,400 values costs two steps, and each key three: queued, read,
    // and the name in it. That is more than one walk may take, so it is cut
    // short, which is a yes. Without the step for a key queued it is not.
    const keyed = Object.fromEntries(
      Array.from({ length: 2_400 }, (_, i) => [`\${var.own}${i}`, 'x']),
    )
    expect(readsGiven(keyed, scope({ 'var.own': 'staging' }))).toBe(true)
    const fewer = Object.fromEntries(
      Array.from({ length: 1_900 }, (_, i) => [`\${var.own}${i}`, 'x']),
    )
    expect(readsGiven(fewer, scope({ 'var.own': 'staging' }))).toBe(false)
    // A plain key is not read, so it costs nothing: 4,000 of them, beside one
    // value with an expression, are no more than a walk may take.
    const plain = {
      ...Object.fromEntries(
        Array.from({ length: 4_000 }, (_, i) => [`k${i}`, 'x']),
      ),
      last: '${var.own}',
    }
    expect(readsGiven(plain, scope({ 'var.own': 'staging' }))).toBe(false)
  })

  it('reads one through a chain of locals, inside lists and maps', () => {
    const s = scope({
      'var.tags': GIVEN,
      'local.a': '${local.b}',
      'local.b': ['x', { k: '${merge(var.tags, {})}' }],
      'local.c': ['x', { k: '${local.d}' }],
      'local.d': 'plain',
    })
    expect(readsGiven('${local.a}', s)).toBe(true)
    expect(readsGiven('${local.c}', s)).toBe(false)
  })

  it('reads a variable that is marked, whatever it holds', () => {
    const s = scope({
      'var.tags': { environment: 'production' },
      [argumentGiven('tags')]: true,
      'local.t': '${var.tags}',
    })
    expect(readsGiven('${local.t}', s)).toBe(true)
  })

  it('reads each.* where the element is marked, unless told otherwise', () => {
    const marked = scope({ [ELEMENT_GIVEN]: true, 'local.e': '${each.key}' })
    expect(readsGiven('${each.value.a}', marked)).toBe(true)
    expect(readsGiven('${local.e}', marked)).toBe(true)
    expect(readsGiven('${local.e}', marked, false)).toBe(false)
    const plain = scope({ 'local.e': '${each.key}' })
    expect(readsGiven('${local.e}', plain)).toBe(false)
    expect(readsGiven('${local.e}', plain, true)).toBe(true)
  })

  it('takes the element as marked whatever the mark holds, and not where it is false', () => {
    // A resource marks its own element with the element as it is without
    // what the module was given (`normalize.ts`).
    const withElement = scope({
      [ELEMENT_GIVEN]: { key: 'a', value: 'x' },
    })
    expect(readsGiven('${each.key}', withElement)).toBe(true)
    expect(readsGiven('${each.key}', scope({ [ELEMENT_GIVEN]: false }))).toBe(
      false,
    )
  })

  it('does not walk what a variable holds: a long list of plain texts is a no', () => {
    const s = scope({ 'var.list': Array.from({ length: 6_000 }, () => 'x') })
    expect(readsGiven('${var.list}', s)).toBe(false)
  })

  it('keeps its answers apart from those of readsOutside', () => {
    const s = scope({
      'var.tags': GIVEN,
      'local.t': '${var.tags}',
      'var.own': 'x',
      [argumentFromOutside('own')]: true,
      'local.o': '${var.own}',
    })
    expect(readsOutside('${local.t}', s)).toBe(false)
    expect(readsGiven('${local.t}', s)).toBe(true)
    expect(readsOutside('${local.o}', s)).toBe(true)
    expect(readsGiven('${local.o}', s)).toBe(false)
    // And asked again, in the other order.
    expect(readsGiven('${local.t}', s)).toBe(true)
    expect(readsOutside('${local.t}', s)).toBe(false)
  })

  it('answers for locals in a circle', () => {
    const none = scope({ 'local.a': '${local.b}', 'local.b': '${local.a}' })
    expect(readsGiven('${local.a}', none)).toBe(false)
    const one = scope({
      'var.tags': GIVEN,
      'local.a': '${local.b}',
      'local.b': ['${local.a}', '${var.tags}'],
    })
    expect(readsGiven('${local.a}', one)).toBe(true)
    expect(readsGiven('${local.b}', one)).toBe(true)
  })
})
