resource "aws_iam_user" "u" {
  count = 2
  name  = "user-${count.index}"
}

# The index is written here, in the caller, and reaches the module's policy.
module "a" {
  source = "../../modules/p"
  user   = aws_iam_user.u["01"].name
}
