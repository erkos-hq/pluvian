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

const VPC = 'resource "aws_vpc" "v" {\n}\n'

/** Writes the files and the links, each `[link, what it leads to]`. */
function project(
  files: Record<string, string>,
  links: [string, string][] = [],
): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-data-folder-'))
  made.push(dir)
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), text)
  }
  for (const [link, to] of links) {
    fs.mkdirSync(path.dirname(path.join(dir, link)), { recursive: true })
    fs.symlinkSync(to, path.join(dir, link))
  }
  return dir
}

/** How many resources the root `env` has, with why a module is not followed, or
 *  the file that stops the check. */
async function read(
  files: Record<string, string>,
  links: [string, string][] = [],
): Promise<string> {
  const dir = project(files, links)
  const r = await parseTf(path.join(dir, 'env'), dir)
  if (r.ok)
    return [
      r.value.resources.length,
      ...r.value.skips.map((s) => `${s.label}: ${s.reason}`),
    ].join(' ')
  if (r.error.kind !== 'DataFolderInvalid')
    throw new Error(JSON.stringify(r.error))
  return path.relative(dir, r.error.file).split(path.sep).join('/')
}

const FILES = {
  'env/main.tf': call('m', './m'),
  'env/m/main.tf': VPC,
}
const DATA = 'env/.terraform'
const LIST = `${DATA}/modules/modules.json`

