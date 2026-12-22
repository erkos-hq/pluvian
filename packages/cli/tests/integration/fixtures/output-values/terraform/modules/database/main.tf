variable "given" {}

resource "aws_db_instance" "this" {
  password = "from a file that is not here"
}

locals {
  own = aws_db_instance.this.password
}

output "given" {
  value = var.given
}
output "in_a_list" {
  value = [var.given]
}
