variable "bucket" {}
variable "user" {}

resource "aws_s3_bucket_server_side_encryption_configuration" "s" {
  bucket = var.bucket

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "aws:kms"
    }
  }
}

resource "aws_iam_user_policy" "p" {
  user   = var.user
  policy = "{}"
}
