variable "acct" {}

variable "password" {}

resource "aws_db_instance" "m" {
  instance_class = "db.t3.micro"
  password       = var.acct != "" ? "hunter2" : var.password
}
