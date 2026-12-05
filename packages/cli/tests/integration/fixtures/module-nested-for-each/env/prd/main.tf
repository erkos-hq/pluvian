# E1 repro: the outer call's element is HTTPS; the nested call's own
# elements are HTTP (x) and HTTPS (y). inner[x] must be flagged.
module "outer" {
  source   = "../../modules/outer"
  for_each = { a = "HTTPS" }
}
