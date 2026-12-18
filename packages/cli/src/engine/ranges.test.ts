import { describe, it, expect } from 'vitest'
import { isWhole, isWide, meet, rangeOf, without, type Range } from './ranges'

const range = (text: string): Range => {
  const r = rangeOf(text)
  if (!r) throw new Error(`no range: ${text}`)
  return r
}
const ranges = (...texts: string[]) => texts.map(range)
const v4 = (text: string) => {
  const [a, b, c, d] = text.split('.').map(Number) as [
    number,
    number,
    number,
    number,
  ]
  return BigInt(a * 2 ** 24 + b * 2 ** 16 + c * 2 ** 8 + d)
}

describe('the range of a network', () => {
  it('is from its first address to its last', () => {
    expect(range('10.0.0.0/8')).toEqual({
      v6: false,
      first: v4('10.0.0.0'),
      last: v4('10.255.255.255'),
    })
    expect(range('203.0.113.7/32')).toEqual({
      v6: false,
      first: v4('203.0.113.7'),
      last: v4('203.0.113.7'),
    })
    expect(range('0.0.0.0/0')).toEqual({
      v6: false,
      first: 0n,
      last: 2n ** 32n - 1n,
    })
    expect(range('128.0.0.0/1').first).toBe(2n ** 31n)
  })

  it('is the same for an address inside the network', () => {
    expect(range('1.2.3.4/0')).toEqual(range('0.0.0.0/0'))
    expect(range('10.9.8.7/8')).toEqual(range('10.0.0.0/8'))
    expect(range('2001:db8::1/32')).toEqual(range('2001:db8::/32'))
  })

  it('is the same with zeros in front of a number', () => {
    // However many, in the length: a parser that takes one takes them all.
    expect(range('0.0.0.0/00')).toEqual(range('0.0.0.0/0'))
    expect(range('0.0.0.0/0000')).toEqual(range('0.0.0.0/0'))
    expect(range('10.0.0.0/08')).toEqual(range('10.0.0.0/8'))
    expect(range('10.0.0.0/0000000008')).toEqual(range('10.0.0.0/8'))
    expect(range('::/00')).toEqual(range('::/0'))
    expect(range('2000::/0003')).toEqual(range('2000::/3'))
    // Up to three digits in a part of an IPv4 address.
    expect(range('00.0.0.0/0')).toEqual(range('0.0.0.0/0'))
    expect(range('010.000.00.0/8')).toEqual(range('10.0.0.0/8'))
    // Also where an IPv6 address ends as an IPv4 one.
    expect(range('::010.0.0.0/104')).toEqual(range('::10.0.0.0/104'))
  })

  it('reads an IPv6 network, however its address is written', () => {
    expect(range('::/0')).toEqual({
      v6: true,
      first: 0n,
      last: 2n ** 128n - 1n,
    })
    for (const all of ['::0/0', '0::/0', '0:0:0:0:0:0:0:0/0', '0::0/0'])
      expect([all, range(all)]).toEqual([all, range('::/0')])
    expect(range('2000::/3')).toEqual({
      v6: true,
      first: 0x2000n << 112n,
      last: (0x4000n << 112n) - 1n,
    })
    expect(range('2001:DB8::/32')).toEqual(range('2001:db8:0:0:0:0:0:0/32'))
    expect(range('fe80::1/128').first).toBe((0xfe80n << 112n) + 1n)
    expect(range('1:2:3:4:5:6:7:8/128').first).toBe(
      0x00010002000300040005000600070008n,
    )
    // `::` can stand for one group alone.
    expect(range('1:2:3:4:5:6:7::/128').first).toBe(
      0x00010002000300040005000600070000n,
    )
    expect(range('::2:3:4:5:6:7:8/128').first).toBe(
      0x00000002000300040005000600070008n,
    )
    expect(range('1:2:3:4::6:7:8/128').first).toBe(
      0x00010002000300040000000600070008n,
    )
    // The last 32 bits can be an IPv4 address.
    expect(range('::ffff:10.0.0.0/104')).toEqual(range('::ffff:a00:0/104'))
    expect(range('64:ff9b::192.0.2.33/128').first).toBe(
      (0x0064ff9bn << 96n) + v4('192.0.2.33'),
    )
  })

  it('is none for a text that is no network', () => {
    for (const text of [
      '',
      '*',
      'Internet',
      'VirtualNetwork',
      'sg-0123456789abcdef0',
      'pl-63a5400a',
      '/0',
      '0/0',
      '0.0.0.0',
      '10.0.0.0',
      '::',
      '::1',
      '10.0.0/8',
      '10.0.0.0.0/8',
      '256.0.0.0/8',
      '10.0.0.0/33',
      '10.0.0.0/033',
      '10.0.0.0/1000',
      '10.0.0.0/00000000000000000000000000000000000000001000',
      '0000.0.0.0/0',
      '0.0.0.0000/0',
      'x/0.0.0.0/0',
      '10.0.0.0/-1',
      '10.0.0.0/8/8',
      '10.0.0.0/',
      '10.0.0.0/8 ',
      ' 10.0.0.0/8',
      '0x0a.0.0.0/8',
      '1e1.0.0.0/8',
      '10.0.0.0/8a',
      '10.0.0.0/ 8',
      '0.0.0.0/+0',
      '0.0.0.0/0.0',
      '::/129',
      '::/0129',
      ':::/0',
      ' ::/0',
      '[::]/0',
      '::%eth0/0',
      // `::` stands for at least one group.
      '0:0:0:0::0:0:0:0/0',
      '1:2:3:4::5:6:7:8/64',
      '1::2::3/64',
      '0:0:0:0::0:0:0:0::9/0',
      '1:2:3:4:5:6:7:8:9/64',
      '1:2:3:4:5:6:7/64',
      '12345::/16',
      'g::/16',
      '::10.0.0/104',
      '::0000.0.0.0/96',
      '1:2:3:4:5:6:7:10.0.0.1/128',
      '::10.0.0.1:1/128',
      '${var.cidr}',
    ])
      expect([text, rangeOf(text)]).toEqual([text, undefined])
  })
})

