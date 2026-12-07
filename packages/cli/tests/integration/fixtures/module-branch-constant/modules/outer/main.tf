variable "password" {}

module "inner" {
  source   = "../db"
  password = var.password
}
