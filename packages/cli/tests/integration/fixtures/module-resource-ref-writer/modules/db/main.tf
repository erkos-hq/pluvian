variable "sg" {}

resource "aws_security_group" "a" {}

# Both lists are this module's own text: they name this module's `a`.
resource "aws_db_instance" "db" {
  vpc_security_group_ids = [aws_security_group.a.id]
}

resource "aws_lb" "pub" {
  internal        = false
  security_groups = [aws_security_group.a.id]
}
