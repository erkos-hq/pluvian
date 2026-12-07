import { describe, it, expect } from 'vitest'
import {
  decimalText,
  isDecimalText,
  literalNumber,
  looksNumeric,
  numberOfText,
  sameDecimal,
} from './scalar'

// 7c quality gate round 18: the number text a comparison cannot trust.
describe('isDecimalText — a whole decimal number', () => {
  it.each([
    '1',
    '+1',
    '-1',
    '.5',
    '5.',
    '1.0',
    '1e21',
    '1E-7',
    '4111111111111111',
  ])('%j is one', (text) => {
    expect(isDecimalText(text)).toBe(true)
  })

  it.each([
    '',
    '.',
    '+',
    'e5',
    '1e',
    '0x10',
    '1_000',
    '2024-01-01',
    '1a',
    ' 1',
  ])('%j is not', (text) => {
    expect(isDecimalText(text)).toBe(false)
  })

  it('reads a long run of digits in linear time', () => {
    const start = performance.now()
    expect(isDecimalText('1'.repeat(200_000) + 'x')).toBe(false)
    expect(performance.now() - start).toBeLessThan(1000)
  })
})

// 7c test gate round 17: no test held text that starts with a point.
describe('looksNumeric — text Terraform reads as a number by its start', () => {
  it.each(['.5', '-.5', '+1', '0x10', '1e5'])('%j does', (text) => {
    expect(looksNumeric(text)).toBe(true)
  })

  it.each(['eighty', ' 1', '', '.', '-', 'e5'])('%j does not', (text) => {
    expect(looksNumeric(text)).toBe(false)
  })
})

// 7c security gate round 16: `significant` trimmed zeros with
// `/^0+|0+$/g`, which backtracks on a long run of zeros before another
// digit — a 200k-character port value took 23 s, from repository text.
describe('numberOfText — bounded work', () => {
  it('reads a long run of zeros in linear time', () => {
    const text = '1' + '0'.repeat(200_000) + '1'
    const start = performance.now()
    expect(numberOfText(text)).toBeUndefined()
    expect(numberOfText('0'.repeat(200_000) + '1')).toBe(1)
    expect(performance.now() - start).toBeLessThan(1000)
  })

  it('still reads padding zeros as no digits', () => {
    expect(numberOfText('000080.500')).toBe(80.5)
    expect(numberOfText('0.000')).toBe(0)
    expect(numberOfText('1234567890123450000')).toBe(1234567890123450000)
    expect(numberOfText('12345678901234560')).toBeUndefined()
  })
})

// 7c gates round 21: a number literal is the number a double holds of it
// exactly, whether or not pluvian writes it as Terraform does.
describe('literalNumber — the number a literal is', () => {
  it.each([
    ['80', 80],
    ['0.0', 0],
    ['1e21', 1e21],
    ['1E-7', 1e-7],
    ['123456789012345', 123456789012345],
    // 7c gates round 22: the double whose own spelling the text is.
    ['4111111111111111', 4111111111111111],
    ['0.0000001', 1e-7],
  ])('%j is %j', (text, n) => {
    expect(literalNumber(text)).toBe(n)
  })

  it.each([
    '80.0000000000000001',
    '12345678901234567',
    '1e400',
    '1e-400',
    '+1',
    '.5',
    '0x10',
    '',
  ])('%j is no number pluvian holds exactly', (text) => {
    expect(literalNumber(text)).toBeUndefined()
  })

  it('is not what pluvian writes: 1e21 prints with an exponent', () => {
    expect(numberOfText('1e21')).toBeUndefined()
  })
})

// 7c gates round 21: Terraform compares numbers as exact decimals.
describe('sameDecimal — one number, exactly', () => {
  it.each([
    ['+1', '1'],
    ['1.0', '1'],
    ['.5', '0.5'],
    ['5.', '5'],
    ['1e3', '1000'],
    ['0.10', '0.1'],
    ['-0', '0'],
    ['4111111111111111', '4111111111111111.0'],
    ['80.0000000000000001', '80.00000000000000010'],
    ['1e400', '10e399'],
  ])('%j is %j', (a, b) => {
    expect(sameDecimal(a, b)).toBe(true)
  })

  it.each([
    ['4111111111111111', '4111111111111112'],
    ['80.0000000000000001', '80'],
    ['-1', '1'],
    ['1e3', '100'],
  ])('%j is not %j', (a, b) => {
    expect(sameDecimal(a, b)).toBe(false)
  })

  it.each([
    ['0x10', '16'],
    ['1', 'x'],
    ['1e99999999999999999999', '1'],
    ['1e100001', '1'],
    // Past what a 512-bit number holds: Terraform rounds both alike.
    ['1.' + '0'.repeat(160) + '1', '1'],
  ])('%j beside %j cannot be told', (a, b) => {
    expect(sameDecimal(a, b)).toBeUndefined()
  })
})

// 7c gates round 22: the text Terraform writes for a number it read from
// text — cty's plain decimal, no exponent, no padding zeros.
describe('decimalText — the text of the number a text spells', () => {
  it.each([
    ['+5', '5'],
    ['.5', '0.5'],
    ['5.', '5'],
    ['0.50', '0.5'],
    ['1e21', '1000000000000000000000'],
    ['1.5e-3', '0.0015'],
    ['-0.05', '-0.05'],
    ['123.45', '123.45'],
    ['00017', '17'],
    ['4111111111111111', '4111111111111111'],
    ['80.0000000000000001', '80.0000000000000001'],
    ['0.0', '0'],
    ['+0', '0'],
  ])('%j is %j', (text, written) => {
    expect(decimalText(text)).toBe(written)
  })

  it.each(['-0', '0x10', 'x', '', '1e2000', '1.' + '0'.repeat(160) + '1'])(
    '%j is no text pluvian can write',
    (text) => {
      expect(decimalText(text)).toBeUndefined()
    },
  )
})
