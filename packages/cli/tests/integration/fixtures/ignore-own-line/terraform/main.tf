locals { # pluvian:ignore: sandbox credentials, rotated daily
  sandbox_password = "hunter2hunter2"
}

# Not covered by the comment on line 1: another block.
locals {
  db_password = "hunter2hunter2"
}

# Nor is this one. Labels without quotes are valid Terraform.
resource aws_security_group unquoted {
  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

# The comment on the real block counts, whatever copies stand above it.
# resource "aws_security_group" "bastion" {
# }
/*
resource "aws_security_group" "bastion" {
}
*/
# pluvian:ignore no-public-ssh: bastion host
resource "aws_security_group" "bastion" {
  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}
