locals {
  rules = {
    ssh = { access = "Allow", direction = "Inbound", port = "22" }
    out = { access = "Allow", direction = "Outbound", port = "22" }
  }
}

variable "allow" {
  default = true
}

variable "mode" {}

# The common module shape: one rule per map entry. ssh allows SSH from
# anywhere (a violation); out is outbound (not ingress).
resource "azurerm_network_security_rule" "map" {
  for_each                    = local.rules
  name                        = each.key
  priority                    = 100
  direction                   = each.value.direction
  access                      = each.value.access
  protocol                    = "Tcp"
  source_port_range           = "*"
  destination_port_range      = each.value.port
  source_address_prefix       = "*"
  destination_address_prefix  = "*"
  resource_group_name         = "rg"
  network_security_group_name = "nsg"
}

# A directive and a variable with no value: allowed or not is unknown.
resource "azurerm_network_security_rule" "directive" {
  name                        = "directive"
  priority                    = 101
  direction                   = "Inbound"
  access                      = "%{if var.allow}Allow%{else}Deny%{endif}"
  protocol                    = "Tcp"
  source_port_range           = "*"
  destination_port_range      = "22"
  source_address_prefix       = "*"
  destination_address_prefix  = "*"
  resource_group_name         = "rg"
  network_security_group_name = "nsg"
}

resource "azurerm_network_security_rule" "unknown" {
  name                        = "unknown"
  priority                    = 102
  direction                   = "Inbound"
  access                      = var.mode
  protocol                    = "Tcp"
  source_port_range           = "*"
  destination_port_range      = "22"
  source_address_prefix       = "*"
  destination_address_prefix  = "*"
  resource_group_name         = "rg"
  network_security_group_name = "nsg"
}
