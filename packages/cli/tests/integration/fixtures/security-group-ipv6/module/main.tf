variable "sources" {
  type    = list(string)
  default = []
}

resource "aws_security_group" "this" {
  dynamic "ingress" {
    for_each = [22]
    content {
      from_port        = ingress.value
      to_port          = ingress.value
      protocol         = "tcp"
      ipv6_cidr_blocks = var.sources
    }
  }
}
