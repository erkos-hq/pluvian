# Terraform converts the number to text here — "5", not "+5" — then passes
# the text on.
variable "x" {
  type = string
}

module "inner" {
  source = "../text_plus"
  x      = var.x
}
