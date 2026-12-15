import { describe, it, expect } from 'vitest'
import { parse as hcl2json } from '@cdktf/hcl2json'
import { evaluate } from '../engine/evaluate'
import { buildScope, normalize, type Hcl2JsonRoot } from '../hcl/normalize'
import type { Rule } from '../spec/rule'
import { cisAzure } from './cis-azure'

/**
 * CIS Azure §6.1-6.2, as the preset ships it: SSH and RDP closed to the
 * internet, in a rule written inside its network security group and in one
 * written as a resource of its own.
 */

const built = cisAzure.map((b, i) => b.validate(i))
const noPublicSsh = (): Rule => {
  const r = built.find((x) => x.ok && x.value.id === 'nsg-no-public-ssh')
  if (!r?.ok) throw new Error('no rule nsg-no-public-ssh')
  return r.value
}

async function judge(hcl: string) {
  const root = (await hcl2json('main.tf', hcl)) as Hcl2JsonRoot
  const resources = normalize(root, 'main.tf', hcl, buildScope([root]))
  const r = evaluate([noPublicSsh()], resources)
  return {
    violations: r.violations.map((v) => `${v.resource}: ${v.detail}`),
    couldNotEvaluate: r.couldNotEvaluate.map((c) => c.resource),
    passed: r.passed,
  }
}

describe('cisAzure nsg-no-public-ssh', () => {
  it('flags SSH open to everyone in a rule inside the group', async () => {
    const r = await judge(`
      resource "azurerm_network_security_group" "app" {
        name = "app"
        security_rule {
          name                       = "ssh"
          priority                   = 100
          direction                  = "Inbound"
          access                     = "Allow"
          protocol                   = "Tcp"
          source_port_range          = "*"
          destination_port_range     = "22"
          source_address_prefix      = "*"
          destination_address_prefix = "*"
        }
      }`)
    expect(r).toEqual({
      violations: [
        'azurerm_network_security_group.app: port 22 open to 0.0.0.0/0',
      ],
      couldNotEvaluate: [],
      passed: 0,
    })
  })

  it('flags SSH and RDP open to everyone in rules of their own', async () => {
    const r = await judge(`
      resource "azurerm_network_security_group" "app" {
        name = "app"
      }
      resource "azurerm_network_security_rule" "ssh" {
        name                        = "ssh"
        priority                    = 100
        direction                   = "Inbound"
        access                      = "Allow"
        protocol                    = "Tcp"
        source_port_range           = "*"
        destination_port_range      = "22"
        source_address_prefix       = "*"
        destination_address_prefix  = "*"
        network_security_group_name = azurerm_network_security_group.app.name
      }
      resource "azurerm_network_security_rule" "rdp" {
        name                        = "rdp"
        priority                    = 110
        direction                   = "Inbound"
        access                      = "Allow"
        protocol                    = "Tcp"
        source_port_range           = "*"
        destination_port_range      = "3389"
        source_address_prefix       = "Internet"
        destination_address_prefix  = "*"
        network_security_group_name = azurerm_network_security_group.app.name
      }`)
    expect(r).toEqual({
      violations: [
        'azurerm_network_security_rule.rdp: port 3389 open to 0.0.0.0/0',
        'azurerm_network_security_rule.ssh: port 22 open to 0.0.0.0/0',
      ],
      couldNotEvaluate: [],
      passed: 1, // the group, which has no rule inside it
    })
  })

  it('passes rules of their own that open neither port to everyone', async () => {
    const r = await judge(`
      resource "azurerm_network_security_rule" "ssh_from_office" {
        name                        = "ssh-from-office"
        priority                    = 100
        direction                   = "Inbound"
        access                      = "Allow"
        protocol                    = "Tcp"
        source_port_range           = "*"
        destination_port_range      = "22"
        source_address_prefix       = "10.0.0.0/8"
        destination_address_prefix  = "*"
        network_security_group_name = "app"
      }
      resource "azurerm_network_security_rule" "https" {
        name                        = "https"
        priority                    = 110
        direction                   = "Inbound"
        access                      = "Allow"
        protocol                    = "Tcp"
        source_port_range           = "*"
        destination_port_range      = "443"
        source_address_prefix       = "*"
        destination_address_prefix  = "*"
        network_security_group_name = "app"
      }
      resource "azurerm_network_security_rule" "no_ssh" {
        name                        = "no-ssh"
        priority                    = 120
        direction                   = "Inbound"
        access                      = "Deny"
        protocol                    = "Tcp"
        source_port_range           = "*"
        destination_port_range      = "22"
        source_address_prefix       = "*"
        destination_address_prefix  = "*"
        network_security_group_name = "app"
      }
      resource "azurerm_network_security_rule" "ssh_out" {
        name                        = "ssh-out"
        priority                    = 100
        direction                   = "Outbound"
        access                      = "Allow"
        protocol                    = "Tcp"
        source_port_range           = "*"
        destination_port_range      = "22"
        source_address_prefix       = "*"
        destination_address_prefix  = "*"
        network_security_group_name = "app"
      }`)
    expect(r).toEqual({ violations: [], couldNotEvaluate: [], passed: 4 })
  })

  it('cannot evaluate a rule of its own whose source is not known', async () => {
    const r = await judge(`
      variable "source" {}
      resource "azurerm_network_security_rule" "ssh" {
        name                        = "ssh"
        priority                    = 100
        direction                   = "Inbound"
        access                      = "Allow"
        protocol                    = "Tcp"
        source_port_range           = "*"
        destination_port_range      = "22"
        source_address_prefix       = var.source
        destination_address_prefix  = "*"
        network_security_group_name = "app"
      }`)
    expect(r).toEqual({
      violations: [],
      couldNotEvaluate: ['azurerm_network_security_rule.ssh'],
      passed: 0,
    })
  })
})
