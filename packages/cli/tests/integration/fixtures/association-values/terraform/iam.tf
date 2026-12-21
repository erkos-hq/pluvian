variable "first" {
  type = bool
}

variable "users" {
  type = list(string)
}

# VIOLATION: the reference is inside something larger, and it is this role.
resource "aws_iam_role" "app" {
  count = 1
}

resource "aws_iam_role_policy" "app" {
  role = try(aws_iam_role.app[0].id, null)
}

# COULD NOT EVALUATE: the policy is of one of these two.
resource "aws_iam_role" "blue" {}

resource "aws_iam_role" "green" {}

resource "aws_iam_role_policy" "either" {
  role = var.first ? aws_iam_role.blue.id : aws_iam_role.green.id
}

# PASS: no policy names it.
resource "aws_iam_role" "clean" {}

# COULD NOT EVALUATE: the policy does not say whose it is.
resource "aws_iam_user" "ci" {}

resource "aws_iam_user_policy" "first" {
  user = var.users[0]
}
