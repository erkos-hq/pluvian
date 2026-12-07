resource "aws_s3_bucket" "x" {}

# `each.value` is the call's element: the root's bucket, not this module's.
resource "aws_s3_bucket_server_side_encryption_configuration" "s" {
  bucket = each.value

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "aws:kms"
    }
  }
}
