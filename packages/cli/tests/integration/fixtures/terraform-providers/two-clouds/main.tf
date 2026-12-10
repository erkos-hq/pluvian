# VIOLATION: the module below uses google, and nothing pins it. No azurerm is in
# use.
terraform {
  required_version = "= 1.7.5"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }

  backend "s3" {
    bucket  = "state"
    key     = "two-clouds"
    encrypt = true
  }
}

resource "aws_vpc" "main" {
  cidr_block = "10.0.0.0/16"
}

module "dns" {
  source = "../modules/dns"
}
