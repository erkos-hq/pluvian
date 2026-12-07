variable "admin_port" {
  type    = number
  default = 22
}
module "sg" {
  source = "../modules/sg"
  rules  = { "${var.admin_port}" = "0.0.0.0/0" }
}
