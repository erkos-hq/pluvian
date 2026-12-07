variable "c" {
  type = bool
}

variable "pw" {
  type      = string
  sensitive = true
}

resource "aws_iam_user" "a" {
  name = "alice"
}

resource "aws_iam_user" "b" {
  name = "bob"
}

# hcl2json writes this value as `${var.c ? aws_iam_user.a.name : <<EOT\nbob\nEOT}`:
# the marker, then the brace. The heredoc is text; user a may be the one.
resource "aws_iam_user_policy" "p" {
  name   = "inline"
  policy = "{}"
  user   = var.c ? aws_iam_user.a.name : <<EOT
bob
EOT
}

# Every outcome is written in the file: hardcoded.
resource "aws_db_instance" "last" {
  identifier = "last"
  password   = var.c ? "hunter2" : <<EOT
hunter3
EOT
}

resource "aws_db_instance" "first" {
  identifier = "first"
  password = (var.c ? <<EOT
hunter2
EOT
  : "hunter3")
}

resource "aws_db_instance" "paren" {
  identifier = "paren"
  password   = ("hunter2")
}

# One outcome is a reference: not every outcome is hardcoded. The other is
# written in the file, and var.c has no value: it may be hardcoded, unknown
# whether — could-not-evaluate (7c round 24; it was a pass).
resource "aws_db_instance" "ref" {
  identifier = "ref"
  password = (var.c ? var.pw : <<EOT
hunter2
EOT
  )
}
