resource "aws_s3_bucket" "x" {}

# `each.value.bucket` is a field of the call's element: the root's bucket.
resource "aws_s3_bucket_server_side_encryption_configuration" "s" {
  bucket = each.value.bucket

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "aws:kms"
    }
  }
}
