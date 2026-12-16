import { afterEach, describe, expect, it } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { parseTf } from './parse'

const made: string[] = []
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true })
})

const call = (label: string, source: string, more = '') =>
  `module "${label}" {\n  source = "${source}"\n${more}}\n`

/** A module that says which folder it is, and calls others. */
const at = (folder: string, calls = '') =>
  `resource "aws_instance" "i" {\n  ami = "${folder}"\n}\n${calls}`

/** Writes the files and the links, each `[link, what it leads to]`. */
function project(
  files: Record<string, string>,
  links: [string, string][] = [],
): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-module-folder-'))
  made.push(dir)
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), text)
  }
  for (const [link, to] of links) fs.symlinkSync(to, path.join(dir, link))
  return dir
}

/** The folders that the modules of the root `env` are read from, and why a
 *  module is not followed. */
async function read(
  files: Record<string, string>,
  links: [string, string][] = [],
  { projectRoot = '.', root = 'env' } = {},
) {
  const dir = project(files, links)
  const r = await parseTf(path.join(dir, root), path.join(dir, projectRoot))
  if (!r.ok) throw new Error(JSON.stringify(r.error))
  const { resources, skips, settings } = r.value
  return {
    folders: resources.map((x) => {
      const ami = x.attributes.ami
      return ami?.kind === 'literal' ? ami.value : undefined
    }),
    files: resources.map((x) => x.file),
    skips: skips.map((s) => `${s.label}: ${s.reason}`),
    off: settings.modules.filter((m) => m.off).map((m) => m.file),
  }
}

// What Terraform 1.17.3 and OpenTofu 1.13.11 plan for each, unless it says so.
describe('the folder of a local module', () => {
  it('is found from the real folder of the module that calls it', async () => {
    const files = {
      'env/main.tf': call('m', './link'),
      'env/n/main.tf': at('beside the link'),
      'shared/m/main.tf': at('m', call('n', '../n')),
      'shared/n/main.tf': at('beside the module'),
    }
    const found = await read(files, [['env/link', '../shared/m']])
    expect(found.folders.sort()).toEqual(['beside the module', 'm'])
    expect(found.files.sort()).toEqual([
      'env › env/link/main.tf (m)',
      'env › env/link/main.tf (m) › shared/n/main.tf (n)',
    ])
  })

  it('is found so with nothing beside the link', async () => {
    const files = {
      'env/main.tf': call('m', './link'),
      'shared/m/main.tf': at('m', call('n', '../n')),
      'shared/n/main.tf': at('beside the module'),
    }
    const found = await read(files, [['env/link', '../shared/m']])
    expect(found.folders.sort()).toEqual(['beside the module', 'm'])
    expect(found.skips).toEqual([])
  })

  it('is not one beside the link, with none beside the module', async () => {
    const files = {
      'env/main.tf': call('m', './link'),
      'env/n/main.tf': at('beside the link'),
      'shared/m/main.tf': at('m', call('n', '../n')),
    }
    const found = await read(files, [['env/link', '../shared/m']])
    expect(found.folders).toEqual(['m'])
    expect(found.skips).toEqual(['n: module path not found'])
  })

  it('is found from the real folder of a root that is a link', async () => {
    const files = {
      'envs/prod/main.tf': call('m', '../m'),
      'envs/m/main.tf': at('beside the root'),
      'm/main.tf': at('beside the link'),
    }
    const found = await read(files, [['env', 'envs/prod']])
    expect(found.folders).toEqual(['beside the root'])
  })

  // A link in the middle of a source is not followed to go up from it.
  it('is found by the text of the source, where a link is in it', async () => {
    const files = {
      'env/main.tf': call('m', './link/../m'),
      'env/m/main.tf': at('by the text'),
      'shared/x/main.tf': '',
      'shared/m/main.tf': at('by the link'),
    }
    const found = await read(files, [['env/link', '../shared/x']])
    expect(found.folders).toEqual(['by the text'])
  })

  it('is in the project also with a name that starts with two dots', async () => {
    const found = await read({
      'env/main.tf': call('m', '../..m'),
      '..m/main.tf': at('..m'),
    })
    expect(found).toMatchObject({ folders: ['..m'], skips: [] })
  })

  // What is in it is checked as before, and so is what is below it.
  it('may be a link out of the project, with a module below it', async () => {
    const files = {
      'project/env/main.tf': call('m', './link'),
      'out/m/main.tf': at('m', call('n', './n') + call('o', '../o')),
      'out/m/n/main.tf': at('n'),
      'out/o/main.tf': at('o'),
      'project/o/main.tf': at('wrong'),
    }
    const found = await read(files, [['project/env/link', '../../out/m']], {
      projectRoot: 'project',
      root: 'project/env',
    })
    expect(found.folders.sort()).toEqual(['m', 'n'])
    expect(found.files).toContain(
      'env › env/link/main.tf (m) › env/link/n/main.tf (n)',
    )
    expect(found.skips).toEqual([
      'o: source resolves outside the scanned project',
    ])
  })

  it('stays the same where the project is reached by a link', async () => {
    const files = {
      'real/env/main.tf': call('m', '../m'),
      'real/m/main.tf': at('m', call('n', './n')),
      'real/m/n/main.tf': at('n'),
    }
    const found = await read(files, [['project', 'real']], {
      projectRoot: 'project',
      root: 'project/env',
    })
    expect(found.files.sort()).toEqual([
      'env › m/main.tf (m)',
      'env › m/main.tf (m) › m/n/main.tf (n)',
    ])
  })

  // The tools go on until they stop with an error.
  it('is read once where a link leads back to the module', async () => {
    const files = {
      'env/main.tf': call('m', './m'),
      'env/m/main.tf': at('m', call('again', './up/m')),
    }
    const found = await read(files, [['env/m/up', '..']])
    expect(found.folders).toEqual(['m'])
    expect(found.skips).toEqual(['again: module cycle detected'])
  })

  it('of a module that is off is found the same way', async () => {
    const files = {
      'env/main.tf': call('m', './link', '  count = 0\n'),
      'env/n/main.tf': '',
      'shared/m/main.tf': call('n', '../n'),
      'shared/n/main.tf': '',
    }
    const found = await read(files, [['env/link', '../shared/m']])
    expect(found.off.sort()).toEqual(['env/link', 'shared/n'])
  })
})

