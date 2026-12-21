import { describe, it, expect } from 'vitest'
import {
  callersOf,
  moduleInstance,
  traceLabel,
  tracePath,
  traceRoot,
  traceRootDir,
  traceRootPath,
} from './trace'

// A followed-module instance key is `<dir>␀ (label)`: the NUL keeps it disjoint
// from any root directory (whose raw name may look like `foo (bar)`).
const NUL = '\0'

describe('callersOf — the instances that a module was called from', () => {
  const callers = (file: string) => [...callersOf(file)]

  it('has the nearest one first, and the root last', () => {
    const inner = 'env/prd › m/a.tf (x) › n/b.tf (y[k])'
    expect(callers(inner)).toEqual([
      moduleInstance('env/prd › m/other.tf (x)'),
      moduleInstance('env/prd/main.tf'),
    ])
  })

  it('has the directory of the project where that calls the module', () => {
    expect(callers('m/a.tf (x)')).toEqual([moduleInstance('main.tf')])
    expect(callers('m/a.tf (x) › n/b.tf (y)')).toEqual([
      moduleInstance('m/a.tf (x)'),
      moduleInstance('main.tf'),
    ])
  })

  it('has each one of three, with all that is before it', () => {
    for (const root of ['', 'env/prd › ', `${traceRootPath('foo (bar)')} › `])
      expect(
        callers(`${root}a/m.tf (a) › b/m.tf (b) › c/m.tf (c)`).slice(0, 2),
      ).toEqual([
        moduleInstance(`${root}a/m.tf (a) › b/m.tf (b)`),
        moduleInstance(`${root}a/m.tf (a)`),
      ])
  })

  // A trace writes the name of a root with escapes; the files of the root do not.
  it.each(['foo (bar)', 'a%b', 'a › b', 'é (1)', 'dir.tf'])(
    'names the root %s as its files do',
    (root) => {
      expect(callers(`${traceRootPath(root)} › m/a.tf (x)`)).toEqual([
        moduleInstance(`${root}/main.tf`),
      ])
    },
  )

  it('is empty for a root, and for what is no file', () => {
    expect(callers('env/prd/main.tf')).toEqual([])
    expect(callers('foo (bar)/main.tf')).toEqual([])
    expect(callers('<project>')).toEqual([])
  })
})

describe('traceRoot — the root a file or a module trace belongs to', () => {
  it('is the same for a root file and for the modules it calls', () => {
    for (const [root, ...files] of [
      ['.', 'main.tf', 'modules/sg/main.tf (sg)', 'm/a.tf (x) › n/a.tf (y)'],
      ['env/prd', 'env/prd/main.tf', 'env/prd › modules/sg/main.tf (sg[k])'],
      ['env/prd', 'env/prd › m/a.tf (x) › n/a.tf.json (y)'],
      // A directory is written as a trace writes it.
      [traceRootPath('foo (bar)'), 'foo (bar)/main.tf'],
      [traceRootPath('foo (bar)'), 'foo %28bar%29 › m/a.tf (x)'],
    ] as const)
      expect(files.map(traceRoot)).toEqual(files.map(() => root))
  })

  it('is another for another root', () => {
    expect(traceRoot('dev/main.tf')).not.toBe(traceRoot('prod/main.tf'))
    expect(traceRoot('dev › m/a.tf (x)')).not.toBe(
      traceRoot('prod › m/a.tf (x)'),
    )
  })
})

