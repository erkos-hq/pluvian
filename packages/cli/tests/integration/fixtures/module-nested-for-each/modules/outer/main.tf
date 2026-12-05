module "inner" {
  source   = "../inner"
  for_each = { x = "HTTP", y = "HTTPS" }
  proto    = each.value
}
