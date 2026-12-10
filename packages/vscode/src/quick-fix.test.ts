import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { ignorable, ignoreEdit } from './codeactions'
import { mapReport, type FindingItem } from './diagnostics'
import { runCheck } from './engine-bridge'

// The Quick Fix writes a comment and the engine reads it. Each side can be
// right alone and still not fit the other, so this runs both: apply the fix,
// check again, and the finding must be gone.
const SPEC = `import { rule, Acl, AwsAttribute, AwsResource, Port } from '@erkos/pluvian'
export const spec = [
  rule().id('no-public-ssh').resource(AwsResource.SecurityGroup)
    .denyIngress(Port.SSH).message('SSH is open'),
  rule().id('described').resource(AwsResource.SecurityGroup)
    .mustBeSet('description').message('No description'),
  rule().id('encrypted').resource(AwsResource.DbInstance)
    .mustBeTrue(AwsAttribute.StorageEncrypted).message('Not encrypted'),
  rule().id('no-public-acl').resource(AwsResource.S3Bucket)
    .denyAcl(Acl.PublicRead).message('Public bucket'),
]
`
// Two blocks have copies above them, commented out both ways or in a heredoc:
// the finding must be on the real one, or the comment lands on a copy.
const MAIN = `# resource "aws_security_group" "bastion" {
# }
/*
resource "aws_security_group" "bastion" {
}
*/
/* kept */ resource "aws_security_group" "bastion" {
  name = "bastion"
  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

variable "encrypted" {}

output "example" {
  value = <<EOT
resource "aws_db_instance" "db" {
}
EOT
}

resource aws_db_instance db {
  storage_encrypted = var.encrypted
}

module "remote" {
  source = "git::https://example.com/net.git"
}

module "local" {
  source = "./bucket"
}

resource "acme_unknown" "x" {}
`
const MODULE = `resource "aws_s3_bucket" "public" {
  acl = "public-read"
}
`

describe('the ignore Quick Fix, read back by the engine', () => {
  let root: string
  const findings = async (): Promise<FindingItem[]> => {
    const outcome = await runCheck(root)
    if (!outcome.ok) throw new Error(JSON.stringify(outcome.error))
    return mapReport(outcome.report, {
      showCouldNotEvaluate: true,
      showUngoverned: true,
    }).items
  }
  // What the editor offers: a diagnostic carries the rule id as its `code`.
  const offered = (items: FindingItem[]) =>
    ignorable(items.map((item) => ({ code: item.ruleId, item })))
  const apply = ({ file, line, ruleId }: FindingItem): void => {
    const target = path.join(root, ...file.split('/'))
    const lines = fs.readFileSync(target, 'utf8').split('\n')
    const edit = ignoreEdit(lines, line, ruleId, 'accepted')
    lines.splice(edit.insertBeforeLine - 1, 0, edit.text)
    fs.writeFileSync(target, lines.join('\n'))
  }
  const ids = (items: FindingItem[]) => items.map((i) => i.ruleId).sort()

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'pluvian-fix-'))
    const files = {
      'pluvian.json': JSON.stringify({
        spec: '.pluvian/spec.ts',
        terraform: 'terraform',
      }),
      '.pluvian/spec.ts': SPEC,
      'terraform/main.tf': MAIN,
      'terraform/bucket/main.tf': MODULE,
    }
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
      fs.writeFileSync(path.join(root, name), text)
    }
  })
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

  it('removes the finding it was used on, and only that one, until none is left', async () => {
    let left = await findings()
    expect(ids(left)).toEqual([
      'described', // two violations on one block
      'encrypted', // could not evaluate
      'no-public-acl', // in a module file
      'no-public-ssh',
      'pluvian.module-following', // a module that was not read
      'pluvian.ungoverned',
    ])
    for (let next = offered(left)[0]; next; next = offered(left)[0]) {
      const { ruleId, diagnostic } = next
      apply(diagnostic.item)
      const now = await findings()
      expect(ids(now)).toEqual(ids(left.filter((i) => i.ruleId !== ruleId)))
      left = now
    }
    expect(ids(left)).toEqual(['pluvian.ungoverned'])
  })

  it('is offered once per rule, and not on a diagnostic without one', () => {
    const codes = ['a', undefined, 'b', 7, '', 'a', 'pluvian.ungoverned']
    expect(
      ignorable(codes.map((code, n) => ({ code, n }))).map(
        ({ ruleId, diagnostic }) => [ruleId, diagnostic.n],
      ),
    ).toEqual([
      ['a', 0],
      ['b', 2],
    ])
  })
})
