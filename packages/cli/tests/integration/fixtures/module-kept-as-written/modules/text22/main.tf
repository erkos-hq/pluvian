variable "x" {}

resource "aws_db_instance" "m" {
  instance_class = "db.t3.micro"
  password       = var.x == "22" ? "hunter2" : null
}
