variable "x" { type = string }

variable "c" {
  type    = bool
  default = true
}

variable "pw" {
  type    = string
  default = null
}

locals { fb = "Outer-S3cret" }

# The same text as the call's: this module's `var.c` and `local.fb` choose.
module "inner" {
  source   = "../db"
  password = var.c ? local.fb : var.pw
}
