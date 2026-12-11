// The editor-visible story of one project across three checks, using the
// REAL engine and `runProject` — the same function extension.ts calls: a clean
// check, a save of a half-typed .tf, a fix. This is the regression for "one
// unparseable .tf clears every diagnostic and pops an error on every save".
import { describe, it, expect } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { runCheck } from './engine-bridge'
import { runProject } from './project-run'
import { failurePopup, statusModel, type ProjectState } from './project-state'

const demo = path.resolve(__dirname, '..', '..', '..', 'demo')
const visibility = { showCouldNotEvaluate: true, showUngoverned: false }

const step = (root: string, previous: ProjectState | undefined) =>
  runProject(root, previous, path.basename(root), 'file change', {
    runCheck,
    visibility,
  })

describe('a half-typed .tf, saved, then fixed', () => {
  it('keeps the last good findings, marks the broken file, stays quiet until asked, then recovers', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-flow-'))
    try {
      fs.cpSync(demo, root, { recursive: true })
      const label = (r: string) => path.basename(r)

      // 1. A clean check: the demo's one violation is on screen.
      const good = await step(root, undefined)
      expect(good.failed).toBe(false)
      expect(good.state.error).toBeUndefined()
      expect(good.state.items.length).toBeGreaterThan(0)
      const goodItems = good.state.items

      // 2. The user saves a half-typed file.
      const broken = path.join(root, 'terraform', 'broken.tf')
      fs.writeFileSync(
        broken,
        'resource "aws_s3_bucket" "b" {\n  bucket = \n}\n',
      )
      const bad = await step(root, good.state)
      expect(bad.failed).toBe(true)

      // The last good findings are still there — nothing was blanked.
      expect(bad.state.items).toEqual(goodItems)
      expect(bad.state.counts).toEqual(good.state.counts)
      // The Error sits on the file to fix, at the line HCL reported.
      expect(bad.state.error?.file).toBe(broken)
      expect(bad.state.error?.range.line).toBe(2)
      // The status bar says so, and a save does not interrupt with a popup.
      const status = statusModel(new Map([[root, bad.state]]), label)
      expect(status.warning).toBe(true)
      expect(status.text).toMatch(/⚠ 1$/)
      expect(status.tooltip).toContain('last successful results')
      expect(failurePopup('file change', 1)).toBeUndefined()
      // Asking for a check explicitly gets a popup — fixed wording, none of
      // the repository's own text (file names can carry link syntax).
      const popup = failurePopup('command', 1)
      expect(popup).toContain('could not run')
      expect(popup).not.toContain('broken.tf')

      // 3. The user fixes the file: fresh findings, no error, no warning.
      fs.rmSync(broken)
      const fixed = await step(root, bad.state)
      expect(fixed.failed).toBe(false)
      expect(fixed.state.error).toBeUndefined()
      expect(fixed.state.items).toEqual(goodItems)
      expect(statusModel(new Map([[root, fixed.state]]), label).warning).toBe(
        false,
      )
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('a file with the values of variables', () => {
  it('is marked itself when it does not parse', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-flow-'))
    try {
      fs.cpSync(demo, root, { recursive: true })
      const file = path.join(root, 'terraform', 'terraform.tfvars')
      fs.writeFileSync(file, 'region = "eu-west-1"\nname = \n')
      const { state } = await step(root, undefined)
      expect(state.error?.file).toBe(file)
      expect(state.error?.range.line).toBe(2)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
