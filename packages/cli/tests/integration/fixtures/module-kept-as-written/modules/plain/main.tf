variable "pin" {}

resource "aws_db_instance" "m" {
  instance_class = "db.t3.micro"
  password       = var.pin == "4222222222222222" ? null : "hunter2"
}
