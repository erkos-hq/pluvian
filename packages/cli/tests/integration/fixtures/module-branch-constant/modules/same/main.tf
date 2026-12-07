variable "password" {}
variable "c" {}
variable "pw" {}
variable "other" {}

locals {
  fallback = var.other
}

resource "aws_db_instance" "d" {
  instance_class = "db.t3.micro"
  password       = var.password
}

resource "aws_db_instance" "own" {
  instance_class = "db.t3.micro"
  password       = var.c ? local.fallback : var.pw
}
