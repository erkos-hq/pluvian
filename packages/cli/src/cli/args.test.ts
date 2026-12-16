import { describe, it, expect } from 'vitest'
import { argProblem, parseArgs } from './args'

describe('parseArgs', () => {
  it('reads the folder and the options of init, in both spellings', () => {
    const read = {
      command: 'init',
      root: 'infra',
      profile: 'startup',
      presets: ['cisAws', 'soc2'],
      terraform: './tf',
    }
    expect(
      parseArgs(
        'init infra --profile startup --presets cisAws,soc2 --terraform ./tf'.split(
          ' ',
        ),
      ),
    ).toMatchObject(read)
    expect(
      parseArgs(
        'init --profile=startup --presets=cisAws,soc2 --terraform=./tf infra'.split(
          ' ',
        ),
      ),
    ).toMatchObject(read)
  })

  it('reads the format of check, and goes by the current folder', () => {
    const read = { command: 'check', root: '.', format: 'json' }
    expect(parseArgs(['check', '--format', 'json'])).toMatchObject(read)
    expect(parseArgs(['check', '--format=json'])).toMatchObject(read)
    expect(parseArgs(['check', '--format=sarif']).format).toBe('sarif')
  })

  it('leaves out an option of check that it does not know', () => {
    expect(parseArgs(['check', '--new-option'])).toEqual(parseArgs(['check']))
  })

  it('takes a list with spaces', () => {
    const { presets } = parseArgs(['init', '--presets', 'cisAws, soc2'])
    expect(presets).toEqual(['cisAws', 'soc2'])
  })
})

// Both write files, so an argument that is not understood must not be left out.
describe('argProblem', () => {
  it.each([
    'init',
    'init infra',
    'init --profile startup --presets cisAws,soc2 --terraform ./tf infra',
    'init --profile=startup --presets=cisAws --terraform=./tf',
    'init ./-odd',
    'init --terraform -odd',
    'init --terraform==odd',
    'update',
    'update infra',
  ])('has nothing to say about: %s', (line) => {
    expect(argProblem(line.split(' '), '2.7.0')).toBeUndefined()
  })

  it.each([
    ['init --preset nist80053', '--preset'],
    ['init --preset=nist80053', '--preset'],
    ['init -p', '-p'],
    ['init --format json', '--format'],
    ['update --dry-run', '--dry-run'],
    ['update --terraform ./tf', '--terraform'],
    ['update --profile startup', '--profile'],
  ])('names the option that is not known: %s', (line, option) => {
    const problem = argProblem(line.split(' '), '2.7.0')
    expect(problem).toContain(`"${option}"`)
    expect(problem).toContain(line.split(' ')[0])
  })

  it('names the options that there are', () => {
    expect(argProblem(['init', '--preset', 'x'], '2.7.0')).toMatch(
      /It has --profile.*--presets.*--terraform/,
    )
    expect(argProblem(['update', '--x'], '2.7.0')).not.toContain('It has')
  })

  it.each([
    'init --presets soc2 --presets cisAws',
    'init --terraform=a --profile startup --terraform b',
  ])('takes an option once: %s', (line) => {
    expect(argProblem(line.split(' '), '2.7.0')).toMatch(/given twice/)
  })

  it.each([
    ['init --presets'],
    ['init --presets='],
    ['init --presets ,'],
    ['init --profile'],
    ['init --profile --presets cisAws'],
    ['init --terraform='],
  ])('wants a value: %s', (line) => {
    expect(argProblem(line.split(' '), '2.7.0')).toMatch(/needs a value/)
  })

  it.each(['init', 'update'])(
    'wants the name of a folder that is given: %s ""',
    (command) => {
      // `update "$DIR"` without a DIR is not meant for the current folder.
      expect(argProblem([command, ''], '2.7.0')).toMatch(/folder.*empty/)
    },
  )

  // The shell makes two arguments of it, and the second one would be a folder.
  it.each([
    'init --presets coreSecurity, cisAws',
    'init --presets coreSecurity, cisAws, soc2',
    'init --presets coreSecurity, ciAws',
    'init --presets coreSecurity ,ciAws',
    'init --presets=coreSecurity, cisAws',
    'init --presets coreSecurity cisAws',
    'init --presets coreSecurity ,cisAws',
    'init cisAws --presets coreSecurity',
  ])('wants the presets without a space: %s', (line) => {
    const problem = argProblem(line.split(' '), '2.7.0')
    expect(problem).toContain('--presets coreSecurity,cisAws')
  })

  it.each([
    'init ./cisAws --presets coreSecurity',
    'init cisAws',
    'init infra --presets coreSecurity',
    'init infra --presets coreSecurity --profile startup',
    'init --presets coreSecurity,',
  ])('takes a folder beside the presets: %s', (line) => {
    expect(argProblem(line.split(' '), '2.7.0')).toBeUndefined()
  })

  it('wants one folder', () => {
    expect(argProblem(['update', 'a', 'b'], '2.7.0')).toMatch(/one folder/)
    expect(argProblem(['init', 'a', 'b'], '2.7.0')).toMatch(/one folder/)
  })

  it.each([
    ['update --presets nist80053,soc2', 'init --presets nist80053,soc2'],
    ['update --presets=nist80053', 'init --presets nist80053'],
    ['update --presets', 'init --presets <names>'],
    ['update --presets $(x)', 'init --presets <names>'],
  ])('points to init for a preset: %s', (line, command) => {
    const problem = argProblem(line.split(' '), '2.7.0')
    expect(problem).toContain(
      `run in the project's folder: npx @erkos/pluvian@2.7.0 ${command}`,
    )
  })

  it('shows an argument as inert text', () => {
    const esc = String.fromCodePoint(0x1b)
    expect(argProblem(['init', `--${esc}]0;x`], '2.7.0')).not.toContain(esc)
  })
})
