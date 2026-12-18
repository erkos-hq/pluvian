# Every resource here opens SSH to a wide source: one that holds more public
# addresses than a /8 of IPv4, or a /16 of IPv6. Only the network ACL names
# `0.0.0.0/0`, and an entry before it denies one half of that.

resource "aws_security_group" "halves" {
  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/1", "128.0.0.0/1"]
  }
}

resource "aws_security_group" "ipv6" {
  ingress {
    from_port        = 22
    to_port          = 22
    protocol         = "tcp"
    ipv6_cidr_blocks = ["2000::/3"]
  }
}

resource "aws_security_group" "out" {
  egress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["8.0.0.0/5"]
  }
}

resource "aws_vpc_security_group_ingress_rule" "half" {
  security_group_id = aws_security_group.halves.id
  from_port         = 22
  to_port           = 22
  ip_protocol       = "tcp"
  cidr_ipv4         = "128.0.0.0/1"
}

# The entry that denies comes first, and leaves half of what the other allows.
resource "aws_network_acl" "half_denied" {
  vpc_id = "vpc-0123456789abcdef0"

  ingress {
    rule_no    = 90
    action     = "deny"
    protocol   = "tcp"
    from_port  = 22
    to_port    = 22
    cidr_block = "0.0.0.0/1"
  }

  ingress {
    rule_no    = 100
    action     = "allow"
    protocol   = "tcp"
    from_port  = 22
    to_port    = 22
    cidr_block = "0.0.0.0/0"
  }
}

resource "azurerm_network_security_group" "halves" {
  name                = "halves"
  location            = "westeurope"
  resource_group_name = "example"

  security_rule {
    name                       = "ssh"
    priority                   = 100
    direction                  = "Inbound"
    access                     = "Allow"
    protocol                   = "Tcp"
    source_port_range          = "*"
    destination_port_range     = "22"
    source_address_prefixes    = ["0.0.0.0/1", "128.0.0.0/1"]
    destination_address_prefix = "*"
  }
}

resource "google_compute_firewall" "halves" {
  name          = "halves"
  network       = "default"
  source_ranges = ["0.0.0.0/1", "128.0.0.0/1"]

  allow {
    protocol = "tcp"
    ports    = ["22"]
  }
}
