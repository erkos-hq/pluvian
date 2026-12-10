import { describe, it, expect } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import { parse } from 'yaml'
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
    expect(GITHUB_ACTIONS).toContain('pull_request')
  })

  // pluvian appends PLUVIAN_REQUIRES_APPROVAL to $GITHUB_ENV itself (src/cli/
  // main.ts); a step that copies a workspace file there would copy one a pull
  // request committed whenever pluvian stops before writing its own.
  it('GitHub Actions template leaves the approval signal to pluvian: no step copies a file into $GITHUB_ENV', () => {
    const jobs = Object.values(
      (parse(GITHUB_ACTIONS) as { jobs: Record<string, unknown> }).jobs,
    ) as { steps?: { run?: string; env?: Record<string, string> }[] }[]
    const steps = jobs.flatMap((job) => job.steps ?? [])
    expect(steps.length).toBeGreaterThan(0)
    for (const step of steps) {
      expect(step.run ?? '').not.toMatch(/GITHUB_ENV|pluvian\.env/)
      expect(Object.keys(step.env ?? {})).not.toContain('PLUVIAN_ENV_FILE')
    }
  })

  it('GitLab CI template is valid YAML-ish with the check job', () => {
    expect(GITLAB_CI).toContain(`npx @erkos/pluvian@${major} check`)
    expect(GITLAB_CI).toContain('artifacts:')
    expect(GITLAB_CI).toContain('dotenv')
    expect(GITLAB_CI).toContain('merge_request_event')
  })

  // GitLab uploads `artifacts:reports` whatever the job's result, so when
  // pluvian stops before writing pluvian.env (a refused pin, a crash) a copy
  // the merge request committed would set its variables in any later job that
  // still runs after the failed check.
  it('GitLab CI template removes pluvian.env before the check, so a committed copy does not stand in for the one pluvian writes', () => {
    const job = (
      parse(GITLAB_CI) as Record<
        string,
        { script?: string[]; artifacts?: { reports?: { dotenv?: string } } }
      >
    )['pluvian:check']
    expect(job?.artifacts?.reports?.dotenv).toBe('pluvian.env')
    const script = job?.script ?? []
    const removed = script.indexOf('rm -f pluvian.env')
    expect(removed).not.toBe(-1)
    expect(removed).toBeLessThan(script.indexOf(CHECK_COMMAND))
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
