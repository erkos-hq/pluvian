# NO directive in this file
resource "aws_security_group" "sneaky" {
  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}
module "v" {
  source   = "../victim"
  for_each = toset(["kv"])
}
