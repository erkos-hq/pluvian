module "m" {
  source   = "./modules/m"
  for_each = { "?" = 0, "" = 1 }
  n        = each.value
}
