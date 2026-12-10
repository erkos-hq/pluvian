import { describe, it, expect } from 'vitest'
import { lineFinder, readBlocks } from './block-lines'

/** The lines of every block of `text` with this type and these labels. */
const blockLines =
  (text: string) =>
  (keyword: string, ...labels: string[]): number[] =>
    readBlocks(text)
      .headers.filter((b) => b.keyword === keyword)
      .filter((b) => b.labels.join('\n') === labels.join('\n'))
      .map((b) => b.line)

describe('readBlocks', () => {
  it('finds a block by its type and labels', () => {
    const lines = blockLines(
      'terraform {\n}\n\nresource "a" "x" {\n}\nresource "a" "y" {}\n',
    )
    expect(lines('terraform')).toEqual([1])
    expect(lines('resource', 'a', 'x')).toEqual([4])
    expect(lines('resource', 'a', 'y')).toEqual([6])
    expect(lines('resource', 'a', 'z')).toEqual([])
    expect(lines('resource', 'a')).toEqual([])
    expect(lines('data', 'a', 'x')).toEqual([])
  })

  it('gives every block of one name, in the order of the file', () => {
    const lines = blockLines('locals {\n  a = 1\n}\nlocals {\n  b = 2\n}\n')
    expect(lines('locals')).toEqual([1, 4])
  })

  // Text that looks like the header of `resource "a" "x"` and is not one.
  it.each([
    ['a # comment', '# resource "a" "x" {\n# }\n'],
    ['a // comment', '// resource "a" "x" {}\n'],
    ['a block comment', '/*\nresource "a" "x" {\n}\n*/\n'],
    ['a block comment with no end of line', '/* resource "a" "x" {} */\n'],
    ['a string', 'output "o" {\n  value = "resource \\"a\\" \\"x\\" {}"\n}\n'],
    ['a heredoc', 'output "o" {\n  value = <<E\nresource "a" "x" {\n}\nE\n}\n'],
    [
      'an indented heredoc',
      'output "o" {\n  value = <<-E\n  resource "a" "x" {}\n  E\n}\n',
    ],
    ['another block', 'other {\n  resource "a" "x" {\n  }\n}\n'],
    // What could end the block, the string or the comment too early.
    [
      'a string after a brace in a string',
      'output "o" {\n  value = "}"\n  description = "resource"\n  resource "a" "x" {}\n}\n',
    ],
    ['a comment with a quote in it', '# it\'s "\n# resource "a" "x" {\n'],
    [
      'an interpolation in a heredoc',
      'output "o" {\n  value = <<E\n${join("}", [\n"E"])}\nresource "a" "x" {}\nE\n}\n',
    ],
  ])('does not take %s for the block', (_, above) => {
    const line = above.split('\n').length
    expect(blockLines(above)('resource', 'a', 'x')).toEqual([])
    expect(
      blockLines(`${above}resource "a" "x" {\n}\n`)('resource', 'a', 'x'),
    ).toEqual([line])
  })

  // Every form the official parser accepts for the same header.
  it.each([
    ['labels without quotes', 'resource a x {\n}'],
    ['one label with quotes', 'resource "a" x {\n}'],
    ['no spaces', 'resource"a""x"{\n}'],
    ['tabs and more spaces', '\t resource\t"a"  "x"\t {\n}'],
    ['a one-line block', 'resource "a" "x" { b = 1 }'],
    ['a comment before it', '/* b */ resource "a" "x" {\n}'],
    ['comments between', 'resource /* " { */ "a" /*\n*/ "x" /* b */ { # {\n}'],
    ['an escape in a label', 'resource "a" "\\u0078" {\n}'],
    ['a long escape in a label', 'resource "a" "\\U00000078" {\n}'],
    ['a byte order mark', '\uFEFFresource "a" "x" {\n}'],
    ['CRLF line ends', 'resource "a" "x" {\r\n}\r'],
  ])('finds a header with %s', (_, block) => {
    expect(blockLines(`${block}\n`)('resource', 'a', 'x')).toEqual([1])
    const below = block.startsWith('\uFEFF') ? block.slice(1) : block
    expect(
      blockLines(`other {\r\n}\r\n${below}\n`)('resource', 'a', 'x'),
    ).toEqual([3])
  })

  it.each([
    ['a\\\\U00000078', 'a\\U00000078'],
    ['a\\"b', 'a"b'],
    ['a\tb', 'a\tb'],
    ['a\\tb\\\\u0078', 'a\tb\\u0078'],
    ['$${a}%%{b}$', '${a}%{b}$'],
  ])('reads the label "%s" as the official parser does', (source, label) => {
    const [block] = readBlocks(`module "${source}" {\n}\n`).headers
    expect(block?.labels).toEqual([label])
  })

  it('counts the lines of a comment that ends on the header line', () => {
    const lines = blockLines('/*\n\n*/ resource "a" "x" {\n}\nlocals {}\n')
    expect(lines('resource', 'a', 'x')).toEqual([3])
    expect(lines('locals')).toEqual([5])
  })

  it('gives the column a header starts at', () => {
    const text = 'locals {}\n  locals {}\n/* a */ locals {}\n/*\n*/ locals {}\n'
    expect(readBlocks(text).headers.map((b) => b.column)).toEqual([0, 2, 8, 3])
  })

  it('reads names that are not ASCII', () => {
    expect(
      blockLines('resource "a" "é" {}\nresource a ñ-1 {}\n')(
        'resource',
        'a',
        'ñ-1',
      ),
    ).toEqual([2])
  })

  describe('arguments outside any block', () => {
    const found = (text: string) =>
      readBlocks(text).topLevelArguments.map((a) => [a.name, a.line, a.column])

    it.each([
      ['alone', 'resource = 1\n', 1, 0],
      ['after a block, indented', 'locals {\n}\n\n  resource = 1\n', 4, 2],
      ['with an object', 'resource = {\n  a = 1\n}\n', 1, 0],
      ['after a comment', '/*\n*/ resource = 1\n', 2, 3],
      ['with a comment inside', 'resource /* a\n */ = 1\n', 1, 0],
      ['with no spaces', 'resource=1\n', 1, 0],
      ['with tabs', '\tresource\t= 1\n', 1, 1],
      ['after a byte order mark', '\uFEFFresource = 1\n', 1, 1],
      ['last, with no line end', 'locals {}\nresource = 1', 2, 0],
    ])('finds one %s', (_, text, line, column) => {
      expect(found(text)).toEqual([['resource', line, column]])
    })

    it.each([
      ['in a block', 'module "m" {\n  resource = 1\n}\n'],
      ['in an object', 'a "b" {\n  c = {\n    resource = 1\n  }\n}\n'],
      ['in comments', '# resource = 1\n/*\nresource = 1\n*/\n'],
      ['in a heredoc', 'a {\n  b = <<E\nresource = 1\nE\n}\n'],
      ['in a string', 'a {\n  b = "\\nresource = 1"\n}\n'],
    ])('finds none %s', (_, text) => {
      expect(found(text)).toEqual([])
    })

    it('finds none where the file cannot be read whole', () => {
      expect(found('resource = 1\na {\n  b = <<É\nÉ\n}\n')).toEqual([])
    })
  })

  // `codeMask` does not read a heredoc whose marker is not ASCII. The headers
  // of such a file are a guess, and the result says so.
  it('looks for header lines in a file it cannot read whole', () => {
    const text =
      '# resource "a" "x" {\noutput "o" {\n  value = <<É\n{ "\nÉ\n}\nresource "a" "x" {\n}\n'
    expect(readBlocks(text).exact).toBe(false)
    expect(readBlocks(text.replaceAll('É', 'E')).exact).toBe(true)
    expect(blockLines(text)('output', 'o')).toEqual([2])
    expect(blockLines(text)('resource', 'a', 'x')).toEqual([7])
  })

  it('reads long lines in one pass', () => {
    const start = performance.now()
    for (const text of [
      `${'a'.repeat(200_000)} = {`,
      `${'a '.repeat(100_000)}= {`,
      `a ${'"" '.repeat(70_000)}= {`,
      `${'a""'.repeat(70_000)}= {`,
      `resource${' '.repeat(200_000)}"a {`,
      `${' '.repeat(200_000)}{`,
      '{'.repeat(200_000),
      'a '.repeat(50_000) + '{'.repeat(50_000),
      'resource "a" "x" {}\n'.repeat(10_000),
    ]) {
      readBlocks(text)
      // And in a file it cannot read whole.
      readBlocks(`${text}\na = <<É\n`)
    }
    expect(performance.now() - start).toBeLessThan(2_000)
  })
})

describe('lineFinder', () => {
  const lineOf = lineFinder(
    '\nlocals {\n}\nlocals {\n}\nresource "a" "x" {\n}\nresource "a" "x" {\n}\n',
  )

  it('gives the first block with that type and labels, or the nth', () => {
    expect(lineOf('resource', ['a', 'x'])).toBe(6)
    expect(lineOf('locals')).toBe(2)
    expect(lineOf('locals', [], 1)).toBe(4)
  })

  it('gives line 1 when there is no such block', () => {
    expect(lineOf('resource', ['a', 'y'])).toBe(1)
    expect(lineOf('locals', [], 2)).toBe(1)
  })
})
