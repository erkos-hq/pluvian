# Each typed variable holds a value its declared type converts, which pluvian
# keeps as written: Terraform reads `pin` as the number 4111111111111111 and
# `s` as the text "4111111111111111". A module whose variable has no type
# receives the converted value, and its `==` converts neither side.
variable "pin" {
  type    = number
  default = "4111111111111111"
}

variable "s" {
  type    = string
  default = 4111111111111111
}

variable "pins" {
  type    = map(number)
  default = { k = "4555555555555555" }
}

variable "strs" {
  type    = list(string)
  default = [4111111111111111]
}

variable "plus" {
  type    = number
  default = "+5"
}

variable "objs" {
  type = map(object({ s = string, n = number }))
  default = {
    k = { s = 4111111111111111, n = "+5" }
  }
}

locals {
  strs = [var.s]
}

# No declared type converted these: their text compares as text.
variable "plain" {
  default = "4222222222222222"
}

variable "same" {
  default = "4111111111111111"
}

variable "db_password" {}

variable "flag" {
  default = true
}

variable "port" {
  default = 22
}

variable "name" {
  default = "web"
}

# Each of these picks its "hunter2" branch in Terraform: a violation.
module "num" {
  source = "../modules/num"
  pin    = var.pin
}

module "str" {
  source = "../modules/str"
  s      = var.s
}

module "each" {
  source   = "../modules/elem"
  for_each = var.pins
  pin      = each.value
}

module "local" {
  source = "../modules/local"
  pin    = var.pin
}

module "nested" {
  source = "../modules/outer"
  pin    = var.pin
}

# The module converts the value itself: its own default, or the text passed.
module "own" {
  source = "../modules/own"
}

module "typed" {
  source = "../modules/typed"
  pin    = "4444444444444444"
}

# The number's text is never empty, whatever pluvian cannot write of it.
module "neq" {
  source   = "../modules/neq"
  acct     = var.s
  password = var.db_password
}

# Each of these picks "hunter2" too. pluvian cannot write the text Terraform
# compares, so it cannot tell which branch: one writes the password, a
# violation. An element of `toset(...)` over a typed list carries that
# list's conversion, and so does one of a `for_each` pluvian reads only in
# part, or a local holding one; a field of a typed object, either way
# round. `twice` converts the number "+5" to the text "5", which pluvian
# writes, then passes it on.
module "set" {
  source   = "../modules/str"
  for_each = toset(var.strs)
  s        = each.value
}

module "mixed" {
  source   = "../modules/str"
  for_each = toset(concat(var.strs, []))
  s        = each.value
}

module "local_set" {
  source   = "../modules/str"
  for_each = toset(local.strs)
  s        = each.value
}

module "field" {
  source   = "../modules/str"
  for_each = var.objs
  s        = each.value.s
}

module "field_num" {
  source   = "../modules/numtext"
  for_each = var.objs
  n        = each.value.n
}

# A conditional has one type: beside text, the number 22 is the text "22".
# Beside a value of no known type it may be either.
module "cond_text" {
  source = "../modules/text22"
  x      = var.flag ? "${var.port}" : "${var.name}"
}

module "cond_unknown" {
  source = "../modules/text22"
  x      = var.flag ? 22 : var.db_password
}

module "twice" {
  source = "../modules/twice"
  x      = var.plus
}

# These pick `null`: a pass. `same` holds the text a typed variable
# converted, but no type converted it.
module "plain" {
  source = "../modules/plain"
  pin    = var.plain
}

module "same" {
  source = "../modules/num"
  pin    = var.same
}

# The element is the text "4111111111111111": no number equals it.
module "settext" {
  source   = "../modules/strnum"
  for_each = toset(var.strs)
  s        = each.value
}

module "twice_plus" {
  source = "../modules/twice_plus"
  x      = var.plus
}

module "samenum" {
  source = "../modules/samenum"
  pin    = var.pin
}
