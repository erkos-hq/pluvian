import { describe, it, expect, afterAll } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { isInRepository, writeApprovalFile } from './approval'

const LINE = 'PLUVIAN_REQUIRES_APPROVAL=true\n'
const made: string[] = []
afterAll(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true })
})

/** A folder with a repository in it, and room beside it. If the temp folder is
 *  itself in a repository, the tests that follow a link fail: all is in one. */
const place = (): { repo: string; beside: (name: string) => string } => {
  const top = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-approval-')),
  )
  made.push(top)
  const repo = path.join(top, 'repo')
  fs.mkdirSync(path.join(repo, 'infra'), { recursive: true })
  fs.mkdirSync(path.join(repo, '.git'))
  return { repo, beside: (name) => path.join(top, name) }
}
const read = (file: string): string => fs.readFileSync(file, 'utf8')
const isLink = (file: string): boolean => fs.lstatSync(file).isSymbolicLink()
const write = (file: string, cwd: string, project = '.') =>
  writeApprovalFile(file, LINE, cwd, project)

describe('writeApprovalFile', () => {
  it('makes the file, and writes over one that is there', () => {
    const { repo } = place()
    const file = path.join(repo, 'pluvian.env')
    expect(write('pluvian.env', repo)).toEqual({
      ok: true,
      value: 'written',
    })
    expect(read(file)).toBe(LINE)
    fs.writeFileSync(file, 'PLUVIAN_REQUIRES_APPROVAL=false\nOTHER=1\n')
    write('pluvian.env', repo)
    expect(read(file)).toBe(LINE)
  })

  describe.skipIf(process.platform === 'win32')('with links', () => {
    it('puts a file in the place of a link, and leaves what it leads to', () => {
      const { repo, beside } = place()
      const file = path.join(repo, 'pluvian.env')
      fs.writeFileSync(beside('kept'), 'keep me')
      fs.symlinkSync(beside('kept'), file)
      expect(write('pluvian.env', repo)).toEqual({
        ok: true,
        value: 'link replaced',
      })
      expect(isLink(file)).toBe(false)
      expect(read(file)).toBe(LINE)
      expect(read(beside('kept'))).toBe('keep me')
    })

    it('makes nothing where a link leads to nothing', () => {
      const { repo, beside } = place()
      fs.symlinkSync(beside('not-there'), path.join(repo, 'pluvian.env'))
      write('pluvian.env', repo)
      expect(fs.existsSync(beside('not-there'))).toBe(false)
      expect(read(path.join(repo, 'pluvian.env'))).toBe(LINE)
    })

    it('does so for a link to a folder', () => {
      const { repo } = place()
      fs.symlinkSync('infra', path.join(repo, 'pluvian.env'))
      write('pluvian.env', repo)
      expect(read(path.join(repo, 'pluvian.env'))).toBe(LINE)
      expect(fs.readdirSync(path.join(repo, 'infra'))).toEqual([])
    })

    // `cd infra`, and PLUVIAN_ENV_FILE: $CI_PROJECT_DIR/pluvian.env
    it.each(['absolute', 'relative'])(
      'does so in the whole repository, from a folder in it (%s path)',
      (kind) => {
        const { repo, beside } = place()
        const file = path.join(repo, 'pluvian.env')
        fs.writeFileSync(beside('kept'), 'keep me')
        fs.symlinkSync(beside('kept'), file)
        write(
          kind === 'absolute' ? file : '../pluvian.env',
          path.join(repo, 'infra'),
        )
        expect(read(beside('kept'))).toBe('keep me')
        expect(read(file)).toBe(LINE)
      },
    )

    it('does so in the repository around a submodule', () => {
      const { repo, beside } = place()
      fs.writeFileSync(path.join(repo, 'infra', '.git'), 'gitdir: ../.git')
      fs.writeFileSync(beside('kept'), 'keep me')
      fs.symlinkSync(beside('kept'), path.join(repo, 'pluvian.env'))
      write('../pluvian.env', path.join(repo, 'infra'))
      expect(read(beside('kept'))).toBe('keep me')
    })

    it('does so if the path to the repository has a link in it', () => {
      const { repo, beside } = place()
      fs.writeFileSync(beside('kept'), 'keep me')
      fs.symlinkSync(beside('kept'), path.join(repo, 'pluvian.env'))
      fs.symlinkSync(repo, beside('builds'))
      write(path.join(beside('builds'), 'pluvian.env'), repo)
      expect(read(beside('kept'))).toBe('keep me')
    })

    // `cd policy`, and check ../repo with PLUVIAN_ENV_FILE: ../repo/pluvian.env
    it('does so in a repository that the job does not run in', () => {
      const { repo, beside } = place()
      fs.mkdirSync(beside('policy'))
      fs.writeFileSync(beside('kept'), 'keep me')
      fs.symlinkSync(beside('kept'), path.join(repo, 'pluvian.env'))
      write('../repo/pluvian.env', beside('policy'))
      expect(read(beside('kept'))).toBe('keep me')
    })

    it('does so if the path leads into the repository through a link', () => {
      const { repo, beside } = place()
      fs.writeFileSync(beside('kept'), 'keep me')
      fs.symlinkSync(beside('kept'), path.join(repo, 'infra', 'pluvian.env'))
      fs.symlinkSync(path.join(repo, 'infra'), beside('builds'))
      fs.mkdirSync(beside('policy'))
      write('../builds/pluvian.env', beside('policy'))
      expect(read(beside('kept'))).toBe('keep me')
    })

    it('does so in a worktree, where .git is a file', () => {
      const { repo, beside } = place()
      fs.rmdirSync(path.join(repo, '.git'))
      fs.writeFileSync(path.join(repo, '.git'), 'gitdir: ../main/.git')
      fs.writeFileSync(beside('kept'), 'keep me')
      fs.symlinkSync(beside('kept'), path.join(repo, 'pluvian.env'))
      write('../pluvian.env', path.join(repo, 'infra'))
      expect(read(beside('kept'))).toBe('keep me')
    })

    // An unpacked archive, or a checkout whose .git was removed.
    it.each([
      ['the working directory', 'repo', 'infra'],
      ['the project that is checked', 'policy', '../repo'],
      ['a working directory named through a link', 'builds', 'infra'],
      ['a project named through a link', 'policy', '../builds'],
    ])('does so below %s if there is no .git', (_, cwd, project) => {
      const { repo, beside } = place()
      fs.rmdirSync(path.join(repo, '.git'))
      fs.mkdirSync(beside('policy'))
      fs.symlinkSync(repo, beside('builds'))
      fs.writeFileSync(beside('kept'), 'keep me')
      fs.mkdirSync(path.join(repo, 'out'))
      const file = path.join(repo, 'out', 'pluvian.env')
      fs.symlinkSync(beside('kept'), file)
      write(file, beside(cwd), project)
      expect(read(beside('kept'))).toBe('keep me')
      expect(read(file)).toBe(LINE)
    })

    // Such as /dev/stdout: whoever set up the pipeline named it.
    it.each(['stdout', 'dev/stdout'])(
      'follows a link outside of the repository: %s',
      (name) => {
        const { repo, beside } = place()
        fs.mkdirSync(beside('dev'))
        fs.writeFileSync(beside('log'), '')
        fs.symlinkSync(beside('log'), beside(name))
        expect(write(beside(name), repo)).toEqual({
          ok: true,
          value: 'written',
        })
        expect(isLink(beside(name))).toBe(true)
        expect(read(beside('log'))).toBe(LINE)
      },
    )

    // A container without WORKDIR starts in `/`, and all is below that.
    it('follows one if the job runs in the root of the file system', () => {
      const { repo, beside } = place()
      fs.writeFileSync(beside('log'), '')
      fs.symlinkSync(beside('log'), beside('stdout'))
      expect(write(beside('stdout'), path.parse(repo).root, repo)).toEqual({
        ok: true,
        value: 'written',
      })
      expect(isLink(beside('stdout'))).toBe(true)
      expect(read(beside('log'))).toBe(LINE)
    })

    // As the system reads the path, which the later job does too.
    it('goes by the place of a linked folder in a path with ..', () => {
      const { repo, beside } = place()
      fs.mkdirSync(beside('build/out'), { recursive: true })
      fs.symlinkSync(beside('build/out'), path.join(repo, 'out'))
      write('out/../x.env', repo)
      expect(read(beside('build/x.env'))).toBe(LINE)
      expect(fs.existsSync(path.join(repo, 'x.env'))).toBe(false)
    })

    // Whoever set up the pipeline named the folder.
    it('follows a link to a folder on the way', () => {
      const { repo, beside } = place()
      fs.mkdirSync(beside('build'))
      fs.symlinkSync(beside('build'), path.join(repo, 'out'))
      write('out/pluvian.env', repo)
      expect(read(beside('build/pluvian.env'))).toBe(LINE)
    })
  })

  // No test can put a link in `/`, so this asks the function that decides.
  it('counts the root of the file system only for a file in it', () => {
    const { repo, beside } = place()
    const { root } = path.parse(repo)
    expect(isInRepository(root, [root])).toBe(true)
    expect(isInRepository(root, [repo])).toBe(false)
    expect(isInRepository(beside('.'), [root])).toBe(false)
  })

  it('says why if the path is a folder, or is in one that is not there', () => {
    const { repo } = place()
    expect(write('infra', repo)).toEqual({
      ok: false,
      error: 'it is a folder',
    })
    expect(write('none/pluvian.env', repo)).toEqual({
      ok: false,
      error: 'a folder on the way to it is not there',
    })
  })

  it('makes no file for a path that ends as one of a folder', () => {
    const { repo } = place()
    for (const file of ['x.env/', '']) expect(write(file, repo).ok).toBe(false)
    expect(fs.existsSync(path.join(repo, 'x.env'))).toBe(false)
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'gives the message of the system for any other reason',
    () => {
      const { repo } = place()
      fs.chmodSync(path.join(repo, 'infra'), 0)
      const r = write('infra/pluvian.env', repo)
      fs.chmodSync(path.join(repo, 'infra'), 0o755)
      expect(!r.ok && r.error).toContain('EACCES')
    },
  )
})
