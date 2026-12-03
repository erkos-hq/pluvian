# Same line number as the approved block above, but NO directive here.
resource "aws_security_group" "sneaky" {
  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}
