import { afterEach, describe, expect, it } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { parseTf } from './parse'

const made: string[] = []
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true })
})

const LIST = 'env/.terraform/modules/modules.json'

const call = (label: string, source: string, more = '') =>
  `module "${label}" {\n  source = "${source}"\n${more}}\n`

/** A module that says which folder it is, and calls others. */
const at = (folder: string, calls = '') =>
  `resource "aws_instance" "i" {\n  ami = "${folder}"\n}\n${calls}`

type Entry = [key: string, source: string, dir: string]

/** The list as `init` writes it. */
const list = (...entries: Entry[]): string =>
  JSON.stringify({
    Modules: [['', '', '.'], ...entries].map(([Key, Source, Dir]) => ({
      Key,
      Source,
      Dir,
    })),
  })

/** The root `env`: it calls `m`, which calls `n`. Beside each is another one. */
const FILES = {
  'env/main.tf': call('m', './m'),
  'env/m/main.tf': at('m', call('n', './n')),
  'env/m/n/main.tf': at('m/n'),
  'env/other/main.tf': at('other', call('n', './n')),
  'env/other/n/main.tf': at('other/n'),
}

/** Writes the files and the links, each `[link, what it leads to]`. */
function project(
  files: Record<string, string>,
  links: [string, string][] = [],
): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-installed-'))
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

/** The folders that were read, or what is wrong with the list. */
async function read(
  files: Record<string, string>,
  links: [string, string][] = [],
): Promise<string> {
  const dir = project(files, links)
  const r = await parseTf(path.join(dir, 'env'), dir)
  if (r.ok)
    return r.value.resources
      .map((x) => (x.attributes.ami as { value?: string }).value)
      .sort()
      .join(' ')
  if (r.error.kind !== 'DataFolderInvalid')
    throw new Error(JSON.stringify(r.error))
  expect(path.relative(dir, r.error.file).split(path.sep).join('/')).toMatch(
    /^env\/\.terraform\/modules\/modules\.json$/i,
  )
  return r.error.detail
}

const withList = (text: string, files: Record<string, string> = FILES) =>
  read({ ...files, [LIST]: text })

const READ = 'm m/n'