describe('a source with a backslash', () => {
  it.each(['./mods\\\\m', '.\\\\mods\\\\m', './mods/x\\\\..\\\\m'])(
    '%s is read as one with a slash',
    async (source) => {
      const found = await read({
        'env/main.tf': call('m', source),
        'env/mods/m/main.tf': at('mods/m'),
      })
      expect(found).toMatchObject({ folders: ['mods/m'], skips: [] })
    },
  )

  it('may go up', async () => {
    const found = await read({
      'env/main.tf': call('m', '..\\\\m'),
      'm/main.tf': at('m'),
    })
    expect(found).toMatchObject({ folders: ['m'], skips: [] })
  })

  // Windows has no such names.
  it.skipIf(path.sep === '\\')(
    'never leads to a folder with one in its name',
    async () => {
      const found = await read({
        'env/main.tf': call('m', './mods\\\\m'),
        'env/mods\\m/main.tf': at('a name with a backslash'),
        'env/mods/m/main.tf': at('mods/m'),
      })
      expect(found.folders).toEqual(['mods/m'])
    },
  )

  it('is a local module for the rules on versions', async () => {
    const dir = project({
      'env/main.tf': call('m', '.\\\\m'),
      'env/m/a.tf': '',
    })
    const r = await parseTf(path.join(dir, 'env'), dir)
    expect(r.ok && r.value.moduleCalls.map((m) => m.registry)).toEqual([false])
  })
})

// The tools use the value of a variable with `const = true`. OpenTofu takes any
// that has one.
describe('a source with an expression', () => {
  it.each(['./${var.d}', '../env/${var.d}', './%{ if true }m%{ endif }'])(
    '%s is not known, also with a folder of that name',
    async (source) => {
      const found = await read({
        'env/main.tf': `variable "d" {\n  default = "m"\n}\n${call('m', source)}`,
        [`env/${source.replace('../env/', './')}/main.tf`]: at('that name'),
        'env/m/main.tf': at('m'),
      })
      expect(found.folders).toEqual([])
      expect(found.skips).toEqual(['m: source has an expression'])
    },
  )

  it('is not read for its settings either', async () => {
    const found = await read({
      'env/main.tf': call('m', './${var.d}', '  count = 0\n'),
      'env/${var.d}/main.tf': '',
    })
    expect(found.off).toEqual([])
  })
})

describe('a source with a character that is not valid', () => {
  // Node and Go read such bytes as another number of characters.
  it.each([
    ['a byte', Buffer.from('./\xe2\x82', 'latin1')],
    ['half a character', './\\ud800'],
    ['the sign for it', './\ufffd'],
  ])('is not known: %s', async (_, source) => {
    const dir = project({ 'env/\ufffd/main.tf': at('wrong') })
    fs.writeFileSync(
      path.join(dir, 'env/main.tf.json'),
      Buffer.concat([
        Buffer.from('{"module":{"m":{"source":"'),
        Buffer.from(source),
        Buffer.from('"}}}'),
      ]),
    )
    const r = await parseTf(path.join(dir, 'env'), dir)
    expect(r.ok && r.value.resources).toEqual([])
    expect(r.ok && r.value.skips.map((s) => s.reason)).toEqual([
      'source has a character that is not valid',
    ])
  })
})

// HCL makes one character of a letter and its accent, in a `.tf.json` file too.
// On some disks these are two folders.
it('a source in JSON is in the form that HCL gives it', async () => {
  const found = await read({
    'env/main.tf.json': '{"module":{"m":{"source":"./e\u0301"}}}',
    'env/\u00e9/main.tf': at('one character'),
  })
  expect(found.files).toEqual(['env › env/\u00e9/main.tf (m)'])
})
