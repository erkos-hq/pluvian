resource "aws_s3_bucket" "this" {
  bucket = "prd-data"
}

# Never referenced, no SSE: still a violation, whatever the module does.
resource "aws_s3_bucket" "logs" {
  bucket = "prd-logs"
}

module "enc" {
  source = "../../modules/enc"
  bucket = aws_s3_bucket.this.id
}

# Declares its own `aws_s3_bucket.this`, never passed anywhere.
module "other" {
  source = "../../modules/other"
}
