variable "target" {}

resource "aws_s3_bucket_server_side_encryption_configuration" "one" {
  bucket = var.target

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "aws:kms"
    }
  }
}
