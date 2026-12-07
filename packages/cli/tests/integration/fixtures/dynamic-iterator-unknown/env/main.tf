variable "ipcfgs" {}
resource "azurerm_public_ip" "p" {
  name                = "p"
  location            = "westeurope"
  resource_group_name = "rg"
  allocation_method   = "Static"
}
locals {
  cfg = { pip = azurerm_public_ip.p.id }
}
# The collection cannot be read: the element is unknown.
resource "azurerm_network_interface" "unread" {
  name                = "unread"
  location            = "westeurope"
  resource_group_name = "rg"
  dynamic "ip_configuration" {
    for_each = var.ipcfgs
    content {
      name                          = "c"
      subnet_id                     = "sub"
      private_ip_address_allocation = "Dynamic"
      public_ip_address_id          = ip_configuration.value.pip
    }
  }
}
# The element is a `local` the expansion does not read.
resource "azurerm_network_interface" "local" {
  name                = "local"
  location            = "westeurope"
  resource_group_name = "rg"
  dynamic "ip_configuration" {
    for_each = [local.cfg]
    content {
      name                          = "c"
      subnet_id                     = "sub"
      private_ip_address_allocation = "Dynamic"
      public_ip_address_id          = ip_configuration.value.pip
    }
  }
}
resource "azurerm_linux_virtual_machine" "unread" {
  name                  = "unread"
  location              = "westeurope"
  resource_group_name   = "rg"
  size                  = "Standard_B1s"
  admin_username        = "u"
  network_interface_ids = [azurerm_network_interface.unread.id]
}
resource "azurerm_linux_virtual_machine" "local" {
  name                  = "local"
  location              = "westeurope"
  resource_group_name   = "rg"
  size                  = "Standard_B1s"
  admin_username        = "u"
  network_interface_ids = [azurerm_network_interface.local.id]
}
