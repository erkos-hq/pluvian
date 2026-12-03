variable "protos" {
  type = set(string)
}
module "unresolvable" {
  source = "./modules/m"
  for_each = var.protos
}
module "resolvable" {
  source = "./modules/m"
  for_each = toset(["HTTP"])
}
