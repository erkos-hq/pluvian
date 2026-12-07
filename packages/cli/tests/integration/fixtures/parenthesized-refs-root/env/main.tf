variable "sn" {}
variable "u" {}
resource "aws_efs_mount_target" "mt" {
  file_system_id = aws_efs_file_system.shared.id
  subnet_id      = (var.sn)
}
resource "aws_iam_user_policy" "p" {
  name   = "p"
  user   = (var.u)
  policy = "{}"
}
resource "aws_security_group" "a" {
  name = "a"
}
resource "aws_security_group" "shared" {
  name = "shared"
}
locals {
  sgs = [aws_security_group.a.id, aws_security_group.shared.id]
}
resource "aws_db_instance" "db" {
  engine                 = "postgres"
  instance_class         = "db.t3.micro"
  vpc_security_group_ids = (local.sgs)
}
resource "aws_lb" "pub" {
  name            = "pub"
  security_groups = [aws_security_group.shared.id]
}
