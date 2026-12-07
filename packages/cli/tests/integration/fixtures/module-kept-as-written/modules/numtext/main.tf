variable "n" {}

resource "aws_db_instance" "m" {
  instance_class = "db.t3.micro"
  password       = var.n == 5 ? "hunter2" : null
}
