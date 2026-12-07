resource "aws_security_group" "web" {}
resource "aws_security_group" "a" {}

resource "aws_lb" "pub" {
  internal        = false
  security_groups = [aws_security_group.web.id]
}

# The function's `dynamic` content is built from this list: the caller's
# `web`, which the public load balancer also uses.
module "fn" {
  source = "../modules/fn"
  sgs    = [aws_security_group.web.id]
}

# Passes the caller's `a`; the module writes its own `a` in its own lists.
module "db" {
  source = "../modules/db"
  sg     = aws_security_group.a.id
}

# Unencrypted. The module encrypts a bucket of the same address — its own.
resource "aws_s3_bucket" "a" {}

module "enc" {
  source = "../modules/enc"
  other  = aws_s3_bucket.a.id
}
