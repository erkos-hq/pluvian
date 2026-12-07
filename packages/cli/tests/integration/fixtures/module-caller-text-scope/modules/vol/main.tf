variable "env" {
  type    = string
  default = "prd"
}

variable "encrypt" { type = bool }

resource "aws_ebs_volume" "v" {
  availability_zone = "us-east-1a"
  size              = 10
  encrypted         = var.encrypt ? true : false
}
