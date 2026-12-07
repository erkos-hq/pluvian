variable "env" {
  type    = string
  default = "prd"
}

variable "rules" {
  type = map(object({ port = number, cidr = string }))
}

resource "aws_vpc_security_group_ingress_rule" "r" {
  for_each          = var.rules
  security_group_id = "sg-0123456789abcdef0"
  from_port         = each.value.port
  to_port           = each.value.port
  ip_protocol       = "tcp"
  cidr_ipv4         = each.value.cidr
}
