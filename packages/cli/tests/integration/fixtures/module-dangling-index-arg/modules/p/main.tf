variable "user" {}

resource "aws_iam_user_policy" "p" {
  user   = var.user
  policy = "{}"
}
