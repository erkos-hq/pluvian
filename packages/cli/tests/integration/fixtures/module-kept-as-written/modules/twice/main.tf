# Terraform converts the number to text here, then passes the text on.
variable "x" {
  type = string
}

module "inner" {
  source = "../text"
  x      = var.x
}
