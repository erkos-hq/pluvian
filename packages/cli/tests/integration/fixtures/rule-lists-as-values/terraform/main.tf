# Lists of rules and routes given as one value, in place of blocks.

# Open: the default of the variable opens SSH to the internet.
variable "admin_rules" {
  default = [{
    from_port        = 22
    to_port          = 22
    protocol         = "tcp"
    cidr_blocks      = ["0.0.0.0/0"]
    ipv6_cidr_blocks = []
    prefix_list_ids  = []
    security_groups  = []
    self             = false
    description      = "SSH"
  }]
}

resource "aws_security_group" "open" {
  ingress = var.admin_rules
}

# Closed: SSH from private addresses only.
locals {
  private_rules = [{
    from_port        = 22
    to_port          = 22
    protocol         = "tcp"
    cidr_blocks      = ["10.0.0.0/8"]
    ipv6_cidr_blocks = []
    prefix_list_ids  = []
    security_groups  = []
    self             = false
    description      = "SSH"
  }]
}

resource "aws_security_group" "closed" {
  ingress = local.private_rules
}

# Not known: nothing gives the variable a value.
variable "nsg_rules" {}

resource "azurerm_network_security_group" "unknown" {
  name                = "unknown"
  location            = "westeurope"
  resource_group_name = "rg"
  security_rule       = var.nsg_rules
}

# Open: the module is given an entry that allows SSH from the internet.
module "acl" {
  source = "./acl"
  entries = [{
    rule_no         = 100
    action          = "allow"
    from_port       = 22
    to_port         = 22
    protocol        = "tcp"
    cidr_block      = "0.0.0.0/0"
    ipv6_cidr_block = ""
    icmp_code       = 0
    icmp_type       = 0
  }]
}

# Reachable: the route of the table goes to the internet gateway.
locals {
  routes = [{
    cidr_block                 = "0.0.0.0/0"
    gateway_id                 = aws_internet_gateway.igw.id
    ipv6_cidr_block            = ""
    egress_only_gateway_id     = ""
    nat_gateway_id             = ""
    network_interface_id       = ""
    transit_gateway_id         = ""
    vpc_endpoint_id            = ""
    vpc_peering_connection_id  = ""
    carrier_gateway_id         = ""
    core_network_arn           = ""
    destination_prefix_list_id = ""
    local_gateway_id           = ""
  }]
}

resource "aws_vpc" "main" {
  cidr_block = "10.0.0.0/16"
}

resource "aws_subnet" "public" {
  vpc_id     = aws_vpc.main.id
  cidr_block = "10.0.1.0/24"
}

resource "aws_internet_gateway" "igw" {
  vpc_id = aws_vpc.main.id
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.main.id
  route  = local.routes
}

resource "aws_route_table_association" "public" {
  subnet_id      = aws_subnet.public.id
  route_table_id = aws_route_table.public.id
}

resource "aws_efs_file_system" "shared" {
  encrypted = true
}

resource "aws_efs_mount_target" "public" {
  file_system_id = aws_efs_file_system.shared.id
  subnet_id      = aws_subnet.public.id
}
