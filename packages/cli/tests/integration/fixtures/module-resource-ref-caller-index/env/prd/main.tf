variable "k" {
  default = "a"
}

resource "aws_s3_bucket" "data" {
  for_each = toset(["a", "b"])
  bucket   = "d-${each.key}"
}

# `var.k` here is THIS root's variable ("a"), not the module's ("b").
module "enc" {
  source = "../../modules/enc"
  bucket = aws_s3_bucket.data[var.k].id
}
