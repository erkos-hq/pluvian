# As HashiCorp advises for a module: the lowest versions it works with. A
# finding only where the root that calls it does not pin them.

terraform {
  required_version = ">= 1.5"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.0"
    }
  }
}
