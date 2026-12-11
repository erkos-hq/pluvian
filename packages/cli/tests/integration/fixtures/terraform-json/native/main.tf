variable "admin_cidrs" {
  default = ["0.0.0.0/0"]
}

resource "aws_security_group" "one_block" {
  ingress {
    from_port   = 22
    to_port     = 22
    cidr_blocks = var.admin_cidrs
  }
}

resource "aws_security_group" "many" {
  dynamic "ingress" {
    for_each = [443, 22]
    content {
      from_port   = ingress.value
      to_port     = ingress.value
      cidr_blocks = ["0.0.0.0/0"]
    }
  }
}

resource "aws_s3_bucket" "public" {
  acl = "public-read"
}

# pluvian:ignore no-public-acl: a public website
resource "aws_s3_bucket" "site" {
  acl  = "public-read"
  tags = { team = "web" }
}

module "db" {
  source    = "../modules/db"
  encrypted = false
}
