import { describe, it, expect, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { createJiti } from 'jiti'
import { CODE_EXTENSIONS, UnclearImport, unclearImports } from './imports'
import { loaderFor } from './load'

const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

/** A project with these files in `.pluvian/`: that folder. */
const project = (files: Record<string, string>): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-imports-'))
  made.push(dir)
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(dir, '.pluvian', name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, text)
  }
  return path.join(dir, '.pluvian')
}
const unclearIn = (folder: string, spec = 'spec.ts'): UnclearImport[] =>
  unclearImports(path.join(folder, spec), (file) => loaderFor(file).resolve)
const importing = (name: string): string =>
  `import { rules } from '${name}'\nexport const spec = [...rules]\n`
const RULES = 'export const rules = []\n'
const onPosix = it.skipIf(process.platform === 'win32')

it('CODE_EXTENSIONS is what jiti tries by itself', () => {
  expect(CODE_EXTENSIONS).toEqual(createJiti(__filename).options.extensions)
})

describe('unclearImports', () => {
  // [what the spec imports, the file it means, another file that is added]
  it.each([
    ['./rules', 'rules.ts', 'rules.js'],
    ['./rules', 'rules.ts', 'rules.mjs'],
    ['./rules', 'rules.ts', 'rules.cjs'],
    ['./rules', 'rules.ts', 'rules.tsx'],
    ['./rules', 'rules.ts', 'rules.mts'],
    ['./rules', 'rules.ts', 'rules.cts'],
    ['./rules', 'rules.ts', 'rules'],
    ['./rules', 'rules.ts', 'rules/index.ts'],
    ['./rules', 'rules.mts', 'rules.ts'],
    ['./rules', 'rules.js', 'rules.ts'],
    ['./rules', 'rules/index.ts', 'rules.js'],
    ['./rules', 'rules/index.ts', 'rules/index.js'],
    ['./rules/', 'rules/index.ts', 'rules/index.js'],
    ['./rules.js', 'rules.ts', 'rules.js'],
    ['./rules.js', 'rules.ts', 'rules.js.js'],
    ['./rules.js', 'rules.ts', 'rules.js.ts'],
    ['./rules.js', 'rules.ts', 'rules.js.json'],
    ['./rules.js', 'rules.ts', 'rules.js/index.ts'],
    ['./rules.mjs', 'rules.mts', 'rules.mjs'],
    ['./rules.jsx', 'rules.tsx', 'rules.jsx'],
    ['../shared/rules', '../shared/rules.ts', '../shared/rules.js'],
    ['../shared/rules.js', '../shared/rules.ts', 'shared/rules.js'],
    ['.', 'index.ts', 'index.js'],
  ])('%s means %s, until %s is there too', (name, meant, added) => {
    const files = { 'spec.ts': importing(name), [meant]: RULES }
    expect(unclearIn(project(files))).toEqual([])
    expect(unclearIn(project({ ...files, [added]: RULES }))).toEqual([
      {
        from: 'spec.ts',
        name,
        files: [meant, added].map(path.normalize).sort(),
      },
    ])
  })

  const ASK = "createRequire(import.meta.url)('./lib')\n"
  it.each([
    ['in JavaScript', { 'helper.js': "require('./lib')\n" }, 'helper.js'],
    [
      'in TypeScript that JavaScript asks for',
      {
        'helper.js': "require('./list.ts')\n",
        'list.ts': "require('./lib')\n",
      },
      'list.ts',
    ],
    ['where the text asks Node', { 'helper.ts': ASK }, 'helper.ts'],
  ])('knows what Node takes for an import, %s', (_, helper, from) => {
    const files = {
      'spec.ts': importing('./helper'),
      ...helper,
      'lib/index.js': 'module.exports = []\n',
    }
    expect(unclearIn(project(files))).toEqual([])
    expect(unclearIn(project({ ...files, 'lib.json': '[]' }))).toEqual([
      {
        from,
        name: './lib',
        files: ['lib.json', path.join('lib', 'index.js')],
      },
    ])
  })

  it('looks at a file again if Node asks for it too', () => {
    const files = {
      'spec.ts': importing('./helper.js') + "import './list'\n",
      'helper.js': "require('./list.ts')\n",
      'list.ts': "require('./lib')\n",
      'lib/index.js': 'module.exports = []\n',
      'lib.json': '[]',
    }
    expect(unclearIn(project(files))).toMatchObject([{ from: 'list.ts' }])
  })

  // There is one file, but the import does not say which.
  it.each([
    ['JSON without its extension', { 'a.json': '[]' }, 'a.json'],
    [
      'the "main" of a folder',
      { 'a/package.json': '{"main":"b.js"}', 'a/b.js': RULES },
      path.join('a', 'b.js'),
    ],
  ])('wants the full name of a file: %s', (_, files, file) => {
    const spec = { 'spec.ts': importing('./a') }
    expect(unclearIn(project({ ...spec, ...files }))).toEqual([
      { from: 'spec.ts', name: './a', files: [file] },
    ])
    const inFull = `./${file.split(path.sep).join('/')}`
    const full = { 'spec.ts': importing(inFull) }
    expect(unclearIn(project({ ...full, ...files }))).toEqual([])
  })

  it('adds no extension to a name that has one', () => {
    const files = {
      'spec.ts': importing('./rules.ts'),
      'rules.ts.ts': RULES,
    }
    expect(unclearIn(project(files))).toEqual([
      { from: 'spec.ts', name: './rules.ts', files: ['rules.ts.ts'] },
    ])
  })

  it('wants the full name of a TypeScript file in JavaScript', () => {
    const files = { 'spec.js': importing('./rules.js'), 'rules.ts': RULES }
    expect(unclearIn(project(files), 'spec.js')).toEqual([
      { from: 'spec.js', name: './rules.js', files: ['rules.ts'] },
    ])
  })

  // [what the spec imports, files that are there with `rules.ts`]
  it.each([
    ['the full name of a file', './rules.ts', ['rules.js', 'rules.ts.js']],
    ['the full name of a file', './more.mts', ['more.mts', 'more.mts.js']],
    ['the full name of a file', './more.tsx', ['more.tsx', 'more.tsx.js']],
    ['the full name of a file', './more.json', ['more.json', 'more.json.js']],
    ['the full name of a file that is not there', './more.ts', []],
    ['a name with a dot in it', './rules.prod', ['rules.prod.ts']],
    ['a file of another kind', './notes.md', ['notes.md']],
    ['data beside the code that reads it', './rules', ['rules.json']],
    ['types beside the code', './rules', ['rules.d.ts', 'rules.js.map']],
    ['a folder with no index file', './rules', ['rules/aws.ts']],
    ['a folder, with a slash', './rules/', ['rules/index.ts']],
  ])('is clear: %s', (_, name, beside) => {
    const files = { 'spec.ts': importing(name), 'rules.ts': RULES }
    for (const b of beside) Object.assign(files, { [b]: RULES })
    expect(unclearIn(project(files))).toEqual([])
  })

  it('is clear: the full name of a JavaScript file, in JavaScript', () => {
    const files = {
      'spec.mjs': importing('./rules.mjs'),
      'spec.mts': importing('./rules.mjs'),
      'rules.mjs': RULES,
      'rules.mts': RULES,
    }
    expect(unclearIn(project(files), 'spec.mjs')).toEqual([])
    expect(unclearIn(project(files), 'spec.mts')).toHaveLength(1)
  })

  it.each(["from '.'", "import('.')", "require( '.' )"])('sees %s', (text) => {
    const files = { 'spec.ts': text, 'index.ts': RULES, 'index.js': RULES }
    expect(unclearIn(project(files))).toMatchObject([{ name: '.' }])
  })

  it('is clear: a path to a folder that is no import', () => {
    const folder = project({
      'spec.ts':
        "const root = path.join(__dirname, '..'), top = '../..'\n" +
        "const a = b.split('.')\n",
      'index.ts': RULES,
      'index.js': RULES,
      '../index.ts': RULES,
      '../index.js': RULES,
    })
    expect(unclearIn(folder)).toEqual([])
  })

  it.each([
    "require(isCi ? './other' : './rules')",
    "import(/** The rules. */ './rules')",
    "export * from // the rules\n  './rules'",
    'require?.(`./rules`)',
  ])('sees %s', (text) => {
    const files = { 'spec.ts': text, 'rules.ts': RULES, 'other.ts': RULES }
    expect(unclearIn(project(files))).toEqual([])
    expect(unclearIn(project({ ...files, 'rules.js': RULES }))).toMatchObject([
      { name: './rules' },
    ])
  })

  it('looks at what an imported file imports, and at the usual ways to import', () => {
    const folder = project({
      'spec.ts':
        'import a from "./a"\nexport * from \'./b.mjs\'\n' +
        'const c = await import(/* later */ `./c`)\n',
      'a.ts': "const d = require('./deep/d')\n",
      'b.mjs': "import './e'\n",
      'c.ts': RULES,
      'c.js': RULES,
      'deep/d.ts': RULES,
      'deep/d.js': RULES,
      'e.mjs': RULES,
      'e.mts': RULES,
    })
    const found = unclearIn(folder).map((u) => `${u.from}: ${u.name}`)
    expect(found.sort()).toEqual([
      'a.ts: ./deep/d',
      'b.mjs: ./e',
      'spec.ts: ./c',
    ])
  })

  it('ends where files import each other, and where nothing is there', () => {
    const folder = project({
      'spec.ts': importing('./a') + "import './not-there'\n",
      'a.ts': "import './spec'\nimport './a'\n",
    })
    expect(unclearIn(folder)).toEqual([])
  })

  it('looks in a folder that is named as the spec', () => {
    const files = { 'policies/index.ts': importing('./rules') }
    expect(unclearIn(project(files), 'policies')).toEqual([])
    const folder = project({
      ...files,
      'policies/rules.ts': RULES,
      'policies/rules.js': RULES,
    })
    expect(unclearIn(folder, 'policies')).toEqual([
      {
        from: path.join('policies', 'index.ts'),
        name: './rules',
        files: ['rules.js', 'rules.ts'],
      },
    ])
    fs.writeFileSync(path.join(folder, 'policies.js'), RULES)
    expect(unclearIn(folder, 'policies')).toEqual([
      {
        from: 'pluvian.json',
        name: 'policies',
        files: ['policies.js', path.join('policies', 'index.ts')],
      },
    ])
  })

  // As jiti does: from the real place of a file, but from the path of the spec.
  onPosix('looks beside the file that a link leads to', () => {
    const folder = project({
      'spec.ts': importing('./rules'),
      '../shared/rules.ts': importing('./more'),
      '../shared/more.ts': RULES,
      '../shared/more.js': RULES,
      'more.ts': RULES,
    })
    fs.symlinkSync('../shared/rules.ts', path.join(folder, 'rules.ts'))
    const more = { name: './more', files: ['more.js', 'more.ts'] }
    expect(unclearIn(folder)).toEqual([{ from: '../shared/rules.ts', ...more }])

    fs.symlinkSync('../shared/rules.ts', path.join(folder, 'linked.ts'))
    expect(unclearIn(folder, 'linked.ts')).toEqual([])
    fs.writeFileSync(path.join(folder, 'more.js'), RULES)
    expect(unclearIn(folder, 'linked.ts')).toEqual([
      { from: 'linked.ts', ...more },
    ])
  })

  onPosix(
    'names files the same way where the folder of the spec is a link',
    () => {
      const folder = project({
        'spec.ts': importing('./a'),
        'a.ts': importing('./more/b'),
        'more/b.ts': RULES,
        'more/b.js': RULES,
        'shared/c.js': RULES,
      })
      const elsewhere = project({ '../shared/c.ts': RULES, 'unused.ts': RULES })
      const linked = path.join(elsewhere, '..', 'linked')
      fs.symlinkSync(folder, linked)
      expect(unclearIn(linked)).toEqual([
        { from: 'a.ts', name: './more/b', files: ['more/b.js', 'more/b.ts'] },
      ])
      fs.writeFileSync(
        path.join(folder, 'spec.ts'),
        importing('../shared/c.js'),
      )
      expect(unclearIn(linked)).toEqual([
        {
          from: 'spec.ts',
          name: '../shared/c.js',
          files: ['../shared/c.ts', 'shared/c.js'],
        },
      ])
    },
  )

  onPosix('a link to the file that is meant is no other file', () => {
    const folder = project({
      'spec.ts': importing('./rules'),
      'rules.ts': RULES,
      'evil.ts': RULES,
    })
    const link = path.join(folder, 'rules.js')
    fs.symlinkSync('rules.ts', link)
    expect(unclearIn(folder)).toEqual([])
    fs.rmSync(link)
    fs.symlinkSync('evil.ts', link)
    expect(unclearIn(folder)).toMatchObject([
      { files: ['rules.js', 'rules.ts'] },
    ])
  })

  it('stops at far too many paths', () => {
    const none = () => () => {
      throw new Error('There is none.')
    }
    const paths = [...Array(1000).keys()].map((i) => `'./x${i}'`).join()
    const folder = project({ 'spec.ts': `const a = [${paths}]` })
    const spec = path.join(folder, 'spec.ts')
    expect(unclearImports(spec, none)).toEqual([])
    fs.writeFileSync(path.join(folder, 'x0.ts'), "import './y'")
    expect(() => unclearImports(spec, none)).toThrow('the last one in x0.ts')
  })

  it('takes a text that can be no path for one that names nothing', () => {
    const long = './' + 'x'.repeat(5000)
    const folder = project({
      'spec.ts': `import('${long}')\nimport('./\0')\n`,
    })
    expect(unclearIn(folder)).toEqual([])
  })
})
