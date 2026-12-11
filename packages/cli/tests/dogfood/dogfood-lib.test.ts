import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  copyTerraform,
  expandRoots,
  labelRules,
  readRepoList,
  secretAttributes,
  summarize,
  compareRuns,
  specFor,
  gitEnv,
  parseRepoList,
  parseMode,
  exitCode,
} from '../../scripts/dogfood-lib'
import { loadSpec } from '../../src/spec/load'
import { rule, AwsResource, AwsAttribute } from '../../src/index'

let dir: string
const write = (rel: string, body = '') => {
  const file = path.join(dir, 'src', rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, body)
}

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-dogfood-test-'))
  write('main.tf')
  write('modules/a/main.tf')
  write('modules/json/main.tf.json')
  write('examples/one/main.tf')
  write('examples/two/main.tf')
  write('examples/docs-only/README.md', 'x')
  write('3-net-prod/envs/dev/main.tf')
  write('.pluvian/spec.ts', 'throw new Error("never run")')
  write('pluvian.json', '{}')
  write('.terraform/modules/m/main.tf')
  write('.git/config.tf')
  fs.symlinkSync('/etc/hosts', path.join(dir, 'src', 'link.tf'))
  fs.symlinkSync('/etc', path.join(dir, 'src', 'linkdir'))
})
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }))

describe('copyTerraform', () => {
  it('copies only Terraform files: no repo config, no links, no tool folders', () => {
    const out = path.join(dir, 'copy')
    const n = copyTerraform(path.join(dir, 'src'), out)
    const files = fs
      .readdirSync(out, { recursive: true, encoding: 'utf8' })
      .filter((f) => fs.statSync(path.join(out, f)).isFile())
      .sort()
    expect(files).toEqual(
      [
        '3-net-prod/envs/dev/main.tf',
        'examples/one/main.tf',
        'examples/two/main.tf',
        'main.tf',
        'modules/a/main.tf',
        'modules/json/main.tf.json',
      ].map((f) => path.normalize(f)),
    )
    expect(n).toBe(6)
  })
})

describe('expandRoots', () => {
  const roots = (patterns: string[]) =>
    expandRoots(path.join(dir, 'src'), patterns)

  it('counts a folder that only has .tf.json files', () => {
    expect(roots(['modules/*'])).toEqual(['modules/a', 'modules/json'])
  })

  it('keeps only folders that hold Terraform, once, sorted', () => {
    expect(roots(['.', 'examples/*', '.'])).toEqual([
      '.',
      'examples/one',
      'examples/two',
    ])
  })

  it('matches a wildcard inside a folder name', () => {
    expect(roots(['3-net-*/envs/*'])).toEqual(['3-net-prod/envs/dev'])
  })

  it('refuses a pattern that leaves the repository', () => {
    expect(() => roots(['../x'])).toThrow(/outside/)
  })

  it('fails on a pattern that matches nothing — a stale list is not silent', () => {
    expect(() => roots(['nothing/*'])).toThrow(/matches no Terraform/)
  })
})

describe('labelRules', () => {
  it('names a rule by its message, which survives reordering; duplicates are numbered', () => {
    const rules = loadSpec([
      rule()
        .resource(AwsResource.DbInstance)
        .denyLiteral(AwsAttribute.Password)
        .message('no password'),
      rule()
        .resource(AwsResource.RdsCluster)
        .denyLiteral(AwsAttribute.MasterPassword)
        .message('no password'),
    ])
    if (!rules.ok) throw new Error('spec')
    expect([...labelRules(rules.value).values()]).toEqual([
      'no password',
      'no password #2',
    ])
  })
})

describe('secretAttributes', () => {
  it('counts the resources that set an attribute a denyLiteral rule checks', () => {
    const rules = loadSpec([
      rule()
        .resource(AwsResource.DbInstance)
        .denyLiteral(AwsAttribute.Password)
        .message('x'),
    ])
    if (!rules.ok) throw new Error('spec')
    const resource = (type: string, attributes: Record<string, unknown>) =>
      ({ type, attributes, lists: {} }) as never
    expect(
      secretAttributes(rules.value, [
        resource(AwsResource.DbInstance, { password: { kind: 'literal' } }),
        resource(AwsResource.DbInstance, { password: { kind: 'unresolved' } }),
        resource(AwsResource.DbInstance, {}),
        resource(AwsResource.RdsCluster, { password: { kind: 'literal' } }),
      ]),
    ).toBe(2)
  })
})

describe('the pinned repository list', () => {
  const repos = readRepoList()

  it('pins every repository to a full commit SHA, once', () => {
    expect(repos.length).toBeGreaterThanOrEqual(20)
    for (const r of repos) {
      expect(r.sha).toMatch(/^[0-9a-f]{40}$/)
      expect(r.repo).toMatch(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)
      expect(r.roots.length).toBeGreaterThan(0)
    }
    expect(new Set(repos.map((r) => r.repo)).size).toBe(repos.length)
  })

  it('covers all three clouds', () => {
    const clouds = new Set(repos.map((r) => r.cloud))
    expect(clouds).toEqual(new Set(['aws', 'azure', 'gcp']))
  })
})

