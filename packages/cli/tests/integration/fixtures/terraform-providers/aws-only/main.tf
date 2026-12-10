# PASSES: google and azurerm are not in use, so they need no version.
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
    key     = "aws-only"
    encrypt = true
  }
}

resource "aws_vpc" "main" {
  cidr_block = "10.0.0.0/16"
}