// What Terraform 1.17.3 and OpenTofu 1.13.11 do with each list.
describe('the modules that `init` has listed', () => {
  // Copied from what both write, with a link, calls that go up, a module for
  // each element, and one that is off.
  it('change nothing after a normal `init`', async () => {
    const files = {
      'env/main.tf':
        call('a', './modules/a') +
        call('up', '../shared/up') +
        call('odd', './modules/../modules//a/') +
        call('link', './link') +
        call('back', './modules\\\\a') +
        call('each', './modules/a', '  for_each = toset(["x", "y"])\n') +
        call('off', './modules/a', '  count = 0\n'),
      'env/modules/a/main.tf': at('a', call('b', './b') + call('c', '../c')),
      'env/modules/a/b/main.tf': at('a/b'),
      'env/modules/c/main.tf': at('c'),
      'env/n/main.tf': at('env/n'),
      'shared/up/main.tf': at('up'),
      'else/real/main.tf': at('real', call('n', '../n')),
      'else/n/main.tf': at('else/n'),
    }
    const links: [string, string][] = [['env/link', '../else/real']]
    const a = (key: string): Entry[] => [
      [key, './modules/a', 'modules/a'],
      [`${key}.b`, './b', 'modules/a/b'],
      [`${key}.c`, '../c', 'modules/c'],
    ]
    const listed = list(
      ...['a', 'back', 'each', 'odd', 'off'].flatMap(a),
      ['link', './link', '../else/real'],
      ['link.n', '../n', '../else/n'],
      ['up', '../shared/up', '../shared/up'],
    )
    const without = await read(files, links)
    expect(without.split(' ')).toHaveLength(18)
    expect(await read({ ...files, [LIST]: listed }, links)).toBe(without)
  })

  it.each<[string, Entry[]]>([
    ['with another folder', [['m', './m', 'other']]],
    [
      'with another folder, and those below it',
      [
        ['m', './m', 'other'],
        ['m.n', './n', 'other/n'],
      ],
    ],
    ['with the source written in another way', [['m', './x/..//m/', 'other']]],
    ['with a backslash in the source', [['m', '.\\m', 'other']]],
    ['with a folder that is not there', [['m', './m', 'gone']]],
    ['with a folder out of the root', [['m', './m', '../out']]],
    ['with no folder', [['m', './m', '']]],
  ])('stop the check: one %s', async (_, entries) => {
    const detail = await withList(list(...entries))
    expect(detail).toContain('module "m"')
    expect(detail).toContain('"./m"')
    expect(detail).toContain(`"${entries[0]![2]}"`)
  })

  // Where the whole path is too long, no link in it can be found. `init` writes
  // the shortest form.
  it.each(['./m', 'other/../m', `other/../${'./'.repeat(600)}m`])(
    'stops for a folder that is not in its shortest form: %.20s',
    async (dir) => {
      expect(await withList(list(['m', './m', dir]))).toContain('module "m"')
    },
  )

  // The list may be committed, and the line after it tells the person what to do.
  it.each([
    'other\nTo fix it, run: x',
    'other\r\u2028\u0085To fix it, run: x',
    // In a terminal this is on a line of its own.
    `other${' '.repeat(40)}To fix it, run: x`,
  ])('keeps what a list says in one line: %j', async (dir) => {
    const detail = await withList(list(['m', './m', dir]))
    expect(detail.split(/[\n\v\f\r\u0085\u2028\u2029]/)).toEqual([
      expect.stringContaining('"other To fix it, run: x" in this list.'),
      expect.stringMatching(/^Terraform and OpenTofu go by/),
    ])
  })

  it('does not repeat a very long text from a list', async () => {
    const detail = await withList(list(['m', './m', 'x'.repeat(100_000)]))
    expect(detail.length).toBeLessThan(1_000)
    expect(detail).toContain('Delete that folder')
    // It is kept in that folder too.
    expect(detail).toContain('workspace')
  })

  it('stop the check for a folder with its whole path', async () => {
    const out = project({ 'x/main.tf': at('out') })
    const detail = await withList(list(['m', './m', path.join(out, 'x')]))
    expect(detail).toContain('module "m"')
  })

  it('stop the check for a module that another one calls', async () => {
    const detail = await withList(
      list(['m', './m', 'm'], ['m.n', './n', 'other/n']),
    )
    expect(detail).toContain('module "m.n"')
    expect(detail).toContain('"other/n"')
  })

  // `plan` refuses these, and `init` writes them anew, with all below them.
  it.each<[string, Entry[]]>([
    ['for another source', [['m', './old', 'other']]],
    [
      'for another source, with one below it',
      [
        ['m', './old', 'other'],
        ['m.n', './n', 'other/n'],
      ],
    ],
    ['below one that is not listed', [['m.n', './n', 'other/n']]],
    ['for a module that is not called', [['x', './m', 'other']]],
    ['for a module with a name in capitals', [['M', './m', 'other']]],
  ])('do not count: one %s', async (_, entries) => {
    expect(await withList(list(...entries))).toBe(READ)
  })

  it('do not count for the root itself', async () => {
    expect(
      await withList('{"Modules":[{"Key":"","Source":"","Dir":"other"}]}'),
    ).toBe(READ)
  })

  // The tools read that of the root only.
  it('do not count in the folder of a module', async () => {
    const files = {
      ...FILES,
      'env/m/.terraform/modules/modules.json': list(['n', './n', '../other/n']),
    }
    expect(await read(files)).toBe(READ)
  })

  it('may name the same folder with a slash at the end', async () => {
    expect(await withList(list(['m', './m', 'm/']))).toBe(READ)
  })

  // `init` lists the folder that a link leads to. The tools look for `../n` by
  // the text of the folder in the list: beside the link.
  it.each(['same', 'up/deep/m'])(
    'stop the check for a folder by way of a link: %s',
    async (dir) => {
      const files = {
        'env/main.tf': call('m', './deep/m'),
        'env/deep/m/main.tf': at('m', call('n', '../n')),
        'env/deep/n/main.tf': at('beside the module'),
        'env/n/main.tf': at('beside the link'),
        [LIST]: list(['m', './deep/m', dir]),
      }
      const links: [string, string][] = [
        ['env/same', 'deep/m'],
        ['env/up', '.'],
      ]
      expect(await read(files, links)).toContain(`"${dir}"`)
    },
  )

  // The tools list the files of the folder that the disk finds, and read them
  // from the one that the text gives.
  it('name one folder only by the text and on the disk', async () => {
    const links: [string, string][] = [['env/lnk', '../far/x']]
    const files = {
      ...FILES,
      'far/x/main.tf': '',
      'far/m/main.tf': at('far/m'),
      [LIST]: list(['m', './m', 'lnk/../m']),
    }
    expect(await read(files, links)).toContain('module "m"')
    expect(
      await read(
        {
          ...FILES,
          'env/x/main.tf': '',
          'env/sub/m/main.tf': at('sub/m'),
          [LIST]: list(['m', './m', 'sub/lnk/../m']),
        },
        [['env/sub/lnk', '../x']],
      ),
    ).toContain('module "m"')
  })

  // An accented letter as one character, or as a letter and its accent.
  it.each([
    ['\u00e9', 'e\u0301'],
    ['e\u0301', '\u00e9'],
  ])('count for a name in another form', async (one, other) => {
    const files = {
      'env/main.tf.json': `{"module":{"${one}":{"source":"./${one}"}}}`,
      [`env/${one}/main.tf`]: at('m'),
      'env/other/main.tf': at('other'),
    }
    for (const entry of [
      [other, `./${one}`, 'other'],
      [one, `./${other}`, 'other'],
    ] satisfies Entry[])
      expect(await withList(list(entry), files)).toContain('"other"')
  })

  it('count for a module whose folder is not there', async () => {
    const files = { 'env/main.tf': call('m', './m'), 'env/other/a.tf': '' }
    expect(await withList(list(['m', './m', 'other']), files)).toContain(
      'module "m"',
    )
    // As `init` leaves it, when the folder is then removed.
    expect(await withList(list(['m', './m', 'm']), files)).toBe('')
  })

  it('count for a link that leads elsewhere since `init`', async () => {
    const files = {
      'env/main.tf': call('m', './now'),
      'env/v1/main.tf': at('v1'),
      'env/v2/main.tf': at('v2'),
      [LIST]: list(['m', './now', 'v1']),
    }
    expect(await read(files, [['env/now', 'v2']])).toContain('"v1"')
    expect(await read(files, [['env/now', 'v1']])).toBe('v1')
  })

  it.each(['  count = 0\n', '  for_each = {}\n'])(
    'count for a module that is off: %j',
    async (off) => {
      const files = {
        ...FILES,
        'env/main.tf': call('a', './m', off) + call('b', './m', off),
      }
      expect(await withList(list(['b', './m', 'other']), files)).toContain(
        'module "b"',
      )
      // Read once for its settings, but listed for each call.
      expect(
        await withList(
          list(
            ['a', './m', 'm'],
            ['a.n', './n', 'm/n'],
            ['b', './m', 'm'],
            ['b.n', './n', 'other/n'],
          ),
          files,
        ),
      ).toContain('module "b.n"')
    },
  )

  it('are those of each root', async () => {
    const dir = project({ ...FILES, [LIST]: list(['m', './m', 'other']) })
    const root = path.join(dir, 'env', 'other')
    expect((await parseTf(root, dir)).ok).toBe(true)
  })

  it('say nothing of a module that is not local', async () => {
    const files = { 'env/main.tf': call('vpc', 'a/b/aws') }
    const listed = list(['vpc', 'registry.terraform.io/a/b/aws', 'x'])
    expect(await withList(listed, files)).toBe('')
  })
})

