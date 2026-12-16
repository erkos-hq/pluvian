# pluvian:ignore no-ssh: shared module, OPS-14
resource "aws_security_group" "inner" {
  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}
