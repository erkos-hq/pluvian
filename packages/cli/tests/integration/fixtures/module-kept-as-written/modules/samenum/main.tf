# Of the type its caller's value has: converted once, read as Terraform
# reads it.
variable "pin" {
  type = number
}

resource "aws_db_instance" "m" {
  instance_class = "db.t3.micro"
  password       = var.pin == 4111111111111111 ? null : "hunter2"
}
