# Open: all traffic, and the ports of such a rule are 0 to 0.
resource "aws_security_group" "open" {
  ingress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

variable "anyone" {
  default = ["::/0"]
}

# Open: AWS ignores the ports here.
resource "aws_security_group_rule" "open" {
  type              = "ingress"
  from_port         = 443
  to_port           = 443
  protocol          = "all"
  ipv6_cidr_blocks  = var.anyone
  security_group_id = aws_security_group.open.id
}

# Open: no ports are written for all traffic.
resource "aws_vpc_security_group_ingress_rule" "open" {
  security_group_id = aws_security_group.open.id
  ip_protocol       = "-1"
  cidr_ipv4         = "0.0.0.0/0"
}

# Closed: all traffic, but from the network itself. Going out is no ingress.
resource "aws_security_group" "closed" {
  ingress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["10.0.0.0/8"]
    self        = true
  }
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

# Open: the `deny` comes too late.
resource "aws_network_acl" "open" {
  vpc_id = "vpc-1"
  ingress {
    rule_no    = 100
    action     = "allow"
    protocol   = -1
    from_port  = 0
    to_port    = 0
    cidr_block = "0.0.0.0/0"
  }
  ingress {
    rule_no    = 200
    action     = "deny"
    protocol   = "tcp"
    from_port  = 22
    to_port    = 22
    cidr_block = "0.0.0.0/0"
  }
}

# Closed: both ports are denied before everything is allowed.
resource "aws_network_acl" "closed" {
  vpc_id = "vpc-1"
  dynamic "ingress" {
    for_each = [22, 3389]
    content {
      rule_no    = ingress.value
      action     = "deny"
      protocol   = "tcp"
      from_port  = ingress.value
      to_port    = ingress.value
      cidr_block = "0.0.0.0/0"
    }
  }
  ingress {
    rule_no    = 5000
    action     = "allow"
    protocol   = "-1"
    from_port  = 0
    to_port    = 0
    cidr_block = "0.0.0.0/0"
  }
}
