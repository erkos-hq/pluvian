import { describe, it, expect } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import {
  GITHUB_ACTIONS,
  GITLAB_CI,
  CI_TEMPLATE_HINT,
  CHECK_COMMAND,
} from './ci-templates'

const major = (
  JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf8'),
  ) as { version: string }
).version.split('.')[0]

describe('CI templates (#23)', () => {
  it('GitHub Actions template is valid YAML-ish with the check step', () => {
    expect(GITHUB_ACTIONS).toContain(`npx @erkos/pluvian@${major} check`)
    expect(GITHUB_ACTIONS).toMatch(
      /actions\/checkout@[0-9a-f]{40} # v\d+\.\d+\.\d+\n/,
    )
    expect(GITHUB_ACTIONS).toContain('PLUVIAN_ENV_FILE')
    expect(GITHUB_ACTIONS).toContain('pull_request')
  })

  it('GitLab CI template is valid YAML-ish with the check job', () => {
    expect(GITLAB_CI).toContain(`npx @erkos/pluvian@${major} check`)
    expect(GITLAB_CI).toContain('artifacts:')
    expect(GITLAB_CI).toContain('dotenv')
    expect(GITLAB_CI).toContain('merge_request_event')
  })

  it("every command they emit names the package's CURRENT major (a stale major once shipped @1, which was never on npm)", () => {
    expect(CHECK_COMMAND).toBe(`npx @erkos/pluvian@${major} check`)
    for (const text of [GITHUB_ACTIONS, GITLAB_CI, CI_TEMPLATE_HINT]) {
      const used = [...text.matchAll(/@erkos\/pluvian@([^\s`'"]+)/g)].map(
        (m) => m[1],
      )
      for (const v of used) expect(v, text.slice(0, 40)).toBe(major)
      expect(text).not.toMatch(/@erkos\/pluvian@latest/)
      expect(text).not.toMatch(/npx @erkos\/pluvian check/) // unversioned == latest
    }
  })

  it('hint mentions both CI systems + the approval signal', () => {
    expect(CI_TEMPLATE_HINT).toContain('GitHub Actions')
    expect(CI_TEMPLATE_HINT).toContain('GitLab CI')
    expect(CI_TEMPLATE_HINT).toContain('PLUVIAN_REQUIRES_APPROVAL')
  })

  it('hint points at a docs page that exists in the repo, not at a source file the npm tarball does not ship', () => {
    expect(CI_TEMPLATE_HINT).not.toContain('src/templates')
    const url = CI_TEMPLATE_HINT.match(/https:\/\/\S+/)?.[0]
    expect(url).toBe(
      'https://github.com/erkos-hq/pluvian/blob/main/docs/user/tutorial.md#9-wire-it-to-ci',
    )
    const repoRoot = path.join(__dirname, '..', '..', '..', '..')
    const tutorial = fs.readFileSync(
      path.join(repoRoot, 'docs', 'user', 'tutorial.md'),
      'utf8',
    )
    expect(tutorial).toMatch(/^## 9\. Wire it to CI/m)
  })
})
