variable "c" {}

resource "aws_s3_bucket" "a" {}
resource "aws_s3_bucket" "b" {}

resource "aws_iam_user" "u1" {
  name = "u1"
}

resource "aws_iam_user" "u2" {
  name = "u2"
}

# Never passed anywhere: keeps its verdict.
resource "aws_iam_user" "u3" {
  name = "u3"
}

resource "aws_security_group" "a" {}
resource "aws_security_group" "b" {}

resource "aws_db_instance" "db" {
  vpc_security_group_ids = [aws_security_group.a.id]
}

# Each argument selects one of two of the caller's resources: the module
# gets one of them, unknown which.
module "pol" {
  source = "../modules/pol"
  bucket = var.c ? aws_s3_bucket.a.id : aws_s3_bucket.b.id
  user   = var.c ? aws_iam_user.u1.name : aws_iam_user.u2.name
}

module "lb" {
  source = "../modules/lb"
  sgs    = [var.c ? aws_security_group.a.id : aws_security_group.b.id]
}