// Terraform 1.17.3 and OpenTofu 1.13.11 write there with `init`, also through a
// link, and delete `modules/<labels>` for a module that the list does not have.
describe('a link in `.terraform`', () => {
  it.each<[string, string, string]>([
    ['to a module', `${DATA}/modules`, '../m'],
    ['to the root', `${DATA}/modules`, '..'],
    ['to the root', DATA, '.'],
    ['to a file of a module', LIST, '../../m/main.tf'],
    ['to a file of the root', `${DATA}/terraform.tfstate`, '../main.tf'],
    ['to a file that is not there', `${DATA}/terraform.tfstate`, '../b.tf'],
    ['to values that are not there', LIST, '../../z.auto.tfvars.json'],
    ['to a file of a module, not there', `${DATA}/environment`, '../m/b.tf'],
    ['in another letter case', 'env/.Terraform/Modules', '../m'],
    ['to a module in another letter case', `${DATA}/modules`, '../M'],
    ['to a file there', `${DATA}/environment`, '../M/b.tf'],
    ['to values there', `${DATA}/environment`, '../Terraform.TFVARS'],
    // `init` puts `<host>/<namespace>/<name>/<version>/<system>` there.
    ['for the providers', `${DATA}/providers`, '../m'],
    ['for a provider', `${DATA}/providers/x.io`, '../../m'],
    ['for a version', `${DATA}/providers/x.io/a/b/1.0.0`, '../../../../../m'],
    [
      'for a system',
      `${DATA}/providers/x.io/a/b/1.0.0/y`,
      '../../../../../../m',
    ],
    // It is unpacked there, through a link to a file or a folder too.
    [
      'for a file of a provider',
      `${DATA}/providers/x.io/a/b/1.0.0/y/b`,
      '../../../../../../../m/b.tf',
    ],
    [
      'for a folder of a provider',
      `${DATA}/providers/x.io/a/b/1.0.0/y/docs/c`,
      '../../../../../../../../m',
    ],
    // Another place for pluvian than for the tools, which start in the root.
    ['by the folder of a process', `${DATA}/modules`, '/proc/self/cwd/m'],
  ])('%s stops the check: %s -> %s', async (_, link, to) => {
    expect(await read(FILES, [[link, to]])).toBe(link)
  })

  // So does one with more links on its way than the system follows. How many that
  // is depends on where a program starts: the tools may still get there.
  it.each<[string, string, string]>([
    [DATA, '.terraform', DATA],
    [`${DATA}/modules`, 'modules', DATA],
    [`${DATA}/providers/x.io`, 'x.io', DATA],
    [`${DATA}/providers/x.io`, '../..', DATA],
    // The path is too long before there are too many links.
    [`${DATA}/providers/${'x'.repeat(200)}`, '../..', DATA],
    [LIST, 'modules.json', LIST],
  ])('that leads back stops the check: %s -> %s', async (link, to, named) => {
    const dir = project(FILES, [[link, to]])
    expect(await parseTf(path.join(dir, 'env'), dir)).toMatchObject({
      ok: false,
      error: {
        kind: 'DataFolderInvalid',
        file: path.join(dir, named),
        detail: expect.stringMatching(
          /^The path to what is in it has too many links/,
        ),
      },
    })
  })

  it.each([
    ['its whole path', ''],
    ['the other name that macOS has for it', '/System/Volumes/Data'],
  ])('stops the check where it leads to a module by %s', async (_, before) => {
    const dir = project(FILES)
    const data = path.join(dir, DATA)
    fs.mkdirSync(data)
    const to = before + path.join(fs.realpathSync.native(dir), 'env/m')
    fs.symlinkSync(to, path.join(data, 'modules'))
    expect(await parseTf(path.join(dir, 'env'), dir)).toMatchObject({
      ok: false,
      error: { kind: 'DataFolderInvalid', file: path.join(data, 'modules') },
    })
  })

  // The system counts the links from where a program starts. For the tools that
  // is the root, so those that lead to the root do not count.
  it('stops the check by many links, in a root with many on its way', async () => {
    const chain = (name: string, length: number, end: string) =>
      Array.from({ length }, (_, n): [string, string] => [
        `${name}/${n}`,
        n + 1 < length ? `${n + 1}` : end,
      ])
    const dir = project(FILES, [
      ...chain('root', 28, '../env'),
      ...chain('state', 38, '../env/b.tf'),
      [`${DATA}/terraform.tfstate`, '../../state/0'],
    ])
    const root = path.join(dir, 'root/0')
    expect(await parseTf(root, dir)).toMatchObject({
      ok: false,
      error: { file: path.join(root, '.terraform/terraform.tfstate') },
    })
  })

  it('stops the check for a link that a module is called by', async () => {
    const files = { ...FILES, 'env/main.tf': call('x', './n/x') }
    const modules: [string, string] = [`${DATA}/modules`, '../n']
    expect(
      await read({ ...files, 'env/n/README.md': '' }, [
        ['env/n/x', '../m'],
        modules,
      ]),
    ).toBe(modules[0])
  })

  it('stops the check where there is too much to look through', async () => {
    const many = Object.fromEntries(
      Array.from({ length: 150 }, (_, n) => [`cache/${n}/x`, '']),
    )
    // Each of the 150 leads back to all of them.
    const links = Array.from({ length: 150 }, (_, n): [string, string] => [
      `cache/${n}/up`,
      '..',
    ])
    expect(
      await read({ ...FILES, ...many }, [
        ...links,
        [`${DATA}/providers`, '../../cache'],
      ]),
    ).toBe(DATA)
  })

  it('stops the check where the name of a file is no valid text', async () => {
    const file = `${DATA}/providers/x.io/a\ufffd`
    expect(await read({ ...FILES, [file]: '' })).toBe(DATA)
  })

  it('stops the check for the values of the variables', async () => {
    const files = { ...FILES, 'env/terraform.tfvars.json': '{"x": 1}' }
    const list: [string, string] = [LIST, '../../terraform.tfvars.json']
    expect(await read(files, [list])).toBe(list[0])
  })

  it('stops the check where a file that is read is a link to the same', async () => {
    const files = { ...FILES, 'common/values.json': '{"x": 1}' }
    const state: [string, string] = [
      `${DATA}/terraform.tfstate`,
      '../../common/values.json',
    ]
    expect(
      await read(files, [
        ['env/terraform.tfvars.json', '../common/values.json'],
        state,
      ]),
    ).toBe(state[0])
  })

  // A remote module is put in there by its label.
  it('stops the check for a module with no files yet', async () => {
    const files = {
      'env/main.tf': call('a', 'x/a/aws', '  count = 0\n') + call('m', './n/a'),
      'env/n/a/README.md': '',
    }
    expect(await read(files, [[`${DATA}/modules`, '../n']])).toBe(
      `${DATA}/modules`,
    )
  })

  it.each(['  count = 0\n', ''])(
    'stops the check for a module below another one: %j',
    async (more) => {
      const files = {
        'env/main.tf': call('m', './m', more),
        'env/m/main.tf': call('n', '../n'),
        'env/n/main.tf': VPC,
      }
      expect(await read(files, [[`${DATA}/modules`, '../n']])).toBe(
        `${DATA}/modules`,
      )
    },
  )

  // A cache of the providers, or of all of it.
  it.each<[string, string, string]>([
    [`${DATA}/providers`, '../../cache', 'cache/x/y'],
    [DATA, '../cache', 'cache/modules/x/y.tf'],
    [DATA, 'cache', 'env/cache/modules/x/y.tf'],
    [`${DATA}/terraform.tfstate`, '../../cache/state', 'cache/state'],
    [LIST, '../../list.json', 'x'],
    // As `init` makes with `TF_PLUGIN_CACHE_DIR`.
    [`${DATA}/providers/x.io/a/b/1/y`, '../../../../../../../cache', 'cache/p'],
    // Not a name that the tools read.
    [`${DATA}/environment`, '../m/b.TF', 'x'],
  ])('to no file that is read changes nothing: %s', async (link, to, file) => {
    expect(await read({ ...FILES, [file]: '' }, [[link, to]])).toBe('1')
  })
})

