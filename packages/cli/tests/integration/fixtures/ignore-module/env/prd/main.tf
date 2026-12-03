# The SAME module called twice — a directive in the module file covers both.
module "a" {
  source = "../../modules/sg"
}

module "b" {
  source = "../../modules/sg"
}
