variable "pw" {}
variable "c" {}
variable "use_random" {}

locals {
  fallback = "S3cret"
  chosen   = var.c ? local.fallback : var.pw
  ref      = var.pw
}

resource "random_password" "p" {
  length = 16
}

# A branch names a value written here: Terraform may pass "S3cret" — each is
# could-not-evaluate.
module "local" {
  source   = "../modules/db"
  password = var.pw != "" ? var.pw : local.fallback
}

module "random" {
  source   = "../modules/db"
  password = var.use_random ? random_password.p.result : local.fallback
}

module "each" {
  source   = "../modules/db"
  for_each = { a = "S3cret" }
  password = var.c ? each.value : var.pw
}

module "alias" {
  source   = "../modules/db"
  password = local.chosen
}

module "nested" {
  source   = "../modules/outer"
  password = var.c ? local.fallback : var.pw
}

# The module's own conditional names its own local.
module "own" {
  source   = "../modules/own"
  password = var.pw
}

# The module's own text that reads the same as the call's is its own: its
# `d` is could-not-evaluate, its `own` (its own references) a pass.
module "same" {
  source   = "../modules/same"
  password = var.c ? local.fallback : var.pw
  c        = var.c
  pw       = var.pw
  other    = var.pw
}

# References only: a pass — also where a module has a local of the same name
# holding a constant (the call's references are the caller's).
module "ref" {
  source   = "../modules/db"
  password = var.c ? var.pw : random_password.p.result
}

module "shadow" {
  source   = "../modules/shadow"
  password = var.c ? local.ref : var.pw
}

module "shadow_outer" {
  source   = "../modules/shadow_outer"
  password = var.c ? local.ref : var.pw
}
