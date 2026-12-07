resource "aws_s3_bucket" "this" {
  bucket = "prd-data"
}

module "outer" {
  source = "../../modules/outer"
  bucket = aws_s3_bucket.this.id
}
