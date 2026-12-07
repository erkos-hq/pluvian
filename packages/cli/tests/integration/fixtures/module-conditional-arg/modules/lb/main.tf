variable "sgs" {}

resource "aws_lb" "web" {
  security_groups = var.sgs
}
