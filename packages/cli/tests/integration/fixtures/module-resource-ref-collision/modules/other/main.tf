# Same address as the root's and enc's bucket, but never passed anywhere:
# not a candidate of the ambiguity — no SSE, so still a violation.
resource "aws_s3_bucket" "this" {
  bucket = "other-data"
}
