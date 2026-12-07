variable "password" {}

resource "aws_db_instance" "d" {
  instance_class = "db.t3.micro"
  password       = var.password
}