describe('what is read in `.terraform`', () => {
  const REASON = 'source is in a .terraform folder, which init writes'

  // Some do this to use a part of a remote module. It is there after `init`.
  it('is no module of the project, before `init` and after it', async () => {
    const main = {
      'env/main.tf': call('m', './.terraform/modules/vpc/part'),
    }
    expect(await read(main)).toBe(`0 m: ${REASON}`)
    const after = { ...main, [`${DATA}/modules/vpc/part/main.tf`]: VPC }
    expect(await read(after)).toBe(`0 m: ${REASON}`)
  })

  it.each<[string, [string, string][]]>([
    ['./part', [['env/part', '.terraform/modules/a']]],
    // `init` puts the remote module in the place of the link.
    ['./.terraform/modules/a', [[`${DATA}/modules/a`, '../../m']]],
    [
      './part',
      [
        ['env/part', '.terraform/modules/b'],
        [`${DATA}/modules/b`, '../../m'],
      ],
    ],
    ['./.TERRAFORM/modules/a', []],
    ['../other/.terraform/modules/a', []],
  ])('is none by a link either: %s', async (source, links) => {
    const files = {
      ...FILES,
      'env/main.tf': call('p', source),
      ...(links.some(([link]) => link.startsWith(DATA))
        ? {}
        : { [`${DATA}/modules/a/main.tf`]: VPC }),
    }
    expect(await read(files, links)).toBe(`0 p: ${REASON}`)
  })

  it('gives no note for a module that is off', async () => {
    const source = './.terraform/modules/a'
    expect(
      await read({
        'env/main.tf': call('m', source, '  count = 0\n'),
        [`${DATA}/modules/a/main.tf`]: VPC,
      }),
    ).toBe('0')
  })

  it.each<[string, string]>([
    ['env/b.tf', '.terraform/modules/a/b.tf'],
    ['env/terraform.tfvars', '.terraform/modules/a/b.tf'],
    ['env/z.auto.tfvars', '.terraform/modules/a/b.tf'],
    ['env/m/b.tf', '../.terraform/modules/a/b.tf'],
  ])(
    'stops the check for a file that is a link to it: %s',
    async (link, to) => {
      const files = { ...FILES, [`${DATA}/modules/a/b.tf`]: '' }
      expect(await read(files, [[link, to]])).toBe(link)
    },
  )

  it('says to put the file in its place, and not to delete it first', async () => {
    const dir = project({ ...FILES, [`${DATA}/modules/a/b.tf`]: '' }, [
      ['env/b.tf', '.terraform/modules/a/b.tf'],
    ])
    const r = await parseTf(path.join(dir, 'env'), dir)
    const { detail } = (r.ok ? {} : r.error) as { detail?: string }
    expect(detail).toContain('Put the file itself')
    expect(detail).not.toContain('Delete')
  })

  it.each<[string, [string, string][]]>([
    ['', []],
    ['with a cache of the providers', [['providers', '../../../../../cache']]],
  ])('may be the root %s', async (_, inData) => {
    const root = `${DATA}/modules/a`
    const dir = project(
      { [`${root}/main.tf`]: VPC, 'cache/x': '' },
      inData.map(([name, to]) => [`${root}/.terraform/${name}`, to]),
    )
    const r = await parseTf(path.join(dir, root), dir)
    expect(r.ok && r.value.resources).toHaveLength(1)
  })

  // As where a module that `init` has loaded is checked by itself.
  it('may be the project itself', async () => {
    const dir = project({
      '.terraform/modules/a/env/main.tf': call('m', '../m'),
      '.terraform/modules/a/m/main.tf': VPC,
    })
    const root = path.join(dir, '.terraform/modules/a')
    const r = await parseTf(path.join(root, 'env'), root)
    expect(r.ok && r.value.resources).toHaveLength(1)
  })
})

