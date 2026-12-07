import { describe, it, expect } from 'vitest'
import {
  buildScope,
  normalize,
  resolveLiteral,
  type Scope,
  canonicalValues,
} from './normalize'
import { interpolationBodies } from './template'

// P1 (ROADMAP "Template directives and escapes"): the resolver read template
// text it does not evaluate as a value. hcl2json renders a ternary inside a
// multi-part template as `%{if}…%{else}…%{endif}`, so this is not only
// hand-written directives: `"${var.open ? "0.0.0.0" : "10.0.0.0"}/0"` arrives
// as a directive and was taken as the literal text — a silent false pass.
const scope: Scope = new Map<string, unknown>([
  ['var.on', true],
  ['var.open', true],
  ['var.x', 'X'],
  ['local.l', ['a', 'b']],
])

describe('resolver — template structure', () => {
  it('a directive is never a value', () => {
    for (const s of [
      '%{if var.open}0.0.0.0/0%{else}10.0.0.0/8%{endif}',
      '%{if var.open}0.0.0.0%{else}10.0.0.0%{endif}/0',
      'x-%{if var.open}y%{endif}-${var.x}',
      '%{for c in local.l}${c}%{endfor}',
    ])
      expect(resolveLiteral(s, scope)).toBeUndefined()
  })

  it('an evaluator reads only a string that is exactly one `${…}`', () => {
    for (const s of [
      '${var.on ? "a" : "b"}-${var.x}',
      '${var.on ? "a" : "b"}%{if var.x == "X"}c%{endif}',
      '${concat(local.l)}${var.x}',
    ])
      expect(resolveLiteral(s, scope)).toBeUndefined()
    expect(resolveLiteral('${var.on ? "a" : "b"}', scope)).toBe('a')
    expect(resolveLiteral('${concat(local.l, ["c"])}', scope)).toEqual([
      'a',
      'b',
      'c',
    ])
    expect(resolveLiteral('pre-${var.x}-post', scope)).toBe('pre-X-post')
  })

  it('a function call is read only when it is the whole expression', () => {
    // `concat(local.l)[0]` is "a", not the list; `toset(…)` as plain text
    // (no `${`) is text, not a call.
    expect(resolveLiteral('${concat(local.l)[0]}', scope)).toBeUndefined()
    expect(resolveLiteral('${concat(local.l) == []}', scope)).toBeUndefined()
    expect(resolveLiteral('concat(local.l)', scope)).toBe('concat(local.l)')
  })

  it('a concatenation ends the interpolation at its own closing brace', () => {
    expect(resolveLiteral('pre-${var.on ? "}" : "b"}', scope)).toBe('pre-}')
  })

  // Code-quality gate (7c): a quoted operand was taken as its raw source text.
  it('a quoted operand or branch is a value only when it is plain text', () => {
    // A branch holding a template of its own is not its source text.
    expect(
      resolveLiteral('${var.on ? "${var.other}" : "b"}', scope),
    ).toBeUndefined()
    // A chosen branch's escapes are decoded as hcl2json decodes the string
    // written alone (7c gates round 17); a condition's are not read.
    expect(resolveLiteral('${var.on ? "a\\"b" : "c"}', scope)).toBe('a"b')
    expect(resolveLiteral('${var.x == "X" ? "y" : "n"}', scope)).toBe('y')
    expect(resolveLiteral('${var.x == "a\\"b" ? "y" : "n"}', scope)).toBe(
      undefined,
    )
    // An escaped template sequence in a branch is its text.
    expect(resolveLiteral('${var.on ? "$${a}" : "b"}', scope)).toBe('${a}')
  })

  it('an escape is literal text: `$${…}` is the text `${…}`', () => {
    expect(resolveLiteral('$${var.x}', scope)).toBe('${var.x}')
    expect(resolveLiteral('a-$${var.x}', scope)).toBe('a-${var.x}')
    expect(resolveLiteral('$$${var.x}', scope)).toBe('$${var.x}')
    expect(resolveLiteral('%%{if x}', scope)).toBe('%{if x}')
    expect(resolveLiteral('$${a}-${var.x}', scope)).toBe('${a}-X')
  })
})

