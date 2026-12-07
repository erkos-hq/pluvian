# Each variable is a string: the module holds the caller's 22 as "22" and
# true as "true", and the provider converts the text back to the attribute's
# type.
variable "port" {
  type = string
}

variable "public" {
  type = string
}

variable "days" {
  type = string
}

resource "aws_security_group" "s" {
  name = "s"

  ingress {
    from_port   = var.port
    to_port     = var.port
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_db_instance" "d" {
  instance_class          = "db.t3.micro"
  publicly_accessible     = var.public
  backup_retention_period = var.days
}
