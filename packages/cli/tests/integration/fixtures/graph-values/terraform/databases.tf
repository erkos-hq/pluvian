variable "more" {
  type = list(string)
}

resource "aws_security_group" "front" {
  count = 2
}

# Whom a group lets in is not who has it.
resource "aws_security_group" "back" {
  ingress {
    from_port       = 5432
    to_port         = 5432
    protocol        = "tcp"
    security_groups = [var.more[0]]
  }
}

resource "aws_lb" "front" {
  security_groups = aws_security_group.front[*].id
}

# VIOLATION
resource "aws_db_instance" "front" {
  vpc_security_group_ids = concat(aws_security_group.front[*].id, var.more)
}

# COULD NOT EVALUATE
resource "aws_db_instance" "more" {
  vpc_security_group_ids = concat([aws_security_group.back.id], var.more)
}

# PASS
resource "aws_db_instance" "back" {
  vpc_security_group_ids = toset([aws_security_group.back.id])
}
