# VIOLATION: the state is not encrypted. The version and the providers are in
# versions.tf: that they are not here is no finding.
terraform {
  backend "s3" {
    bucket  = "state"
    key     = "env"
    encrypt = false
  }
}
