variable "bucket" {}

# Same address as the caller's bucket, and no encryption of its own.
resource "aws_s3_bucket" "this" {
  bucket = "enc-scratch"
}

resource "aws_s3_bucket_server_side_encryption_configuration" "one" {
  bucket = var.bucket

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "aws:kms"
    }
  }
}