describe('normalize — template attributes', () => {
  const resource = (attrs: Record<string, unknown>) => {
    const parsed = {
      variable: { on: [{ default: true }] },
      resource: { aws_db_instance: { x: [attrs] } },
    }
    const [r] = normalize(
      parsed as never,
      'main.tf',
      '',
      buildScope([parsed as never]),
    )
    return r!.attributes
  }

  it('a directive attribute is unresolved, never its text', () => {
    const a = resource({ identifier: '%{if var.on}a%{else}b%{endif}' })
    expect(a.identifier).toMatchObject({ kind: 'unresolved' })
  })

  it('an escaped attribute is its literal text', () => {
    const a = resource({ identifier: 'db-$${x}' })
    expect(a.identifier).toEqual({ kind: 'literal', value: 'db-${x}' })
  })

  // A ref inside a directive branch may not be in the value at all.
  it('a ref inside a directive is not the value’s resolved ref', () => {
    const a = resource({
      kms_key_id: '%{if var.on}${aws_kms_key.a.arn}%{endif}',
      option_group_name: '${aws_db_option_group.o.name}',
    })
    expect(a.kms_key_id).toMatchObject({ kind: 'unresolved' })
    expect(
      (a.kms_key_id as { resolvedRef?: unknown }).resolvedRef,
    ).toBeUndefined()
    expect(a.option_group_name).toMatchObject({
      kind: 'unresolved',
      resolvedRef: { type: 'aws_db_option_group', name: 'o' },
    })
  })
})

// 7c quality gate round 6: one form for every reader.
describe('canonicalValues — a reference in parentheses is written as that reference', () => {
  const D = '$' + '{'
  it('rewrites a whole value at any depth, and nothing else', () => {
    const parsed = JSON.parse(
      JSON.stringify({
        module: {
          m: [
            {
              u: D + '(local.u)}',
              c: D + 'local.c /* why */}',
              l: [D + '((var.x))}', D + '(a ? b : c)}', 'plain (text)'],
              t: 'x-' + D + '(local.u)}',
              k: { [D + '(var.k)}']: D + '(each.value.n)}' },
            },
          ],
        },
      }),
    ) as Record<string, unknown>
    expect(canonicalValues(parsed)).toEqual({
      module: {
        m: [
          {
            u: D + 'local.u}',
            c: D + 'local.c}',
            l: [D + 'var.x}', D + '(a ? b : c)}', 'plain (text)'],
            t: 'x-' + D + '(local.u)}',
            k: { [D + '(var.k)}']: D + 'each.value.n}' },
          },
        ],
      },
    })
  })

  it('keeps a `__proto__` key a key', () => {
    const parsed = JSON.parse(
      '{"__proto__": "' + D + '(local.u)}", "a": 1}',
    ) as Record<string, unknown>
    const out = canonicalValues(parsed)
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype)
    expect(Object.hasOwn(out, '__proto__')).toBe(true)
    expect(Object.getOwnPropertyDescriptor(out, '__proto__')?.value).toBe(
      D + 'local.u}',
    )
  })
})

// 7c security gate round 6: `password = ("hunter2")` was no literal, so the
// hardcoded secret passed `denyLiteral` (on `main` too). hcl2json folds
// `"${"x"}"` itself; parentheses or a comment keep the expression's source.
describe('canonicalValues — a literal in parentheses is written as that literal', () => {
  const D = '$' + '{'
  it('a plain-text string, a number or a boolean, as hcl2json writes the bare literal', () => {
    expect(
      canonicalValues({
        a: D + '("hunter2")}',
        b: D + '(5432)}',
        c: D + '((true))}',
        d: D + '"x" /* why */}',
        e: D + '(-1.50)}',
        // A template escape stays as written: the reader applies it.
        f: D + '("a$' + D + 'b}")}',
      }),
    ).toEqual({
      a: 'hunter2',
      b: 5432,
      c: true,
      d: 'x',
      e: -1.5,
      f: 'a$' + D + 'b}',
    })
  })

  // 7c quality gate round 7: hcl2json (and Terraform) give a string literal
  // in NFC, and `-0` as 0. The source in parentheses keeps the code points
  // as written: `("KMS")` with a Kelvin sign was not `KMS`, so `denyValue`
  // passed it (could-not-evaluate before the rewrite).
  it('as hcl2json gives it: a string in NFC, -0 as 0', () => {
    const kelvin = String.fromCodePoint(0x212a)
    const acute = String.fromCodePoint(0x301)
    const out = canonicalValues({
      k: D + '("' + kelvin + 'MS")}',
      e: D + '("Cafe' + acute + '")}',
      z: D + '(-0)}',
    })
    expect(out.k).toBe('KMS')
    expect(out.e).toBe('Caf' + String.fromCodePoint(0xe9))
    expect(Object.is(out.z, 0)).toBe(true)
    // A ternary's operand is read the same way.
    const env: Scope = new Map<string, unknown>([['var.env', 'prod']])
    expect(
      resolveLiteral(
        D + 'var.env == "prod" ? "' + kelvin + 'MS" : "HTTPS"}',
        env,
      ),
    ).toBe('KMS')
  })

  it('leaves what is not one plain literal', () => {
    const kept = {
      template: D + '("a-' + D + 'var.x}")}',
      backslash: D + '("a\\"b")}',
      heredoc: D + '(<<EOT\nhunter2\nEOT\n)}',
      nil: D + '(null)}',
      sum: D + '("a") + 1}',
      text: 'x-' + D + '("a")}',
    }
    expect(canonicalValues(kept)).toEqual(kept)
  })
})

