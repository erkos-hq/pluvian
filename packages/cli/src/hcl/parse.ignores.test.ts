import { describe, it, expect } from 'vitest'
import { scanIgnores } from './parse'

describe('scanIgnores — #20 inline directives', () => {
  it('targets the next block-start line after the comment', () => {
    const text = `# pluvian:ignore
resource "aws_s3_bucket" "x" {
  bucket = "x"
}`
    expect(scanIgnores(text, 'main.tf')).toEqual([
      { file: 'main.tf', line: 2, reason: undefined },
    ])
  })

  it('targets a same-line trailing comment (block-start == comment line)', () => {
    const text = `resource "aws_s3_bucket" "x" { # pluvian:ignore
  bucket = "x"
}`
    expect(scanIgnores(text, 'main.tf')).toEqual([
      { file: 'main.tf', line: 1, reason: undefined },
    ])
  })

  it('captures the optional reason text', () => {
    const text = `# pluvian:ignore: intentionally public for a static site
resource "aws_s3_bucket" "pub" {}`
    expect(scanIgnores(text, 'main.tf')).toEqual([
      {
        file: 'main.tf',
        line: 2,
        reason: 'intentionally public for a static site',
      },
    ])
  })

  it('supports // line comments', () => {
    const text = `// pluvian:ignore
output "pw" { value = "x" }`
    expect(scanIgnores(text, 'main.tf')).toEqual([
      { file: 'main.tf', line: 2, reason: undefined },
    ])
  })

  it('handles multiple directives in one file', () => {
    const text = `# pluvian:ignore
resource "aws_s3_bucket" "a" {}

# pluvian:ignore: known gap
module "b" { source = "./m" }`
    const dirs = scanIgnores(text, 'main.tf')
    expect(dirs).toHaveLength(2)
    expect(dirs[0]?.line).toBe(2)
    expect(dirs[1]?.line).toBe(5)
    expect(dirs[1]?.reason).toBe('known gap')
  })

  it('skips a directive with no following block (no target)', () => {
    const text = `# pluvian:ignore
# just a comment, no block`
    expect(scanIgnores(text, 'main.tf')).toEqual([])
  })

  it('targets any top-level block type (data/output/variable/locals/terraform/provider)', () => {
    const text = `# pluvian:ignore
variable "pw" { default = "x" }

# pluvian:ignore
locals { x = 1 }

# pluvian:ignore
terraform { required_version = "1.0" }`
    const dirs = scanIgnores(text, 'main.tf')
    expect(dirs.map((d) => d.line)).toEqual([2, 5, 8])
  })

  // It stops there: going on, it would silence the resource below.
  it.each([
    'resource "aws_s3_bucket" "x"',
    'data "aws_ami" "x"',
    'output "x"',
    'variable "x"',
    'module "x"',
    'provider "aws"',
    'terraform',
    'locals',
  ])('a directive above `%s` is for that block', (header) => {
    const text = `# pluvian:ignore: x
${header} {}
resource "aws_security_group" "prod" {}`
    expect(scanIgnores(text, 'main.tf').map((d) => d.line)).toEqual([2])
  })

  it.each(['moved', 'import'])('a `%s` block is passed over', (type) => {
    const text = `# pluvian:ignore: x
${type} {
}
resource "aws_security_group" "prod" {}`
    expect(scanIgnores(text, 'main.tf').map((d) => d.line)).toEqual([4])
  })

  it('does not match non-pluvian comments', () => {
    const text = `# todo: fix later
resource "aws_s3_bucket" "x" {}`
    expect(scanIgnores(text, 'main.tf')).toEqual([])
  })

  it('does NOT match the token inside a string value (false-positive guard)', () => {
    // `description = "# pluvian:ignore"` is a string value, NOT a directive.
    // Without the ^\s* anchor, the unanchored regex would match this and
    // suppress the NEXT resource — a dangerous false suppression.
    const text = `resource "aws_s3_bucket" "a" {
  description = "# pluvian:ignore"
}

resource "aws_s3_bucket" "b" {
  bucket = "b"
}`
    expect(scanIgnores(text, 'main.tf')).toEqual([])
  })

  it('does NOT match the token inside a quoted value with a reason', () => {
    const text = `resource "aws_s3_bucket" "a" {
  value = "# pluvian:ignore: fake reason"
}`
    expect(scanIgnores(text, 'main.tf')).toEqual([])
  })

  it('captures a per-rule ID (stable author-chosen: no-public-ssh)', () => {
    const text = `# pluvian:ignore no-public-ssh: bastion host — SSH is intentional
resource "aws_security_group" "bastion" {}`
    const dirs = scanIgnores(text, 'main.tf')
    expect(dirs).toHaveLength(1)
    expect(dirs[0]?.ruleId).toBe('no-public-ssh')
    expect(dirs[0]?.reason).toBe('bastion host — SSH is intentional')
  })

  it('captures a per-rule ID (positional: rule-5)', () => {
    const text = `# pluvian:ignore rule-5: known exception
resource "aws_s3_bucket" "cdn" {}`
    const dirs = scanIgnores(text, 'main.tf')
    expect(dirs[0]?.ruleId).toBe('rule-5')
    expect(dirs[0]?.reason).toBe('known exception')
  })

  it('without a ruleId, ruleId is undefined (suppress all)', () => {
    const text = `# pluvian:ignore: suppress everything on this block
resource "aws_s3_bucket" "x" {}`
    const dirs = scanIgnores(text, 'main.tf')
    expect(dirs[0]?.ruleId).toBeUndefined()
    expect(dirs[0]?.reason).toBe('suppress everything on this block')
  })

  it('trailing comment with a per-rule ID', () => {
    const text = `resource "aws_s3_bucket" "x" { # pluvian:ignore no-public-ssh
  bucket = "x"
}`
    const dirs = scanIgnores(text, 'main.tf')
    expect(dirs[0]?.ruleId).toBe('no-public-ssh')
  })

  it('keeps every directive stacked above one block, each with its own rule', () => {
    const text = `# pluvian:ignore no-public-ssh: bastion host
# pluvian:ignore ownership-tags: tagged by the platform team
resource "aws_security_group" "bastion" {}`
    expect(
      scanIgnores(text, 'main.tf').map(({ line, ruleId, reason }) => ({
        line,
        ruleId,
        reason,
      })),
    ).toEqual([
      { line: 3, ruleId: 'no-public-ssh', reason: 'bastion host' },
      {
        line: 3,
        ruleId: 'ownership-tags',
        reason: 'tagged by the platform team',
      },
    ])
  })

  it('keeps a directive above the block and one trailing its first line', () => {
    const text = `# pluvian:ignore ownership-tags: tagged elsewhere
resource "aws_security_group" "b" { # pluvian:ignore no-public-ssh: bastion
}`
    expect(
      scanIgnores(text, 'main.tf').map(({ line, ruleId }) => [line, ruleId]),
    ).toEqual([
      [2, 'ownership-tags'],
      [2, 'no-public-ssh'],
    ])
  })

  // A directive reaches the next block however far away it is, so one left over
  // from a deleted block, or written inside the block before, reaches this one.
  // Only the first of those counts: leftovers must not add up.
  it.each([
    [
      'above commented-out blocks',
      `# pluvian:ignore rule-a: old bastion
# resource "aws_security_group" "old" {
# }

# pluvian:ignore: sandbox
# resource "aws_security_group" "sandbox" {
# }

resource "aws_security_group" "prod" {}`,
    ],
    [
      'above commented-out blocks, with no blank line',
      `# pluvian:ignore rule-a: old bastion
# resource "aws_security_group" "old" {
# }
# pluvian:ignore: sandbox
//locals {
//}
resource "aws_security_group" "prod" {}`,
    ],
    [
      'inside the block before',
      `resource "aws_security_group" "a" {
  # pluvian:ignore rule-a: x
  name = "a"
  # pluvian:ignore: y
}
resource "aws_security_group" "prod" {}`,
    ],
    [
      'in a block comment',
      `/*
# pluvian:ignore rule-a: x
# pluvian:ignore: y
*/
resource "aws_security_group" "prod" {}`,
    ],
  ])(
    'counts only the first directive that is not directly above: %s',
    (_n, t) => {
      expect(scanIgnores(t, 'main.tf').map((d) => d.ruleId)).toEqual(['rule-a'])
    },
  )

  it.each([
    '# OLD: resource "x" "y" {',
    '# resource aws_security_group old {',
    '# locals\n# {',
    '# check "health" {',
    '#   ingress {}',
    '# }',
    '//*/',
    '# */',
    '# */ x = 1',
    '',
    'x = 1',
  ])('what is not a plain comment keeps leftovers apart: "%s"', (code) => {
    const text = `# pluvian:ignore rule-a: x
${code}
# pluvian:ignore: y
${code}
resource "aws_security_group" "prod" {}`
    expect(scanIgnores(text, 'main.tf').map((d) => d.ruleId)).toEqual([
      'rule-a',
    ])
  })

  it('a directive that closes a block comment is not directly above', () => {
    const text = `/*
# pluvian:ignore rule-a: x
# pluvian:ignore: y */
resource "aws_security_group" "prod" {}`
    expect(scanIgnores(text, 'main.tf').map((d) => d.ruleId)).toEqual([
      'rule-a',
    ])
  })

  it('braces or a path in a reason do not keep directives apart', () => {
    const text = `# pluvian:ignore rule-a: see {ticket}
# pluvian:ignore rule-b: see modules/*/main.tf
resource "aws_security_group" "prod" {}`
    expect(scanIgnores(text, 'main.tf').map((d) => d.ruleId)).toEqual([
      'rule-a',
      'rule-b',
    ])
  })

  // Up to 2.5.0 a dotted id was no directive, so it never took the first place.
  it('a leftover for an unread module does not push out the next one', () => {
    const text = `# pluvian:ignore pluvian.module-following: removed module

# pluvian:ignore rule-a: reviewed

resource "aws_security_group" "prod" {}`
    expect(scanIgnores(text, 'main.tf').map((d) => d.ruleId)).toContain(
      'rule-a',
    )
  })

  it("still counts the block's own directives after a leftover one", () => {
    const text = `# pluvian:ignore rule-a: leftover

# pluvian:ignore rule-b: x
# resource limits are set by the platform team
// pluvian:ignore rule-c: y
resource "aws_security_group" "prod" { # pluvian:ignore rule-d: z
}`
    expect(scanIgnores(text, 'main.tf').map((d) => d.ruleId)).toEqual([
      'rule-a',
      'rule-b',
      'rule-c',
      'rule-d',
    ])
  })

  it("reads pluvian's own rule id, which has a dot", () => {
    const text = `# pluvian:ignore pluvian.module-following: reviewed in its own repo
module "net" { source = "git::https://example.com/net.git" }`
    expect(scanIgnores(text, 'main.tf')).toEqual([
      {
        file: 'main.tf',
        line: 2,
        ruleId: 'pluvian.module-following',
        reason: 'reviewed in its own repo',
      },
    ])
    const trailing = `module "net" { # pluvian:ignore pluvian.module-following: x
}`
    expect(scanIgnores(trailing, 'main.tf')[0]?.ruleId).toBe(
      'pluvian.module-following',
    )
  })

  it.each(['a.', '.a', 'a..b', 'a b'])(
    'a malformed rule id (%s) is no directive: it must not become "all rules"',
    (id) => {
      const text = `# pluvian:ignore ${id}: x\nresource "aws_s3_bucket" "x" {}`
      expect(scanIgnores(text, 'main.tf')).toEqual([])
    },
  )

  // A finding is on the real block's line, so a directive must reach that line.
  describe('a header that does not start its line', () => {
    const TEXT = `# pluvian:ignore rule-a: x
/* kept */ resource "aws_security_group" "first" { # pluvian:ignore rule-b: y
}
resource "aws_security_group" "second" {}`

    it('takes the directives above it and on it; the next block gets none', () => {
      expect(
        scanIgnores(TEXT, 'main.tf').map((d) => [d.line, d.ruleId]),
      ).toEqual([
        [2, 'rule-a'],
        [2, 'rule-b'],
      ])
    })

    it('also after the end of a longer comment', () => {
      const text = TEXT.replace('/* kept */', '/*\n kept */')
      expect(
        scanIgnores(text, 'main.tf').map((d) => [d.line, d.ruleId]),
      ).toEqual([
        [3, 'rule-a'],
        [3, 'rule-b'],
      ])
    })
  })

  // Text that only looks like a header still stops a directive, as before: one
  // left above a block in a comment must not go on to silence the next block.
  it('a directive above a block in a block comment does not reach the next one', () => {
    const text = `# pluvian:ignore: sandbox
/*
resource "aws_security_group" "old" {
}
*/
resource "aws_security_group" "prod" {}`
    expect(scanIgnores(text, 'main.tf').map((d) => d.line)).toEqual([3])
  })

  describe('one in a comment before a header, on its line', () => {
    const found = (text: string) =>
      scanIgnores(text, 'main.tf').map((d) => [d.line, d.ruleId])

    it.each([
      '/* # pluvian:ignore: old */ ',
      '/* "# pluvian:ignore: old" */ ',
      '/*\n# pluvian:ignore: old */ ',
    ])('counts for no block: %s', (before) => {
      const text = `${before}resource "aws_s3_bucket" "logs" {
}
resource "aws_security_group" "open" {}`
      expect(found(text)).toEqual([])
    })

    it('does not take the place of one for the block above', () => {
      const text = `# pluvian:ignore rule-a: for logs
/*
# pluvian:ignore: old */ resource "aws_s3_bucket" "logs" {
}
resource "aws_security_group" "open" {}`
      expect(found(text)).toEqual([[3, 'rule-a']])
    })

    it('does not widen the one at the end of the line to every rule', () => {
      const text = `/*
# pluvian:ignore: old */ resource "aws_security_group" "open" { # pluvian:ignore rule-a: x
}`
      expect(found(text)).toEqual([[2, 'rule-a']])
    })
  })

  // Where the headers are a guess (`readBlocks`), a directive could silence a
  // block it was not written for. The spaces are ones HCL trims and JavaScript
  // may not: nobody sees them in a review.
  it.each([
    ['a marker that is not ASCII', '<<É\nx\nÉ'],
    ['a no-break space after the end marker', '<<EOT\nx\nEOT\u00A0'],
    ['a line that is the marker and U+FEFF', '<<EOT\nEOT\uFEFF\nEOT'],
  ])('honors none in a file with %s', (_, heredoc) => {
    const text = (value: string): string => `# pluvian:ignore: x
resource "aws_s3_bucket" "logs" { # pluvian:ignore: y
}
output "o" {
  value = ${value}
}`
    expect(scanIgnores(text('<<EOT\nx\nEOT'), 'main.tf')).toHaveLength(2)
    expect(scanIgnores(text(heredoc), 'main.tf')).toEqual([])
  })

  // A directive is a comment. The same text in a value is the value: a
  // password could hide itself, an example in a heredoc the block below it.
  describe('text in a string or a heredoc is no directive', () => {
    const found = (text: string) =>
      scanIgnores(text, 'main.tf').map((d) => [d.line, d.ruleId, d.reason])

    it.each([
      ['a string', 'locals { password = "hunter2 # pluvian:ignore: x" }'],
      [
        'a string, with //',
        'locals { password = "hunter2 // pluvian:ignore: x" }',
      ],
      [
        'a string in a template',
        'locals { a = "${f("# pluvian:ignore: x")}" }',
      ],
      ['a heredoc', 'locals {\n  a = <<EOT\n# pluvian:ignore: x\nEOT\n}'],
      [
        'an indented heredoc',
        'locals {\n  a = <<-EOT\n  # pluvian:ignore: x\n  EOT\n}',
      ],
      [
        'a heredoc line with a comment in its template',
        'locals {\n  a = <<EOT\n# pluvian:ignore: ${1 /* c */}\nEOT\n}',
      ],
      [
        'a heredoc that shows a whole block',
        'locals {\n  a = <<EOT\n# pluvian:ignore: x\nresource "a" "b" { # pluvian:ignore: y\n}\nEOT\n}',
      ],
    ])('%s', (_, block) => {
      const text = `${block}\nresource "aws_security_group" "prod" {}`
      expect(found(text)).toEqual([])
    })

    it('a real one after such a string still counts', () => {
      const text =
        'locals { a = "# pluvian:ignore: x" } # pluvian:ignore rule-a: y'
      expect(found(text)).toEqual([[1, 'rule-a', 'y']])
    })

    it('a real one after such a heredoc still counts', () => {
      const text =
        'locals {\n  a = <<EOT\n# pluvian:ignore rule-a: x\nEOT\n}\n# pluvian:ignore rule-b: y\n\nlocals {\n}'
      expect(found(text)).toEqual([[8, 'rule-b', 'y']])
    })

    it('a real one in an expression counts, as any in a block', () => {
      const text =
        'locals {\n  a = "${\n  # pluvian:ignore: x\n  1}"\n}\nlocals {\n}'
      expect(found(text)).toEqual([[6, undefined, 'x']])
    })

    it('with CRLF line ends', () => {
      const text =
        'locals { # pluvian:ignore\r\n}\r\n# pluvian:ignore rule-a\r\nlocals { a = "# pluvian:ignore: x" }\r\n'
      expect(found(text)).toEqual([
        [1, undefined, undefined],
        [4, 'rule-a', undefined],
      ])
    })
  })
})
