# Open to every IPv6 address, closed to every IPv4 one.
resource "aws_security_group" "open" {
  ingress {
    from_port        = 22
    to_port          = 22
    protocol         = "tcp"
    cidr_blocks      = ["10.0.0.0/8"]
    ipv6_cidr_blocks = ["::/0"]
  }

  egress {
    from_port        = 5432
    to_port          = 5432
    protocol         = "tcp"
    ipv6_cidr_blocks = ["::/0"]
  }
}

# The network of the company only; `null` is "not set".
resource "aws_security_group" "closed" {
  ingress {
    from_port        = 22
    to_port          = 22
    protocol         = "tcp"
    cidr_blocks      = null
    ipv6_cidr_blocks = ["2001:db8::/32"]
  }
}

module "from_the_call" {
  source  = "../module"
  sources = ["::/0"]
}

module "empty" {
  source = "../module"
}
