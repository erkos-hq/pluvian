variable "items" {}
variable "secrets" {}
variable "d" { type = bool }

variable "e" {
  type    = bool
  default = true
}

variable "c" {
  type    = bool
  default = true
}

variable "pw" {
  type    = string
  default = null
}

locals { fb = "Items-S3cret" }

# Each element is the caller's conditional over its random password: not
# this module's `var.c` and `local.fb`, which would choose a constant.
module "picked" {
  source   = "../db"
  for_each = var.items
  password = var.e ? each.value : null
}

# The caller's conditional may be its local "S3cret".
module "held" {
  source   = "../db"
  for_each = var.secrets
  password = var.d ? each.value : null
}