describe('a very long text', () => {
  // A text of a file can be as long as its author likes. Reading one must take
  // time in step with its length: a pattern that tries every split of it takes
  // minutes for these.
  const n = 300_000
  it('is read in time, whatever it holds', () => {
    for (const text of [
      `1:${'.'.repeat(n)}:1/0`,
      `1:${'1.'.repeat(n)}1/0`,
      `${':'.repeat(n)}/0`,
      `${'1:'.repeat(n)}/0`,
      `${'1.'.repeat(n)}/0`,
      `${'0'.repeat(n)}/0`,
      `${'/'.repeat(n)}0`,
    ])
      expect([text.slice(0, 12), rangeOf(text)]).toEqual([
        text.slice(0, 12),
        undefined,
      ])
    expect(rangeOf(`::/${'0'.repeat(n)}`)).toEqual(range('::/0'))
    expect(rangeOf(`0.0.0.0/${'0'.repeat(n)}8`)).toEqual(range('0.0.0.0/8'))
  }, 5_000)
})

describe('what is left of ranges without others', () => {
  it('is all of them when nothing is cut', () => {
    expect(without(ranges('10.0.0.0/8'), [])).toEqual(ranges('10.0.0.0/8'))
    expect(without(ranges('10.0.0.0/8'), ranges('11.0.0.0/8'))).toEqual(
      ranges('10.0.0.0/8'),
    )
  })

  it('is nothing when a cut holds all of it', () => {
    expect(without(ranges('10.0.0.0/8'), ranges('0.0.0.0/0'))).toEqual([])
    expect(without(ranges('10.0.0.0/8'), ranges('10.0.0.0/8'))).toEqual([])
    expect(
      without(ranges('0.0.0.0/0'), ranges('0.0.0.0/1', '128.0.0.0/1')),
    ).toEqual([])
    // Whatever the order, and where two cuts overlap.
    expect(
      without(
        ranges('0.0.0.0/0'),
        ranges('128.0.0.0/1', '64.0.0.0/2', '0.0.0.0/1'),
      ),
    ).toEqual([])
  })

  it('is the parts beside a cut', () => {
    expect(without(ranges('0.0.0.0/0'), ranges('0.0.0.0/1'))).toEqual(
      ranges('128.0.0.0/1'),
    )
    expect(without(ranges('10.0.0.0/8'), ranges('10.64.0.0/10'))).toEqual([
      { v6: false, first: v4('10.0.0.0'), last: v4('10.63.255.255') },
      { v6: false, first: v4('10.128.0.0'), last: v4('10.255.255.255') },
    ])
    expect(
      without(ranges('10.0.0.0/8'), ranges('10.0.0.0/9', '10.192.0.0/10')),
    ).toEqual(ranges('10.128.0.0/10'))
    // Each range of several is cut.
    expect(
      without(ranges('10.0.0.0/8', '12.0.0.0/8'), ranges('10.0.0.0/9')),
    ).toEqual(ranges('10.128.0.0/9', '12.0.0.0/8'))
  })

  it('takes cuts in any order, also ones that overlap or follow each other', () => {
    const left = (cuts: string[]) =>
      without(ranges('10.0.0.0/8'), ranges(...cuts))
    const middle = [
      { v6: false, first: v4('10.0.0.0'), last: v4('10.63.255.255') },
      { v6: false, first: v4('10.192.0.0'), last: v4('10.255.255.255') },
    ]
    expect(left(['10.64.0.0/10', '10.128.0.0/10'])).toEqual(middle)
    expect(left(['10.128.0.0/10', '10.64.0.0/10'])).toEqual(middle)
    expect(left(['10.96.0.0/11', '10.64.0.0/10', '10.128.0.0/10'])).toEqual(
      middle,
    )
    expect(left(['10.128.0.0/10', '10.64.0.0/10', '10.100.0.0/16'])).toEqual(
      middle,
    )
    // A cut that ends where the range ends, or starts where it starts.
    expect(left(['10.192.0.0/10', '9.0.0.0/8', '11.0.0.0/8'])).toEqual([
      { v6: false, first: v4('10.0.0.0'), last: v4('10.191.255.255') },
    ])
    expect(left(['10.0.0.0/10'])).toEqual([
      { v6: false, first: v4('10.64.0.0'), last: v4('10.255.255.255') },
    ])
    // One address at each end.
    expect(left(['10.0.0.0/32', '10.255.255.255/32'])).toEqual([
      { v6: false, first: v4('10.0.0.1'), last: v4('10.255.255.254') },
    ])
    // A cut of the other family between two that count.
    expect(
      without(
        ranges('10.0.0.0/8'),
        ranges('10.0.0.0/9', '::/0', '10.128.0.0/9'),
      ),
    ).toEqual([])
    expect(
      without(ranges('::/1'), ranges('0.0.0.0/0', '::/2', '4000::/2')),
    ).toEqual([])
  })

  it('takes the wider of two cuts that begin at one address', () => {
    expect(
      without(ranges('10.0.0.0/8'), ranges('10.0.0.0/10', '10.0.0.0/9')),
    ).toEqual(ranges('10.128.0.0/9'))
    expect(
      without(ranges('0.0.0.0/0'), ranges('0.0.0.0/1', '0.0.0.0/0')),
    ).toEqual([])
  })

  it('takes a cut inside another that is not the first of them', () => {
    expect(
      without(
        ranges('0.0.0.0/0'),
        ranges('0.0.0.0/3', '64.0.0.0/2', '64.0.0.0/3'),
      ),
    ).toEqual(ranges('32.0.0.0/3', '128.0.0.0/1'))
  })

  it('takes cuts that overlap in part as one', () => {
    // No two networks do: a range can be any run of addresses.
    const run = (first: bigint, last: bigint): Range => ({
      v6: false,
      first,
      last,
    })
    expect(without([run(0n, 100n)], [run(10n, 20n), run(15n, 30n)])).toEqual([
      run(0n, 9n),
      run(31n, 100n),
    ])
  })

  it('keeps the address beside a cut of one address', () => {
    expect(without(ranges('10.0.0.0/31'), ranges('10.0.0.0/32'))).toEqual(
      ranges('10.0.0.1/32'),
    )
    expect(without(ranges('10.0.0.0/31'), ranges('10.0.0.1/32'))).toEqual(
      ranges('10.0.0.0/32'),
    )
    expect(without(ranges('::/127'), ranges('::1/128', '0.0.0.0/0'))).toEqual(
      ranges('::/128'),
    )
  })

  it('gives the parts in the order of their addresses, IPv4 first', () => {
    expect(
      without(ranges('2001:db8::/32', '12.0.0.0/8', '10.0.0.0/8'), []),
    ).toEqual(ranges('10.0.0.0/8', '12.0.0.0/8', '2001:db8::/32'))
    expect(
      without(ranges('12.0.0.0/8', '10.0.0.0/8'), ranges('10.0.0.0/9')),
    ).toEqual(ranges('10.128.0.0/9', '12.0.0.0/8'))
  })

  it('cuts each of two ranges that overlap', () => {
    expect(
      without(ranges('10.0.0.0/8', '10.0.0.0/9'), ranges('10.0.0.0/10')),
    ).toEqual([
      { v6: false, first: v4('10.64.0.0'), last: v4('10.255.255.255') },
      { v6: false, first: v4('10.64.0.0'), last: v4('10.127.255.255') },
    ])
    expect(
      without(ranges('10.0.0.0/9', '10.0.0.0/8'), ranges('10.128.0.0/10')),
    ).toEqual([
      range('10.0.0.0/9'),
      { v6: false, first: v4('10.0.0.0'), last: v4('10.127.255.255') },
      { v6: false, first: v4('10.192.0.0'), last: v4('10.255.255.255') },
    ])
  })

  it('goes once through very many parts and cuts', () => {
    // 150,000 networks of one address, and as many cuts: every second network,
    // and the address after each of the others. Going through all the cuts for
    // each network is some ten thousand million steps, far more than the time
    // this test has.
    const address = (n: number): Range => ({
      v6: false,
      first: BigInt(n),
      last: BigInt(n),
    })
    const parts = Array.from({ length: 150_000 }, (_, i) => address(4 * i))
    const cuts = Array.from({ length: 150_000 }, (_, i) =>
      address(i % 2 ? 4 * i : 4 * i + 1),
    )
    const left = without(parts, cuts.reverse())
    expect(left).toHaveLength(75_000)
    expect(left.slice(0, 2)).toEqual([address(0), address(8)])
  }, 10_000)

  it('is not cut by a range of the other family', () => {
    expect(without(ranges('0.0.0.0/0'), ranges('::/0'))).toEqual(
      ranges('0.0.0.0/0'),
    )
    expect(without(ranges('::/0'), ranges('0.0.0.0/0'))).toEqual(ranges('::/0'))
    expect(without(ranges('::/0', '0.0.0.0/0'), ranges('::/0'))).toEqual(
      ranges('0.0.0.0/0'),
    )
  })
})

