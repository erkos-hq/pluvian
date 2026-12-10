# PASSES: the versions and the backend are those of the root. The module it
# calls has loose versions and no backend, as a module should.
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
    key     = "env"
    encrypt = true
  }
}

module "network" {
  source = "../modules/network"
}
