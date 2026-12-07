variable "pw" {
  type      = string
  sensitive = true
}

variable "user" {
  type = string
}

resource "aws_db_instance" "d" {
  instance_class = "db.t3.micro"
  password       = var.pw
}

resource "aws_iam_user_policy" "p" {
  user   = var.user
  policy = "{}"
}
