# Every finding of this project is waived: a violation that blocks, one that
# needs an approval, and two that could not be evaluated.

# pluvian:ignore no-ssh: bastion host, OPS-12
resource "aws_security_group" "bastion" {
  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

# pluvian:ignore encrypted-db: legacy, OPS-13
resource "aws_db_instance" "legacy" {
  storage_encrypted = false
}

variable "cidr" {}

# pluvian:ignore
resource "aws_security_group" "unknown" {
  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = [var.cidr]
  }
}

# pluvian:ignore pluvian.module-following: reviewed by hand
module "remote" {
  source = "acme/vpc/aws"
}

# This comment waives nothing, as the rule passes.
# pluvian:ignore no-ssh: not needed any more
resource "aws_security_group" "closed" {
  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["10.0.0.0/8"]
  }
}

# One comment in the file of a module waives the finding in each call.
module "a" {
  source = "./modules/web"
}

module "b" {
  source = "./modules/web"
}
