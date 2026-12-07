variable "c" { type = bool }
variable "pw" { type = string }

locals { fb = "Iter-S3cret" }

# This module's own collection: each element is its text, read here.
module "own" {
  source   = "../db"
  for_each = { a = var.c ? local.fb : var.pw }
  password = var.c ? each.value : var.pw
}
