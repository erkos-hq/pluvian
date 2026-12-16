import { describe, it, expect } from 'vitest'
import { isExactPin, pinStatus } from './pin'

describe('isExactPin — the one grammar a pin may have', () => {
  it.each([
    '2.4.4',
    '0.0.0',
    '10.20.30',
    '2.5.0-rc.1',
    '2.5.0-0',
    '1.0.0-x-y.7',
  ])('accepts %s', (v) => expect(isExactPin(v)).toBe(true))

  it.each([
    '',
    'latest',
    '2',
    '2.4',
    '^2.4.4',
    '~2.4.4',
    '>=2.4.4',
    '2.4.x',
    '02.4.4',
    '2.04.4',
    '2.4.4+build.5', // build metadata is not part of a registry version
    '2.4.4 ',
    ' 2.4.4',
    '2.4.4\n',
    '2.4.4; touch /tmp/x # check',
    'file:../evil',
    'https://evil.example/p.tgz',
    '2.4.4-',
    '2.4.4-01', // numeric prerelease identifiers have no leading zeros
  ])('rejects %j', (v) => expect(isExactPin(v)).toBe(false))

  it('rejects anything that is not a string, without coercing it', () => {
    for (const v of [
      undefined,
      null,
      2,
      ['2.4.4'],
      { toString: () => '2.4.4' },
    ])
      expect(isExactPin(v)).toBe(false)
  })

  it('rejects a pin longer than 64 characters before running the regex', () => {
    expect(isExactPin('1.0.0-' + 'a'.repeat(58))).toBe(true) // 64 chars
    expect(isExactPin('1.0.0-' + 'a'.repeat(59))).toBe(false) // 65 chars
  })

  it('rejects numbers npm cannot represent (above 2^53 - 1), in the core and in a numeric prerelease', () => {
    expect(isExactPin('9007199254740991.0.0')).toBe(true)
    expect(isExactPin('1.9007199254740991.0')).toBe(true)
    expect(isExactPin('9007199254740992.0.0')).toBe(false)
    expect(isExactPin('1.0.99999999999999999999')).toBe(false)
    expect(isExactPin('1.0.0-9007199254740991')).toBe(true)
    expect(isExactPin('1.0.0-9007199254740992')).toBe(false)
    expect(isExactPin('1.0.0-alpha.99999999999999999999')).toBe(false)
    // an alphanumeric identifier may be as long as it likes (up to the cap)
    expect(isExactPin('1.0.0-99999999999999999999a')).toBe(true)
  })
})

describe('pinStatus', () => {
  it.each([
    ['2.7.0', '2.7.0', 'same'],
    ['2.6.9', '2.7.0', 'older'],
    ['2.9.0', '2.10.0', 'older'],
    ['2.10.0', '2.9.0', 'newer'],
    ['3.0.0', '2.99.99', 'newer'],
    // A pre-release comes before its release (semver, §11).
    ['2.7.0-rc.1', '2.7.0', 'older'],
    ['2.7.0', '2.7.0-rc.1', 'newer'],
    ['2.7.0-rc.2', '2.7.0-rc.10', 'older'],
    ['2.7.0-alpha', '2.7.0-alpha.1', 'older'],
    ['2.7.0-alpha.1', '2.7.0-alpha.beta', 'older'],
    ['2.7.0-beta', '2.7.0-alpha', 'newer'],
    ['2.7.0-9', '2.7.0-1a', 'older'],
    ['2.7.0-rc-1', '2.7.0', 'older'],
    ['2.7.0-rc.1', '2.6.9', 'newer'],
    ['^2.7.0', '2.7.0', 'not exact'],
    ['latest', '2.7.0', 'not exact'],
    ['', '2.7.0', 'not exact'],
  ])('a pin of %s, for %s: %s', (pinned, running, status) => {
    expect(pinStatus(pinned, running)).toBe(status)
  })
})
