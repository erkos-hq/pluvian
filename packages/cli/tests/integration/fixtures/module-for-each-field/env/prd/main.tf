# Characterization (doc 08): a module `for_each` over a MAP OF OBJECTS threads a
# FIELD of the element into the module — `each.value.cidr`, not just a sole
# `each.value`. The good key passes, the bad key violates.

module "db" {
  source   = "../../modules/rds"
  for_each = {
    good = { cidr = "10.0.0.0/8" }
    bad  = { cidr = "0.0.0.0/0" }
  }
  cidr = each.value.cidr
}
