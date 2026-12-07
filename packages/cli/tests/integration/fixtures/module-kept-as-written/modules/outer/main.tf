variable "pin" {}

module "inner" {
  source = "../num"
  pin    = var.pin
}
