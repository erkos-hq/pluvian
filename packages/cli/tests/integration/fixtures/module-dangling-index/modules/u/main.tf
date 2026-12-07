resource "aws_iam_user" "u" {
  count = 2
  name  = "user-${count.index}"
}

# Terraform reads ["01"] as [1]; pluvian keys the instances "0" and "1", so
# the index names no instance it made: some instance, unknown which.
resource "aws_iam_user_policy" "p" {
  user   = aws_iam_user.u["01"].name
  policy = "{}"
}