// `/proc/self/cwd` is the folder that a program starts in. pluvian starts in
// that of `pluvian.json`, and the tools in the root.
describe('a link that leads to a place that is not known', () => {
  it('is no module to check', async () => {
    const files = {
      'env/main.tf': call('m', './m') + call('off', './m', '  count = 0\n'),
    }
    expect(await read(files, [['env/m', '/proc/self/cwd/m']])).toBe(
      '0 m: source leads by a path that is too long, or another one for each program',
    )
  })

  it('is no root to check', async () => {
    const dir = project({ 'real/main.tf': VPC }, [
      ['env', '/proc/self/cwd/real'],
    ])
    const root = path.join(dir, 'env')
    expect(await parseTf(root, dir)).toMatchObject({
      ok: false,
      error: {
        kind: 'ParseFailed',
        file: root,
        detail: expect.stringContaining('for each program'),
      },
    })
  })

  // The system follows a link by its own short text, and cannot read the next one
  // by its whole path.
  it('stops the check for a file by a path that is too long', async () => {
    const limit = process.platform === 'linux' ? 4096 : 1024
    const depth = Math.floor((limit - 10) / 201)
    const names = [
      ...Array<string>(depth).fill('x'.repeat(200)),
      'y'.repeat(Math.max(1, limit - 10 - depth * 201)),
    ]
    const short = names.map((_, n) => `d${n}`)
    const up = '../'.repeat(names.length)
    const dir = project(
      { ...FILES, 'env/.terraform/modules/m/t': 'c = 1\n', 'env/d0/x': '' },
      [
        [`env/${short.join('/')}/l`, `${up}.terraform/modules/m/t`],
        ['env/terraform.tfvars', `${names.join('/')}/l`],
      ],
    )
    const root = path.join(dir, 'env')
    // From the last folder to the first, and back: no path is too long for that.
    const rename = (n: number, from: string, to: string) => {
      const above = path.join(root, ...short.slice(0, n))
      fs.renameSync(path.join(above, from), path.join(above, to))
    }
    names.forEach((_, i) => {
      const n = names.length - 1 - i
      rename(n, short[n]!, names[n]!)
    })
    try {
      const file = path.join(root, 'terraform.tfvars')
      expect(fs.readFileSync(file, 'utf8')).toBe('c = 1\n')
      expect(await parseTf(root, dir)).toMatchObject({
        ok: false,
        error: {
          kind: 'ParseFailed',
          file,
          detail: expect.stringContaining('It is not known where'),
        },
      })
    } finally {
      names.forEach((name, n) => rename(n, name, short[n]!))
    }
  })

  // Node gives this sign for bytes that are no text, which a link can have in it.
  it('stops the check for a file by a link with no valid text', async () => {
    const dir = project({ ...FILES, 'env/x': '' }, [
      ['env/terraform.tfvars', 'a\ufffd/../x'],
    ])
    const file = path.join(dir, 'env/terraform.tfvars')
    expect(await parseTf(path.join(dir, 'env'), dir)).toMatchObject({
      ok: false,
      error: { kind: 'ParseFailed', file },
    })
  })

  it.each(['env/b.tf', 'env/terraform.tfvars', 'env/m/b.tf'])(
    'stops the check for a file: %s',
    async (link) => {
      const dir = project(FILES, [[link, '/proc/self/cwd/b.tf']])
      const r = await parseTf(path.join(dir, 'env'), dir)
      expect(r).toMatchObject({
        ok: false,
        error: {
          kind: 'ParseFailed',
          file: path.join(dir, link),
          detail: expect.stringContaining('for each program'),
        },
      })
    },
  )
})
