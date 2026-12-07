variable "bucket" {}

module "inner" {
  source = "../inner"
  target = var.bucket
}
