import { describe, it, expect } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'

// Guards for repository configuration that fails SILENTLY when it is wrong: a
// secret scanner that loads no rules reports "no leaks found" exactly like one
// that works, and an unpinned tool in the release pipeline changes under you
// without a diff. Neither shows up in any other test.
const REPO_ROOT = path.join(__dirname, '..', '..', '..', '..')
const WORKFLOWS = path.join(REPO_ROOT, '.github', 'workflows')

describe('.gitleaks.toml', () => {
  const toml = fs.readFileSync(path.join(REPO_ROOT, '.gitleaks.toml'), 'utf8')
  const active = toml
    .split(/\r?\n/)
    .filter((l) => !l.trim().startsWith('#'))
    .join('\n')

  it('loads gitleaks’ default rules — a --config file without [extend] replaces them, leaving the scanner with NO rules', () => {
    // Reproduced with gitleaks 8.30.1: a planted `ghp_` token reported "no leaks
    // found" under an allowlist-only config, and was caught once the defaults were on.
    expect(active).toMatch(/^\[extend\]\s*\nuseDefault\s*=\s*true\s*$/m)
  })

  it('still allowlists the fixtures that carry intentional fake secrets', () => {
    expect(active).toMatch(/^\[allowlist\]/m)
    expect(active).toContain('packages/cli/tests/integration/fixtures/')
  })

  describe('the allowlist hides exactly the files it means to hide', () => {
    // The `paths` are regexes matched against the file path, unanchored unless
    // they say so. Without a closing `$`, `…\.test\.ts` also hides `x.test.ts.sh`
    // and `…\.tf` also hides `prod.tfvars` and `terraform.tfstate` — the files
    // where real secrets usually land. (Go RE2 syntax; these are plain enough to
    // evaluate with JavaScript's.) Not anchored at the start on purpose: with
    // `--no-git --source <dir>` gitleaks prefixes the path with the directory.
    const patterns = [...active.matchAll(/'''(.+?)'''/g)].map(
      (m) => new RegExp(m[1] ?? ''),
    )
    const hidden = (file: string) => patterns.some((re) => re.test(file))

    it('has the two path patterns', () => {
      expect(patterns).toHaveLength(2)
    })

    it.each([
      'packages/cli/src/engine/evaluate.connection.test.ts',
      'packages/cli/src/cli/reexec.test.ts',
      'packages/cli/tests/integration/fixtures/insensitive-outputs/terraform/main.tf',
    ])('hides %s (intentional fake secrets)', (file) => {
      expect(hidden(file)).toBe(true)
    })

    it.each([
      'packages/cli/src/evil.test.ts.ts',
      'packages/cli/src/evil.test.tsx',
      'packages/cli/src/x.test.ts.sh',
      'packages/cli/src/.env',
      'packages/cli/src/engine/evaluate.ts',
      'packages/cli/tests/integration/fixtures/p/prod.tfvars',
      'packages/cli/tests/integration/fixtures/p/terraform.tfstate',
      'packages/cli/tests/integration/fixtures/p/main.tf.bak',
      'packages/cli/tests/integration/fixtures/p/.env',
      'packages/cli/tests/integration/fixtures/p/key.pem',
      'packages/vscode/src/leak.test.ts',
      'docs/leak.md',
    ])('does NOT hide %s', (file) => {
      expect(hidden(file)).toBe(false)
    })
  })
})

describe('GitHub workflows', () => {
  const files = fs.readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f))

  it('has workflows to check', () => {
    expect(files.length).toBeGreaterThan(0)
  })

  it.each(files)(
    '%s runs no tool at @latest (an unpinned tool changes under a pipeline that holds publish tokens)',
    (file) => {
      const lines = fs
        .readFileSync(path.join(WORKFLOWS, file), 'utf8')
        .split(/\r?\n/)
        .map((text, i) => ({ text, n: i + 1 }))
        .filter(({ text }) => !text.trim().startsWith('#'))
        .filter(({ text }) => /@latest\b/.test(text))
      expect(lines, `${file}: ${JSON.stringify(lines)}`).toEqual([])
    },
  )
})