// 7c security gate round 6: a value many resources read (a shared `local`)
// was re-read up to eight times per reader — a whole `${…}` handed back to
// the resolver as its own concatenation — 8–12× slower than `main` on large
// expressions (99 KB read by 100 policies: 8.4 s).
describe('a long value many resources read', () => {
  const ms = (f: () => void): number => {
    const t0 = performance.now()
    f()
    return performance.now() - t0
  }

  it('is read a bounded number of times per reader', () => {
    const D = '$' + '{'
    const u =
      D +
      '(var.c != <<A\n' +
      '  A  x {\n'.repeat(1000) +
      'A\n ? aws_iam_user.a.name : aws_iam_user.b.name)}'
    const policies: Record<string, unknown[]> = {}
    for (let i = 0; i < 100; i++) policies['p' + i] = [{ user: D + 'local.u}' }]
    const parsed = {
      variable: { c: [{}] },
      locals: [{ u }],
      resource: {
        aws_iam_user: { a: [{}], b: [{}] },
        aws_iam_user_policy: policies,
      },
    }
    const read = () =>
      normalize(parsed as never, 'main.tf', '', buildScope([parsed as never]))
    const rs = read()
    expect(rs).toHaveLength(102)
    expect(rs.find((r) => r.name === 'p0')?.attributes.user).toMatchObject({
      candidates: { open: false },
    })
    // Measured against one template scan of the value per reader, timed
    // just before, so a slower machine or coverage instrumentation slows
    // both: read once per reader ~4–12 scans' time; re-read per level
    // ~65–100. The best of five pairs: a busy moment slows one pair only
    // (three pairs once all landed in a busy spell, beside other work).
    // `interpolationBodies` scans it again each time, with the scanner
    // `readTemplate` uses (which keeps what it read of a long text).
    let ratio = Infinity
    for (let k = 0; k < 5; k++) {
      // 1000 scans, a tenth of their time: a few ms is too short to time.
      const scan =
        ms(() => {
          for (let i = 0; i < 1000; i++) interpolationBodies(u)
        }) / 10
      ratio = Math.min(ratio, ms(read) / scan)
    }
    expect(ratio).toBeLessThan(30)
    // The ratio is the assertion; under coverage, beside the other test
    // files, the reads may take seconds.
  }, 30_000)

  // The early return is for a whole `${…}` exactly: one with blanks inside
  // its braces is read again trimmed, so its reference is still followed.
  it('a whole interpolation with blanks inside its braces still resolves', () => {
    const s: Scope = new Map<string, unknown>([['local.pw', 'hunter2']])
    expect(resolveLiteral('$' + '{ local.pw }', s)).toBe('hunter2')
    expect(resolveLiteral('$' + '{local.pw}', s)).toBe('hunter2')
  })

  // 7c quality gate round 8: a template read from source (a quoted instance
  // index, `["K${var.s}"]`) was concatenated as written; Terraform's string
  // value is NFC, so the index named no instance — a false violation.
  it('a concatenation is a string in NFC', () => {
    const s: Scope = new Map<string, unknown>([['var.s', 'ey']])
    const kelvin = String.fromCodePoint(0x212a)
    expect(resolveLiteral(kelvin + '$' + '{var.s}', s)).toBe('Key')
  })
})