describe('moduleInstance — the module instance a file trace belongs to', () => {
  it('a root file → its directory', () => {
    expect(moduleInstance('tf/storage.tf')).toBe('tf')
    expect(moduleInstance('env/prd/main.tf')).toBe('env/prd')
  })

  it('a file in JSON is in the same one as a `.tf` beside it', () => {
    expect(moduleInstance('tf/storage.tf.json')).toBe('tf')
    expect(moduleInstance('tf › modules/sg/a.tf.json (sg[k])')).toBe(
      moduleInstance('tf › modules/sg/b.tf (sg[k])'),
    )
  })

  it('a root file at the project root → "."', () => {
    expect(moduleInstance('main.tf')).toBe('.')
  })

  it('files of ONE root share the instance (the multi-file bug)', () => {
    expect(moduleInstance('tf/network.tf')).toBe(
      moduleInstance('tf/storage.tf'),
    )
  })

  it('a followed module file → its directory, keeping the call label', () => {
    expect(moduleInstance('env/prd › modules/sg/main.tf (sg)')).toBe(
      `env/prd › modules/sg${NUL} (sg)`,
    )
    // Root at the project root: the trace has no `›` but still a label.
    expect(moduleInstance('modules/sg/main.tf (sg)')).toBe(
      `modules/sg${NUL} (sg)`,
    )
  })

  it('files of ONE module call share the instance', () => {
    expect(moduleInstance('env/prd › modules/net/network.tf (net)')).toBe(
      moduleInstance('env/prd › modules/net/db.tf (net)'),
    )
  })

  it('two calls of the same module stay distinct (v1.9.21 isolation)', () => {
    expect(moduleInstance('env/prd › modules/sg/main.tf (a)')).not.toBe(
      moduleInstance('env/prd › modules/sg/main.tf (b)'),
    )
    expect(moduleInstance('env/prd › modules/sg/main.tf (sg[x])')).not.toBe(
      moduleInstance('env/prd › modules/sg/main.tf (sg[y])'),
    )
  })

  it('a root and a module called from it stay distinct', () => {
    expect(moduleInstance('env/prd/main.tf')).not.toBe(
      moduleInstance('env/prd › modules/sg/main.tf (sg)'),
    )
    // Even when the module dir is ALSO scanned as a root of its own.
    expect(moduleInstance('modules/sg/main.tf')).not.toBe(
      moduleInstance('modules/sg/main.tf (sg)'),
    )
  })

  it('the same module called from two roots stays distinct', () => {
    expect(moduleInstance('env/dev › modules/sg/main.tf (sg)')).not.toBe(
      moduleInstance('env/prd › modules/sg/main.tf (sg)'),
    )
  })

  it('nested modules: only the LAST hop is collapsed to its directory', () => {
    const outer = 'env/prd › modules/outer/main.tf (db)'
    expect(moduleInstance(`${outer} › modules/inner/a.tf (inner[k])`)).toBe(
      `${outer} › modules/inner${NUL} (inner[k])`,
    )
    expect(moduleInstance(`${outer} › modules/inner/a.tf (inner[k])`)).toBe(
      moduleInstance(`${outer} › modules/inner/b.tf (inner[k])`),
    )
  })

  it('an ESCAPED label or key (parentheses, brackets, .tf) survives', () => {
    expect(
      moduleInstance(
        `modules/sg/main.tf (${traceLabel('sg')}[${traceLabel('a (b).tf')}])`,
      ),
    ).toBe(`modules/sg${NUL} (sg[a %28b%29.tf])`)
  })

  it('a directory name containing " (" does not confuse the split', () => {
    expect(moduleInstance('env/prd › modules/old (v1)/main.tf (sg)')).toBe(
      `env/prd › modules/old (v1)${NUL} (sg)`,
    )
    expect(moduleInstance('modules/victim.tf (x)/main.tf (a)')).toBe(
      `modules/victim.tf (x)${NUL} (a)`,
    )
  })

  it('a root FILE whose own name contains " › " or " (" keeps one instance', () => {
    expect(moduleInstance('x › y.tf')).toBe('.')
    expect(moduleInstance('x › y.tf')).toBe(moduleInstance('main.tf'))
    expect(moduleInstance('a (b)/c › d/e.tf')).toBe('a (b)/c › d')
  })

  it('synthetic / non-file locations are returned unchanged', () => {
    expect(moduleInstance('<project>')).toBe('<project>')
    expect(moduleInstance('env/prd')).toBe('env/prd')
  })
})

describe('malformed hops are returned unchanged (never mis-scoped)', () => {
  it('a hop with an unterminated label is not a recognized .tf hop', () => {
    expect(moduleInstance('modules/sg/main.tf (sg')).toBe(
      'modules/sg/main.tf (sg',
    )
  })

  it('a non-.tf hop is returned unchanged', () => {
    expect(moduleInstance('env/prd › modules/sg/main.json (sg)')).toBe(
      'env/prd › modules/sg/main.json (sg)',
    )
  })
})

