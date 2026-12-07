variable "c" {
  type    = bool
  default = true
}

variable "policies" {
  type = map(object({ user = string }))
}

resource "aws_iam_user_policy" "p" {
  for_each = var.policies
  user     = each.value.user
  policy   = "{}"
}
