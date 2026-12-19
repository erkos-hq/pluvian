terraform {
  required_providers {
    aws = {
      source                = "hashicorp/aws"
      configuration_aliases = [aws.replica]
    }
  }
}

# On the configuration that the call gives as `aws`: breaks both rules.
resource "aws_db_instance" "orders" {
  identifier        = "orders"
  storage_encrypted = false
}

# On the one that the call gives as `aws.replica`: it is in us-west-2.
resource "aws_db_instance" "copy" {
  provider          = aws.replica
  identifier        = "orders-copy"
  storage_encrypted = true
}
