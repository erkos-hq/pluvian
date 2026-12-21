# PASS
resource "aws_s3_bucket" "logs" {
  count = 2
}

resource "aws_s3_bucket_versioning" "logs" {
  count  = 2
  bucket = element(aws_s3_bucket.logs[*].id, count.index)
}

# COULD NOT EVALUATE: a module has the versioning of a bucket that it is given.
resource "aws_s3_bucket" "handed" {}

module "versioned" {
  source = "./modules/versioned"
  bucket = aws_s3_bucket.handed.id
}

# VIOLATION
resource "aws_s3_bucket" "bare" {}
