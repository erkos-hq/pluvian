locals {
  sn = aws_subnet.public.id
  u  = aws_iam_user.a.name
}
module "m" {
  source = "../modules/m"
  fs     = aws_efs_file_system.shared.id
  sn     = (local.sn)
  u      = (local.u /* the admin */)
}
