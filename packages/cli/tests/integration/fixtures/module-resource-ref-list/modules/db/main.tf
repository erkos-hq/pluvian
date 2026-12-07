variable "sgs" {}

resource "aws_db_instance" "db" {
  identifier             = "db"
  vpc_security_group_ids = var.sgs
}
