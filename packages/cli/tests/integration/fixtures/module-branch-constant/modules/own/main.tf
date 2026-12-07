variable "password" {}

locals {
  default_password = "changeme"
}

resource "aws_db_instance" "d" {
  instance_class = "db.t3.micro"
  password       = var.password != "" ? var.password : local.default_password
}
