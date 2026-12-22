# The module shows what it is given, and has locals with the names of these.
module "given_a_password" {
  source = "./modules/database"
  given  = aws_db_instance.main[0].password
}

module "given_another_value" {
  source = "./modules/database"
  given  = try(local.own, "none")
}

locals {
  own = var.region
}

variable "region" {}
