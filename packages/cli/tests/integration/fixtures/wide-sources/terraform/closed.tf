# No resource here opens SSH to a wide source. No source that is allowed holds
# more public addresses than a /8 of IPv4 or a /16 of IPv6: of `10.0.0.0/7`,
# only `11.0.0.0/8` is public. The one exception is `0.0.0.0/0` in the network
# ACL, and the two entries before it deny one half of that each.

resource "aws_security_group" "one_network" {
  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["17.0.0.0/8", "10.0.0.0/7", "203.0.113.0/24"]
  }

  ingress {
    from_port        = 22
    to_port          = 22
    protocol         = "tcp"
    ipv6_cidr_blocks = ["2001:db8::/32", "fc00::/7"]
  }

  egress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["10.0.0.0/8"]
  }
}

# The two entries that deny come first, and leave nothing of what the third allows.
resource "aws_network_acl" "all_denied" {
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
    rule_no    = 91
    action     = "deny"
    protocol   = "tcp"
    from_port  = 22
    to_port    = 22
    cidr_block = "128.0.0.0/1"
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

resource "azurerm_network_security_group" "one_network" {
  name                = "one-network"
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
    source_address_prefix      = "17.0.0.0/8"
    destination_address_prefix = "*"
  }
}

resource "google_compute_firewall" "one_network" {
  name          = "one-network"
  network       = "default"
  source_ranges = ["35.191.0.0/16", "130.211.0.0/22"]

  allow {
    protocol = "tcp"
    ports    = ["22"]
  }
}
