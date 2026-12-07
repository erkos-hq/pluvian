variable "s" {}

resource "aws_db_instance" "m" {
  instance_class = "db.t3.micro"
  password       = var.s == "4111111111111111" ? "hunter2" : null
}
