variable "port" {}
variable "name" {}

resource "aws_db_instance" "d" {
  identifier        = var.name
  storage_encrypted = var.port == "22" ? true : false
}
