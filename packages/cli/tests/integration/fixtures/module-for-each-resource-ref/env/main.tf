resource "aws_s3_bucket" "x" {}

# The element of each call carries the root's bucket; each module also
# declares an `aws_s3_bucket.x` of its own that nothing encrypts.
module "val" {
  source   = "../modules/val"
  for_each = { a = aws_s3_bucket.x.id }
}

module "field" {
  source   = "../modules/field"
  for_each = { a = { bucket = aws_s3_bucket.x.id } }
}
