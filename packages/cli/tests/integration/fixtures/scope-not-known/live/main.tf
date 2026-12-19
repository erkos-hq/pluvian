variable "region" {
  type    = string
  default = "eu-west-1"
}

# No default, and nothing in the project gives them a value.
variable "other_region" {
  type = string
}

variable "extra_tags" {
  type = map(string)
}

locals {
  common = {
    environment = "prod"
    team        = "data"
  }
}

provider "aws" {
  region = var.region
}

provider "aws" {
  alias  = "us"
  region = "us-east-1"
}

provider "aws" {
  alias  = "elsewhere"
  region = var.other_region
}

# Production (the tags come from a local, the name is the short one) and in
# eu-west-1 (the region comes from a variable default): breaks both rules.
resource "aws_db_instance" "orders" {
  identifier        = "orders"
  storage_encrypted = false
  tags              = merge(local.common, { Name = "orders" })
}

# The same environment and region, and compliant: passes both rules.
resource "aws_db_instance" "reports" {
  identifier          = "reports"
  storage_encrypted   = true
  deletion_protection = true
  tags                = { Environment = "Production" }
}

# No tags: it may be production, and it is not encrypted.
resource "aws_db_instance" "untagged" {
  identifier          = "untagged"
  storage_encrypted   = false
  deletion_protection = true
}

# No tags, and encrypted: the rule holds whatever the environment is.
resource "aws_db_instance" "untagged_encrypted" {
  identifier          = "untagged-encrypted"
  storage_encrypted   = true
  deletion_protection = true
}

# Staging, and in us-east-1: neither rule is for it.
resource "aws_db_instance" "staging" {
  provider          = aws.us
  identifier        = "staging"
  storage_encrypted = false
  tags              = { environment = "stg" }
}

# A later part of the merge may give another environment, and the region of
# its provider has no value: neither is known.
resource "aws_db_instance" "elsewhere" {
  provider          = aws.elsewhere
  identifier        = "elsewhere"
  storage_encrypted = false
  tags              = merge({ environment = "production" }, var.extra_tags)
}

# An environment that pluvian has no name for.
resource "aws_db_instance" "qa" {
  identifier          = "qa"
  storage_encrypted   = false
  deletion_protection = true
  tags                = { environment = "qa" }
}
