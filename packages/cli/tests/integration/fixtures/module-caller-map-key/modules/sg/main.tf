variable "admin_port" {
  type    = number
  default = 8022
}
variable "rules" { type = map(string) }
resource "aws_vpc_security_group_ingress_rule" "r" {
  for_each          = var.rules
  security_group_id = "sg-1"
  ip_protocol       = "tcp"
  from_port         = each.key
  to_port           = each.key
  cidr_ipv4         = each.value
}
