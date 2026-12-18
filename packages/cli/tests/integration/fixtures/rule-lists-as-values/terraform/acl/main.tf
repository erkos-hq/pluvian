variable "entries" {}

resource "aws_network_acl" "this" {
  vpc_id  = "vpc-1"
  ingress = var.entries
}
