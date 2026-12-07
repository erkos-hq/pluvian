resource "aws_security_group" "shared" {
  name = "shared"
}

resource "aws_lb" "public" {
  name            = "public"
  security_groups = [aws_security_group.shared.id]
}

# The whole list is passed in; the module uses it as `var.sgs`.
module "db" {
  source = "../../modules/db"
  sgs    = [aws_security_group.shared.id]
}
