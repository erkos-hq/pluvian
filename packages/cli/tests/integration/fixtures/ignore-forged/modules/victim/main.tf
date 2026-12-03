# pluvian:ignore no-ssh: approved exception, reviewed by security
resource "aws_security_group" "approved" {
  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}
