variable "group" {
  type = string
}

resource "aws_db_instance" "this" {
  db_subnet_group_name = var.group
}
