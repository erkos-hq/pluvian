module "o" {
  source = "../../modules/outer"
  for_each = {
    "k1"                                       = "legit"
    "k1]) › modules/victim/main.tf (v[kv"      = "forged"
  }
}
