# The object type converts each attribute to its own type: `a` holds the
# number 22, `b` the text "22". A module whose variable has no type receives
# the converted value, and its `==` converts neither side.
variable "obj" {
  type    = object({ a = number, b = string })
  default = { a = "22", b = 22 }
}

# Encrypted only where the port is the number 22: `num[a]` passes, `num[b]`
# is a violation.
module "num" {
  source   = "../modules/num"
  for_each = var.obj
  name     = each.key
  port     = each.value
}

# Encrypted only where the port is the text "22": `text[a]` is a violation,
# `text[b]` passes.
module "text" {
  source   = "../modules/text"
  for_each = var.obj
  name     = each.key
  port     = each.value
}