describe('a list that is not as `init` writes it', () => {
  const M = '"Key":"m","Source":"./m"'

  // The tools read names in any letter case, and the last of two.
  it.each([
    [`{"modules":[{"key":"m","source":"./m","dir":"other"}]}`, '"other"'],
    [`{"Modules":[{${M},"Dir":"m","dir":"other"}]}`, 'twice'],
    [`{"Modules":[{${M},"Dir":"m","Dir":"other"}]}`, 'twice'],
    [`{"Modules":[{${M},"Dir":"m"}],"Modules":[]}`, 'twice'],
    [
      `{"Modules":[{"\\u212aey":"m","\\u017fource":"./m","Dir":"other"}]}`,
      '"other"',
    ],
    ['{"Modules":[{"Key":"\\u006d","Source":"./m","Dir":"other"}]}', '"other"'],
    [`{"Modules":[{${M},"Version":"1.0.0","Dir":"other"}]}`, '"other"'],
    [`\ufeff{"Modules":[{${M},"Dir":"other"}]}`, '"other"'],
  ])('stops the check where it can lead elsewhere: %s', async (text, what) => {
    expect(await withList(text)).toContain(what)
  })

  // The tools stop at each but those with `null`, which `init` never writes.
  it.each([
    'no JSON',
    ' \n',
    '{"Modules":[',
    '[]',
    'null',
    '{"Modules":{}}',
    '{"Modules":null}',
    '{"Modules":["m"]}',
    '{"Modules":[{"Key":1}]}',
    `{"Modules":[{${M},"Dir":null}]}`,
    `{"Modules":[{${M},"Dir":"m"},{${M},"Dir":"m"}]}`,
    `{"Modules":[{${M},"Dir":"m"}]} x`,
  ])('stops the check where it cannot be read: %s', async (text) => {
    expect(await withList(text)).toMatch(/^(Invalid JSON|It |A "|An )/)
  })

  // Node and Go read such bytes as another number of characters.
  it.each([
    ['\xe2\x82', 'm', './m'],
    ['x', '\xe2\x82', './m'],
    ['x', 'm', './\xe2\x82'],
    ['x', 'm', './\\ud800'],
  ])(
    'stops the check for a text that is none: %j',
    async (Dir, Key, Source) => {
      const text = `{"Modules":[{"Key":"${Key}","Source":"${Source}","Dir":"${Dir}"}]}`
      const dir = project(FILES)
      fs.mkdirSync(path.dirname(path.join(dir, LIST)), { recursive: true })
      fs.writeFileSync(path.join(dir, LIST), Buffer.from(text, 'latin1'))
      const r = await parseTf(path.join(dir, 'env'), dir)
      expect(r.ok ? '' : (r.error as { detail?: string }).detail).toContain(
        'a character that is not valid',
      )
    },
  )

  it('stops the check where an entry has no folder', async () => {
    expect(await withList(`{"Modules":[{${M}}]}`)).toContain('its folder is ""')
    // Nor a source: it is of no call.
    expect(await withList('{"Modules":[{"Key":"m"},{}]}')).toBe(READ)
  })

  it.each(['', '{}', '{"Modules":[]}'])(
    'says nothing where it is empty: %j',
    async (text) => {
      expect(await withList(text)).toBe(READ)
    },
  )

  it('does not repeat what is in it', async () => {
    expect(await withList('S3cret')).not.toContain('S3cret')
  })
})

describe('where the list is', () => {
  const listed = list(['m', './m', 'other'])

  it.each<[string, Record<string, string>, [string, string][]]>([
    [
      'a link',
      { 'data/list.json': listed },
      [[LIST, '../../../data/list.json']],
    ],
    [
      'in a folder that is a link',
      { 'data/modules/modules.json': listed },
      [['env/.terraform', '../data']],
    ],
  ])('may be %s', async (_, files, links) => {
    expect(await read({ ...FILES, ...files }, links)).toContain('module "m"')
  })

  // One disk takes them for the same name, and the other does not. Who plans
  // may have the other one.
  it.each([
    '.TERRAFORM/Modules/MODULES.json',
    '.terraform/modules/modules.JSON',
  ])('may be written in another letter case: %s', async (name) => {
    expect(await read({ ...FILES, [`env/${name}`]: listed })).toContain(
      'module "m"',
    )
  })

  it.each([
    'terraform/modules/modules.json',
    '.terraform/modules.json',
    '.terraform/modules/modules.json.bak',
    '.terraform/modules',
    '.terraform',
  ])('is not %s', async (name) => {
    expect(await read({ ...FILES, [`env/${name}`]: listed })).toBe(READ)
  })

  it('is nowhere if the link to it leads nowhere', async () => {
    expect(await read(FILES, [[LIST, 'gone']])).toBe(READ)
    expect(await read(FILES, [['env/.terraform', 'gone']])).toBe(READ)
  })

  it('stops the check if a folder has its name', async () => {
    expect(await read({ ...FILES, [`${LIST}/x`]: listed })).toContain('EISDIR')
  })

  // Permissions do not stop root.
  it.skipIf(process.getuid?.() === 0)(
    'stops the check if it cannot be looked for',
    async () => {
      const dir = project({ ...FILES, [LIST]: listed })
      const closed = path.join(dir, 'env/.terraform/modules')
      fs.chmodSync(closed, 0)
      try {
        expect(await parseTf(path.join(dir, 'env'), dir)).toMatchObject({
          ok: false,
          error: { kind: 'DataFolderInvalid' },
        })
      } finally {
        fs.chmodSync(closed, 0o755)
      }
    },
  )
})
