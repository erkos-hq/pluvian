# E2 repro: instance a creates its SSE (n = 1), instance b does not (n = 0).
# b must not pass on a's SSE, which names the bucket by the literal "data".
module "m" {
  source   = "../../modules/s3"
  for_each = { a = 1, b = 0 }
  n        = each.value
}
