variable "fs" {}
variable "sn" {}
variable "u" {}
resource "aws_efs_mount_target" "mt" {
  file_system_id = var.fs
  subnet_id      = var.sn
}
resource "aws_iam_user_policy" "p" {
  name   = "p"
  user   = var.u
  policy = "{}"
}
