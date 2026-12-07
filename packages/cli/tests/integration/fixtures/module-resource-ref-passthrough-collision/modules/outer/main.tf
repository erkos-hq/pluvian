variable "bucket" {}

# Same address as the root's bucket, no encryption of its own. Inside this
# module, `aws_s3_bucket.this` could be either one.
resource "aws_s3_bucket" "this" {
  bucket = "outer-scratch"
}

module "inner" {
  source = "../inner"
  target = var.bucket
}
