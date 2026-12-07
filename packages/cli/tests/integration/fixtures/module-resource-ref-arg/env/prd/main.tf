resource "aws_s3_bucket" "this" {
  bucket = "prd-data"
}

resource "aws_s3_bucket" "logs" {
  bucket = "prd-logs"
}

# The refs are written HERE: they name this root's buckets, not the module's.
module "enc" {
  source  = "../../modules/enc"
  bucket  = aws_s3_bucket.this.id
  buckets = { logs = aws_s3_bucket.logs.id }
}
