resource "aws_s3_bucket" "this" {
  bucket = "prd-data"
}

resource "aws_kms_key" "aws_managed" {
  key_manager = "AWS"
}

# Never referenced: its verdict must not change because of the module.
resource "aws_s3_bucket" "logs" {
  bucket = "prd-logs"
}

module "enc" {
  source = "../../modules/enc"
  bucket = aws_s3_bucket.this.id
  key    = aws_kms_key.aws_managed.arn
}
