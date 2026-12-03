terraform {
  backend "s3" {
    bucket  = "state"
    key     = "k"
    encrypt = true
  }
}
module "sg" {
  source = "./modules/sg"
}
