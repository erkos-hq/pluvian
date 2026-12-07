variable "password" {}

# Not the caller's `local.ref`.
locals {
  ref = "S3cret"
}

module "inner" {
  source   = "../db"
  password = var.password
}
