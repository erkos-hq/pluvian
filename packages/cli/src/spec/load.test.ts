import { describe, it, expect } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { loadSpec, importSpecModule } from './load'
import { rule } from './rule'
import { AwsResource, Port } from '../vocabulary'

describe('loadSpec', () => {
  it('returns validated rules when all builders are valid', () => {
    const r = loadSpec([
      rule()
        .resource(AwsResource.SecurityGroup)
        .denyIngress(Port.SSH)
        .message('m'),
    ])
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.value).toHaveLength(1)
  })

  it('accumulates SpecInvalid errors across every bad rule', () => {
    const r = loadSpec([
      rule()
        .resource(AwsResource.SecurityGroup)
        .denyIngress(Port.SSH)
        .message('ok'),
      rule(), // invalid: no message, no target, no conditions
    ])
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.error.kind).toBe('SpecInvalid')
      if (r.error.kind === 'SpecInvalid') {
        expect(r.error.errors.length).toBe(3)
        expect(r.error.errors.every((e) => e.ruleIndex === 1)).toBe(true)
      }
    }
  })

  it('reports the arguments of every rule together, with the id of each', () => {
    const r = loadSpec([
      rule().id('first').allResources().denyWhenTrue().message('m'),
      rule()
        .resource(undefined as unknown as AwsResource)
        .denyIngress(Port.SSH)
        .message('m'),
    ])
    expect(r).toEqual({
      ok: false,
      error: {
        kind: 'SpecInvalid',
        errors: [
          {
            ruleIndex: 0,
            ruleId: 'first',
            problem: '.denyWhenTrue() needs at least one attribute',
          },
          {
            ruleIndex: 1,
            problem:
              '.resource(): argument 1 is undefined. Is an enum member misspelled, or no longer there?',
          },
        ],
      },
    })
  })
})

describe('importSpecModule', () => {
  it('returns ConfigNotFound for a missing spec path', async () => {
    const r = await importSpecModule('does/not/exist/spec.ts')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error.kind).toBe('ConfigNotFound')
  })

  // Regression: a scaffolded spec imports the bare `@erkos/pluvian`
  // specifier, which under `npx` isn't installed in the user's project. The
  // loader must alias it to the running engine so the spec still resolves.
  it('resolves a spec that imports "@erkos/pluvian" (the npx flow)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-spec-'))
    const specPath = path.join(dir, 'spec.ts')
    fs.writeFileSync(
      specPath,
      "import { rule, AwsResource, Port } from '@erkos/pluvian'\n" +
        'export const spec = [\n' +
        '  rule().resource(AwsResource.SecurityGroup).denyIngress(Port.SSH).message("m"),\n' +
        ']\n',
    )
    try {
      const r = await importSpecModule(specPath)
      expect(r.ok).toBe(true)
      if (r.ok) expect(r.value).toHaveLength(1)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  // An editor keeps one process and imports the spec again after each save
  // (spec 11: "spec edits must reflect immediately"). Each import reads the
  // files as they are now: the spec, and a TypeScript file it imports, here
  // from outside `.pluvian/` as a project's shared code may be.
  it('reads the spec, and what it imports, again on each import', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-spec-'))
    fs.mkdirSync(path.join(dir, '.pluvian'))
    fs.mkdirSync(path.join(dir, 'shared'))
    const specPath = path.join(dir, '.pluvian', 'spec.ts')
    const whoPath = path.join(dir, 'shared', 'who.ts')
    const writeSpec = (message: string): void =>
      fs.writeFileSync(
        specPath,
        "import { rule, AwsResource, LifecycleAttribute, Effect } from '@erkos/pluvian'\n" +
          "import { who } from '../shared/who'\n" +
          'export const spec = [\n' +
          '  rule()\n' +
          '    .resource(AwsResource.DbInstance)\n' +
          '    .mustBeTrue(LifecycleAttribute.PreventDestroy)\n' +
          '    .onViolation(Effect.RequireApproval)\n' +
          '    .approvers(...who)\n' +
          `    .message('${message}'),\n` +
          ']\n',
      )
    const writeWho = (approvers: string): void =>
      fs.writeFileSync(
        whoPath,
        "import { Approver } from '@erkos/pluvian'\n" +
          `export const who = [${approvers}]\n`,
      )
    const read = async (): Promise<unknown> => {
      const r = await importSpecModule(specPath)
      if (!r.ok) return r.error
      const v = r.value[0]?.validate(0)
      return v?.ok
        ? { message: v.value.message, approvers: v.value.approvers }
        : v?.error
    }
    try {
      writeWho('Approver.SRE')
      writeSpec('first')
      expect(await read()).toEqual({ message: 'first', approvers: ['sre'] })

      writeSpec('second')
      expect(await read()).toEqual({ message: 'second', approvers: ['sre'] })

      writeWho('Approver.SRE, Approver.PlatformTeam')
      expect(await read()).toEqual({
        message: 'second',
        approvers: ['sre', 'platform-team'],
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
