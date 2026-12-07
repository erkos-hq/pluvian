variable "password" {}

# Not the caller's `local.ref`.
locals {
  ref = "S3cret"
}

resource "aws_db_instance" "d" {
  instance_class = "db.t3.micro"
  password       = var.password
}
