# Terraform reads the `terraform` blocks of a file as one.
terraform {
  required_version = "= 1.7.5"
}

# VIOLATION: the state is not encrypted.
terraform {
  backend "s3" {
    bucket  = "state"
    key     = "main"
    encrypt = false
  }
}

# The directive is for this block's provider versions, not for the backend.
# pluvian:ignore pinned-providers: upgrade planned
terraform {
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.0"
    }
  }
}
