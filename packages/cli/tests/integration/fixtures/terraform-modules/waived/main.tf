# pluvian:ignore exact-terraform: the version is pinned in CI
terraform {
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }

  backend "s3" {
    bucket  = "state"
    key     = "waived"
    encrypt = true
  }
}

# VIOLATION: the comment above waives the finding on the root. The version is
# not pinned, so the module's is reported.
module "network" {
  source = "../modules/network"
}
