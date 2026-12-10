# The examples of docs/user/tutorial.md §8 and
# docs/user/how-to/handle-exceptions.md, as those pages print them. When an
# expectation in check.test.ts changes, change those pages with it.

# Controls, no directive: the rules do fire on these shapes.
resource "aws_security_group" "control_sg" {
  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_s3_bucket" "control_bucket" {
  bucket = "my-public-cdn"
  acl    = "public-read"
}

resource "aws_db_instance" "control_db" {
  storage_encrypted = false
}

# Tutorial §8 and "The principle": own line, directly above. Suppressed.
# pluvian:ignore: bastion host — public SSH is intentional (key-only, session-logged)
resource "aws_security_group" "bastion" {
  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

# "Syntax": at the end of the block's first line (the page calls it bastion).
# Suppressed.
resource "aws_security_group" "bastion_trailing" { # pluvian:ignore: bastion host — public SSH is intentional
  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

# "Suppress all findings on a block". Suppressed.
# pluvian:ignore: public CDN bucket — public access is the product, not a misconfig
resource "aws_s3_bucket" "public_cdn" {
  bucket = "my-public-cdn"
  acl    = "public-read"
}

# "Suppress one specific rule only": the named rule goes, required-tags stays.
# pluvian:ignore require-storage-encryption: legacy DB — encryption migration tracked in INFRA-482
resource "aws_db_instance" "legacy" {
  storage_encrypted = false
}

# "Not inside the block": a directive inside a block covers the NEXT block, so
# in_block stays flagged and next (no directive of its own) is silenced.
resource "aws_security_group" "in_block" {
  # pluvian:ignore: written inside the block
  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_security_group" "next" {
  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

# "Suppress several specific rules": two directives stacked above one block,
# each for its own rule. Suppressed.
# pluvian:ignore require-storage-encryption: legacy DB — encryption migration tracked in INFRA-482
# pluvian:ignore required-tags: tags come from the CMDB until the migration
resource "aws_db_instance" "stacked" {
  storage_encrypted = false
}
