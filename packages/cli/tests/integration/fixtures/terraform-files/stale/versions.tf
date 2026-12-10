# VIOLATION: no file has the version any more. The comment in backend.tf, from
# when this one had it, does not hide that.
terraform {
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}