describe('summarize', () => {
  it('totals violations and could-not-evaluate per rule', () => {
    expect(
      summarize({
        passed: 5,
        findings: {
          'no password|a.x|repo/main.tf': { v: 1 },
          'no password|a.y|repo/main.tf': { c: 2 },
          'encrypt it|a.x|repo/main.tf': { v: 1, a: 1, w: 1, c: 1 },
        },
      }),
    ).toEqual({
      violations: 4,
      couldNotEvaluate: 3,
      byRule: {
        'encrypt it': { v: 1, a: 1, w: 1, c: 1 },
        'no password': { v: 1, c: 2 },
      },
    })
  })
})

describe('compareRuns', () => {
  const k = 'r|a.x|repo/main.tf'
  type C = { v?: number; w?: number; c?: number }
  const run = (repo: string, f: C, sha = 'a'.repeat(40), roots = ['.']) => ({
    [repo]: { sha, roots, passed: 0, findings: { [k]: f } },
  })

  it('lists each changed finding with its repo, flagging moves toward unsafe', () => {
    expect(compareRuns(run('a/b', { v: 1 }), run('a/b', { c: 1 }))).toEqual([
      {
        repo: 'a/b',
        key: k,
        before: '1 violation',
        after: '1 could-not-evaluate',
        unsafe: true,
      },
    ])
  })

  it('refuses to compare runs of different repository lists', () => {
    expect(() => compareRuns(run('a/b', {}), run('c/d', {}))).toThrow(
      /different repositories/,
    )
  })

  it.each([
    ['commit', run('a/b', {}, 'b'.repeat(40))],
    ['roots', run('a/b', {}, 'a'.repeat(40), ['.', 'examples/x'])],
  ])('refuses to compare runs of different %s', (_what, after) => {
    expect(() => compareRuns(run('a/b', {}), after)).toThrow(/different inputs/)
  })
})

describe('parseMode', () => {
  it('reads one mode, or none', () => {
    expect(parseMode([])).toBe('print')
    expect(parseMode(['--record'])).toBe('record')
    expect(parseMode(['--compare'])).toBe('compare')
  })

  // Recording first would overwrite the baseline the comparison reads.
  it('refuses --record with --compare, and anything it does not know', () => {
    expect(() => parseMode(['--record', '--compare'])).toThrow(/one of/)
    expect(() => parseMode(['--compar'])).toThrow(/one of/)
  })
})

describe('exitCode', () => {
  const move = (unsafe: boolean) => ({
    repo: 'a/b',
    key: 'k',
    before: '',
    after: '',
    unsafe,
  })
  it('fails on a move toward unsafe or a repository that did not run', () => {
    expect(exitCode([move(false)], [])).toBe(0)
    expect(exitCode([move(true)], [])).toBe(1)
    expect(exitCode([], ['a/b'])).toBe(1)
  })
})

describe('parseRepoList', () => {
  const ok = {
    repo: 'a/b',
    cloud: 'aws',
    tag: 'v1',
    sha: 'a'.repeat(40),
    roots: ['.'],
  }
  it('accepts a well-formed list', () => {
    expect(parseRepoList(JSON.stringify([ok]))).toEqual([ok])
  })

  // These values reach `git` and a recursive delete of a cache folder.
  it.each([
    ['sha', '--upload-pack=x'],
    ['sha', 'main'],
    ['repo', '../..'],
    ['repo', 'a/b/c'],
    ['repo', '-x/y'],
    ['cloud', 'oci'],
    ['roots', []],
  ])('refuses a bad %s', (field, value) => {
    expect(() =>
      parseRepoList(JSON.stringify([{ ...ok, [field]: value }])),
    ).toThrow(/repos\.json/)
  })
})

describe('gitEnv', () => {
  // The fetch must not follow the caller's git setup: an inherited GIT_DIR
  // redirects it into another repository, a url rewrite sends it over SSH.
  it('drops inherited git settings and credential helpers', () => {
    const env = gitEnv(
      {
        PATH: '/bin',
        GIT_DIR: '/somewhere/.git',
        GIT_ASKPASS: '/askpass',
        GIT_SSH_COMMAND: 'ssh',
        SSH_ASKPASS: '/askpass',
        HOME: '/home/me',
        HTTPS_PROXY: 'http://proxy',
      },
      '/empty',
    )
    expect(env).toEqual({
      PATH: '/bin',
      HTTPS_PROXY: 'http://proxy',
      HOME: '/empty',
      XDG_CONFIG_HOME: '/empty',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_ASKPASS: '',
      GIT_TERMINAL_PROMPT: '0',
      GIT_ALLOW_PROTOCOL: 'https',
      GIT_LFS_SKIP_SMUDGE: '1',
    })
  })
})

describe('specFor', () => {
  // One cloud's CIS pack only: its "must be declared" rules would fire on every
  // repository of the other clouds, which no real user would configure.
  it('is the core rules plus the CIS pack of the repository’s cloud', () => {
    expect(specFor('gcp')).toBe(
      "import { coreSecurity, cisGcp } from '@erkos/pluvian'\nexport const spec = [...coreSecurity, ...cisGcp]\n",
    )
    expect(specFor('aws')).toContain('cisAws')
    expect(specFor('azure')).toContain('cisAzure')
  })
})
