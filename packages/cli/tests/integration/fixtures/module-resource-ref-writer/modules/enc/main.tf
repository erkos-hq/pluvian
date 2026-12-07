variable "other" { type = string }

resource "aws_s3_bucket" "a" { bucket = "mod" }

# The `for_each` map is this module's own text: its element names this
# module's `a`, not the caller's `a` the call passes in as `other`.
resource "aws_s3_bucket_server_side_encryption_configuration" "s" {
  for_each = { x = aws_s3_bucket.a.id }
  bucket   = each.value

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}
