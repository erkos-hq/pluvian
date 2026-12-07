variable "env" {
  type = string
}

variable "acct" {
  type = string
}

variable "db_password" {
  type      = string
  sensitive = true
}

variable "c" {
  type = bool
}

variable "stage" {
  type    = string
  default = "prod"
}

resource "aws_iam_user" "u1" {
  name = "u1"
}

resource "aws_iam_user" "u2" {
  name = "u2"
}

# Never passed anywhere — but `local.user` reaches the module as an unknown
# (only text that may be a constant is passed on as its text), so the policy
# may name any user: could-not-evaluate, as before.
resource "aws_iam_user" "u3" {
  name = "u3"
}

locals {
  # hcl2json writes this as a %{if} directive: every outcome is text written
  # here — hardcoded, whichever the condition picks.
  hard = "${var.env == "prod" ? "Prod" : "Dev"}Pass!2024"
  # One outcome is written here, the other is a reference: it may be the
  # constant, unknown whether.
  maybe = var.acct != "" ? "SuperSecret123" : var.db_password
  # The same, two names away.
  maybe_alias = local.maybe
  # A reference: what a module should get.
  ref = var.db_password
  # One of the caller's users, unknown which.
  user = var.c ? aws_iam_user.u1.name : aws_iam_user.u2.name
}

module "hard" {
  source = "../modules/db"
  pw     = local.hard
  user   = "nobody"
}

module "maybe" {
  source = "../modules/db"
  pw     = local.maybe
  user   = "nobody"
}

module "alias" {
  source = "../modules/db"
  pw     = local.maybe_alias
  user   = "nobody"
}

module "ref" {
  source = "../modules/db"
  pw     = local.ref
  user   = local.user
}

# Two keys that evaluate alike ("prod"): one instance whose value is one of
# two constants, unknown which (7c security gate round 24, F3).
module "dup" {
  source   = "../modules/db"
  for_each = { "${var.stage}" = "S3cretA", prod = "S3cretB" }
  pw       = each.value
  user     = "nobody"
}

module "dupfield" {
  source   = "../modules/db"
  for_each = { "${var.stage}" = { pw = "S3cretA" }, prod = { pw = "S3cretB" } }
  pw       = each.value.pw
  user     = "nobody"
}
