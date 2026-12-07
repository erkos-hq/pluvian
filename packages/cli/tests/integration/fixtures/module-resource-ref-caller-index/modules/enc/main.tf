variable "bucket" {}

variable "k" {
  default = "b"
}

resource "aws_s3_bucket_server_side_encryption_configuration" "one" {
  bucket = var.bucket

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "aws:kms"
    }
  }
}
