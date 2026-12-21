variable "subnet_id" {
  type = string
}

resource "aws_instance" "web" {
  subnet_id = var.subnet_id
}