describe('ranges that meet', () => {
  it('have an address in common', () => {
    const met = (a: string[], b: string[]) => meet(ranges(...a), ranges(...b))
    expect(met(['10.0.0.0/8'], ['10.1.0.0/16'])).toBe(true)
    expect(met(['10.1.0.0/16'], ['10.0.0.0/8'])).toBe(true)
    expect(met(['10.0.0.0/8'], ['10.0.0.0/8'])).toBe(true)
    expect(met(['0.0.0.0/1'], ['128.0.0.0/1'])).toBe(false)
    expect(met(['128.0.0.0/1'], ['0.0.0.0/1'])).toBe(false)
    // The last address of one is the first of the other.
    expect(met(['10.0.0.0/8'], ['10.255.255.255/32'])).toBe(true)
    expect(met(['10.255.255.255/32'], ['10.0.0.0/8'])).toBe(true)
    expect(met(['10.0.0.0/8'], ['11.0.0.0/32'])).toBe(false)
    expect(
      met(['9.0.0.0/8', '11.0.0.0/8'], ['12.0.0.0/8', '11.1.0.0/16']),
    ).toBe(true)
    expect(met(['9.0.0.0/8', '11.0.0.0/8'], ['12.0.0.0/8', '10.0.0.0/8'])).toBe(
      false,
    )
    expect(met([], ['0.0.0.0/0'])).toBe(false)
    expect(met(['0.0.0.0/0'], [])).toBe(false)
  })

  it('are of one family', () => {
    // As numbers, the IPv4 addresses are the first of IPv6.
    expect(meet(ranges('0.0.0.0/0'), ranges('::/0'))).toBe(false)
    expect(meet(ranges('::/0'), ranges('0.0.0.0/0'))).toBe(false)
    expect(meet(ranges('::/0'), ranges('0.0.0.0/0', 'fe80::/10'))).toBe(true)
  })
})

