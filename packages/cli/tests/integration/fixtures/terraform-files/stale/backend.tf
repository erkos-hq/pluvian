# pluvian:ignore exact-terraform: the version is in versions.tf
terraform {
  backend "s3" {
    bucket  = "state"
    key     = "stale"
    encrypt = true
  }
}
