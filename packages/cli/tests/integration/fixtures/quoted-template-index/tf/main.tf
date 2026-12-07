resource "aws_iam_role" "r" {
  for_each           = toset(["a", "b"])
  name               = "role-${each.key}"
  assume_role_policy = "{}"
}

# The pre-0.12 habit: a quoted template as the index.
resource "aws_iam_role_policy" "inline" {
  for_each = toset(["a", "b"])
  role     = aws_iam_role.r["${each.key}"].id
  policy   = "{}"
}