describe('ranges that are wide', () => {
  const wide = (...texts: string[]) => isWide(ranges(...texts))

  it('hold more public IPv4 addresses than a /8', () => {
    for (const text of [
      '0.0.0.0/0',
      '0.0.0.0/1',
      '128.0.0.0/1',
      '64.0.0.0/2',
      '8.0.0.0/5',
      '8.0.0.0/7',
      '12.0.0.0/6',
      '200.0.0.0/5',
      // 0.0.0.0/8 is not public, the seven after it are.
      '0.0.0.0/5',
      // A part of one /8 of each is not public: the rest is more than a /8.
      '100.0.0.0/7',
      '168.0.0.0/7',
      '172.0.0.0/7',
      '192.0.0.0/7',
    ])
      expect([text, wide(text)]).toEqual([text, true])
    expect(wide('8.0.0.0/8', '11.0.0.0/8')).toBe(true)
    // One address more than a /8.
    expect(wide('16.0.0.0/8', '17.0.0.0/32')).toBe(true)
  })

  it('are not a /8 of IPv4, nor anything narrower', () => {
    for (const text of [
      '17.0.0.0/8',
      '3.0.0.0/8',
      '52.0.0.0/11',
      '104.16.0.0/13',
      '203.0.113.0/24',
      '8.8.8.8/32',
    ])
      expect([text, wide(text)]).toEqual([text, false])
  })

  it('are not the addresses that are not public', () => {
    for (const text of [
      '10.0.0.0/8',
      '172.16.0.0/12',
      '192.168.0.0/16',
      '100.64.0.0/10',
      '127.0.0.0/8',
      '169.254.0.0/16',
      '0.0.0.0/8',
      '224.0.0.0/3',
      '224.0.0.0/4',
      '240.0.0.0/4',
      // The public part is 11.0.0.0/8 alone.
      '10.0.0.0/7',
      // The public part is 126.0.0.0/8 alone.
      '126.0.0.0/7',
      // The public part is 1.0.0.0/8 alone.
      '0.0.0.0/7',
    ])
      expect([text, wide(text)]).toEqual([text, false])
  })

  it('are not a /8 with as many addresses beside it as it has that are not public', () => {
    // What a network ACL can leave of a source. Each pair is a /8 in all.
    for (const [first, beside] of [
      ['100.0.0.0/8', '101.0.0.0/10'],
      ['169.0.0.0/8', '170.0.0.0/16'],
      ['172.0.0.0/8', '173.0.0.0/12'],
      ['192.0.0.0/8', '193.0.0.0/16'],
    ] as const) {
      expect([first, wide(first, beside)]).toEqual([first, false])
      // And wide with one address more.
      expect([first, wide(first, beside, '8.8.8.8/32')]).toEqual([first, true])
    }
  })

  it('hold more public IPv6 addresses than a /16', () => {
    for (const text of [
      '::/0',
      '2000::/3',
      '::/1',
      '2000::/4',
      '2a00::/12',
      '3ffe::/15',
    ])
      expect([text, wide(text)]).toEqual([text, true])
    for (const text of [
      '2a00::/16',
      '2001:db8::/32',
      '2600:1f00::/24',
      // No public address is in these.
      '8000::/1',
      '4000::/2',
      'fc00::/7',
      'fd00::/8',
      'fe80::/10',
      'ff00::/8',
      '::/3',
      '1ffe::/15',
      '::ffff:0:0/96',
    ])
      expect([text, wide(text)]).toEqual([text, false])
  })

  it('count the parts left of one range together', () => {
    // A source is given by itself (`evaluate.ts`): what is left of it can be
    // several ranges.
    const left = without(ranges('0.0.0.0/0'), ranges('64.0.0.0/2'))
    expect(left).toHaveLength(2)
    expect(isWide(left)).toBe(true)
    expect(isWide(without(ranges('16.0.0.0/7'), ranges('16.0.0.0/8')))).toBe(
      false,
    )
    expect(isWide([])).toBe(false)
  })

  it('count each family by itself', () => {
    expect(wide('17.0.0.0/8', '2a00::/16')).toBe(false)
    expect(wide('17.0.0.0/8', '2a00::/12')).toBe(true)
    expect(wide('16.0.0.0/7', '2a00::/16')).toBe(true)
  })
})

describe('a range that is every address', () => {
  it('is the /0 of its family', () => {
    for (const text of ['0.0.0.0/0', '1.2.3.4/0', '::/0', '0:0:0:0:0:0:0:0/0'])
      expect([text, isWhole(range(text))]).toEqual([text, true])
    for (const text of ['0.0.0.0/1', '128.0.0.0/1', '::/1', '2000::/3'])
      expect([text, isWhole(range(text))]).toEqual([text, false])
  })
})
