# The module's own typed default: Terraform reads the number 4333333333333333.
variable "pin" {
  type    = number
  default = "4333333333333333"
}

resource "aws_db_instance" "m" {
  instance_class = "db.t3.micro"
  password       = var.pin == "4333333333333333" ? null : "hunter2"
}
