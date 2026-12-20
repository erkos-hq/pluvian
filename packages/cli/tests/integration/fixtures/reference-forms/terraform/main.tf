resource "aws_vpc" "main" {
  cidr_block = "10.0.0.0/16"
}

resource "aws_internet_gateway" "igw" {
  vpc_id = aws_vpc.main.id
}

resource "aws_subnet" "public" {
  vpc_id     = aws_vpc.main.id
  cidr_block = "10.0.1.0/24"
}

resource "aws_subnet" "private" {
  vpc_id     = aws_vpc.main.id
  cidr_block = "10.0.2.0/24"
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.main.id

  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = resource.aws_internet_gateway.igw.id
  }
}

resource "aws_route_table_association" "public" {
  subnet_id = (aws_subnet.public.id)
  route_table_id = (
    aws_route_table # the one with the gateway
    .public
    .id
  )
}

# In the public subnet: breaks the rule.
resource "aws_efs_mount_target" "public" {
  file_system_id = "fs-1"
  subnet_id      = aws_subnet . public . id
}

# In the private subnet.
resource "aws_efs_mount_target" "private" {
  file_system_id = "fs-1"
  subnet_id      = aws_subnet /* no route out */ . private . id
}

resource "aws_security_group" "shared" {
  vpc_id = aws_vpc.main.id
}

resource "aws_lb" "web" {
  security_groups = [resource.aws_security_group.shared.id]
}

locals {
  encrypted = false
}

# Shares its group with the balancer, and is not encrypted: breaks two rules.
resource "aws_db_instance" "orders" {
  vpc_security_group_ids = [aws_security_group . shared . id]
  storage_encrypted      = (local . encrypted)
}

# Breaks the rule.
output "password" {
  value = resource.aws_db_instance.orders.master_password
}

# Has an inline policy: breaks the rule.
resource "aws_iam_user" "ci" {
  name = "deploy"
}

resource "aws_iam_user_policy" "ci" {
  user   = aws_iam_user . ci . name
  policy = "{}"
}

# Versioned, by a local that names it.
resource "aws_s3_bucket" "logs" {
  bucket = "company-logs"
}

locals {
  bucket = resource.aws_s3_bucket.logs.id
}

resource "aws_s3_bucket_versioning" "logs" {
  bucket = local . bucket

  versioning_configuration {
    status = "Enabled"
  }
}