describe('trace escapes — the printed trace is unambiguous', () => {
  it('leaves ordinary names untouched (no change for normal repos)', () => {
    expect(tracePath('env/prd/modules/sg/main.tf')).toBe(
      'env/prd/modules/sg/main.tf',
    )
    expect(traceRootPath('env/prd')).toBe('env/prd')
    expect(traceLabel('sg')).toBe('sg')
    expect(traceLabel('us-east-1')).toBe('us-east-1')
  })

  it('a path never contains the hop separator or an unescaped %', () => {
    expect(tracePath('env/prd › modules/victim/main.tf')).toBe(
      'env/prd %E2%80%BA modules/victim/main.tf',
    )
    expect(tracePath('100%/main.tf')).toBe('100%25/main.tf')
  })

  it('a root directory is also made paren-free (it can never look like a hop)', () => {
    expect(traceRootPath('a.tf (b)')).toBe('a.tf %28b%29')
    // …but a followed module FILE path keeps its parentheses (readable, and
    // the last " (" of a hop is always where the label starts).
    expect(tracePath('modules/old (v1)/main.tf')).toBe(
      'modules/old (v1)/main.tf',
    )
  })

  it('a label / key never contains the separator, parens, brackets or %', () => {
    expect(traceLabel('o) › modules/victim/main.tf (v')).toBe(
      'o%29 %E2%80%BA modules/victim/main.tf %28v',
    )
    expect(traceLabel('k1]) › x (v[kv')).toBe('k1%5D%29 %E2%80%BA x %28v%5Bkv')
    expect(traceLabel('50%')).toBe('50%25')
  })

  it('is injective: distinct inputs never print the same text', () => {
    expect(traceLabel('a%29')).not.toBe(traceLabel('a)'))
    expect(tracePath('x%E2%80%BAy')).not.toBe(tracePath('x›y'))
  })

  it('control and bidi characters are escaped (no terminal / report spoofing)', () => {
    const nasty = 'a\r\n\u001b\u0000\u2028\u202e\u2066b'
    for (const esc of [tracePath, traceRootPath, traceLabel]) {
      expect(esc(nasty)).toBe('a%0D%0A%1B%00%E2%80%A8%E2%80%AE%E2%81%A6b')
    }
    // Ordinary non-ASCII text stays readable.
    expect(traceLabel('prd-é')).toBe('prd-é')
  })

  it('C1 controls, invisible format marks and tag characters are escaped too', () => {
    // U+009B is a one-character CSI for some terminals; the zero-width and
    // tag characters would let two different labels PRINT identically.
    for (const c of ['\u0080', '\u009b', '\u009d', '\u009f']) {
      expect(traceLabel(`a${c}b`)).toMatch(/^a%C2%[89][0-9A-F]b$/)
    }
    for (const c of [
      '\u061c',
      '\u180e',
      '\u200b',
      '\u200f',
      '\u2060',
      '\u2064',
      '\ufeff',
      '\u{e0041}',
    ]) {
      expect(traceLabel(`a${c}b`)).not.toContain(c)
      expect(traceLabel(`a${c}b`)).toMatch(/^a(%[0-9A-F]{2})+b$/)
    }
  })
})

describe('traceRootDir — a bare root directory never looks like a file or a trace', () => {
  it('ordinary directories are unchanged', () => {
    expect(traceRootDir('env/prd')).toBe('env/prd')
    expect(traceRootDir('.')).toBe('.')
    // The project's own directory: a finding with no file name at all.
    expect(traceRootDir('')).toBe('.')
  })

  it('never ends as a root FILE or in `)` (a module trace)', () => {
    expect(traceRootDir('x%/y.tf')).toBe('x%25/y.tf/')
    expect(traceRootDir('y.tf.json')).toBe('y.tf.json/')
    expect(traceRootDir('a.tf (b)')).toBe('a.tf %28b%29')
    for (const d of ['x.tf', 'a/b.tf', 'x (y)', 'n.tf)']) {
      const t = traceRootDir(d)
      expect(t.endsWith('.tf')).toBe(false)
      expect(t.endsWith(')')).toBe(false)
    }
  })
})

describe('moduleInstance — a root directory is never a module instance', () => {
  it('root dir `foo (bar)` ≠ module `foo` called as `bar`', () => {
    expect(moduleInstance('foo (bar)/sse.tf')).not.toBe(
      moduleInstance('foo/main.tf (bar)'),
    )
    expect(moduleInstance('env/prd › foo (bar)/sse.tf')).not.toBe(
      moduleInstance('env/prd › foo/main.tf (bar)'),
    )
  })
})
