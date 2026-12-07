# 7c gates round 19: a list a function builds keeps an item as written
# (`${var.admin_cidr}`); bound into the module as escaped text, it read
# as the text, not the CIDR, and SSH open to the world passed.
variable "admin_cidr" {
  default = "0.0.0.0/0"
}

locals {
  cidrs = [var.admin_cidr]
  open  = ["0.0.0.0/0"]
}

module "concat" {
  source = "../modules/sg"
  cidrs  = concat(local.cidrs, [])
}

module "toset" {
  source = "../modules/sg"
  cidrs  = toset(local.cidrs)
}

module "flatten" {
  source = "../modules/sg"
  cidrs  = flatten([local.cidrs])
}

# A list of text alone is that list: SSH open to the world is flagged.
module "plain" {
  source = "../modules/sg"
  cidrs  = concat(local.open, [])
}
