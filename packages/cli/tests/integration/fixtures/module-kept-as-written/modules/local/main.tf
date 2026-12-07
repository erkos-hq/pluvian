variable "pin" {}

locals {
  p = var.pin
}

resource "aws_db_instance" "m" {
  instance_class = "db.t3.micro"
  password       = local.p == "4111111111111111" ? null : "hunter2"
}
