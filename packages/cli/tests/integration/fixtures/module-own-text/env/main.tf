variable "c" { type = bool }

variable "pw" {
  type      = string
  sensitive = true
}

resource "random_password" "r" { length = 24 }

locals {
  fb  = random_password.r.result
  lit = "S3cret"
}

# The module's own call reads the same as this one: its own all the same.
module "outer" {
  source = "../modules/outer"
  x      = var.c ? local.fb : var.pw
}

# Collections whose elements are this file's text: read here, never in the
# module that iterates them.
module "items" {
  source  = "../modules/items"
  d       = var.c
  items   = { a = var.c ? local.fb : var.pw }
  secrets = { a = var.c ? local.lit : var.pw }
}

# Iterated: the module's own nested call iterates its own collection.
module "iter" {
  source   = "../modules/iter"
  for_each = toset(["x"])
  c        = var.c
  pw       = var.pw
}
