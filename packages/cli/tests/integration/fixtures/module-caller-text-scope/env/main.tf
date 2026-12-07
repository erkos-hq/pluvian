variable "c" { type = bool }
variable "env" { type = string }

resource "aws_iam_user" "a" { name = "a" }
resource "aws_iam_user" "b" { name = "b" }

# Each argument holds text that does not settle here: its `var.c` and
# `var.env` are this file's, unknown. Each module declares a `c` / `env` of
# its own whose default picks the safe branch — never the one to read.

# Read through the element of the module resource's own `for_each`.
module "pol" {
  source   = "../modules/pol"
  policies = { p = { user = var.c ? aws_iam_user.a.name : aws_iam_user.b.name } }
}

module "rule" {
  source = "../modules/rule"
  rules  = { ssh = { port = 22, cidr = var.env == "prd" ? "10.0.0.0/8" : "0.0.0.0/0" } }
}

# Read through `dynamic` content.
module "dyn" {
  source = "../modules/dyn"
  rules  = [{ port = 22, cidr = var.env == "prd" ? "10.0.0.0/8" : "0.0.0.0/0" }]
}

# Read as the condition of the module's own conditional.
module "vol" {
  source  = "../modules/vol"
  encrypt = var.env == "prd"
}

# Read as tags: `var.base` here is unknown, so `owner` may be missing.
variable "base" { type = map(string) }

module "tag" {
  source = "../modules/tag"
  tags   = merge(var.base, { team = "web" })
}
