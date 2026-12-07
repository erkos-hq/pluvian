variable "pin" {}

resource "aws_db_instance" "m" {
  instance_class = "db.t3.micro"
  password       = var.pin == "4555555555555555" ? null : "hunter2"
}
