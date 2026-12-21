# VIOLATION: each of these is in the public tier.
resource "aws_efs_mount_target" "each" {
  for_each  = aws_subnet.public
  subnet_id = each.value.id
}

resource "aws_instance" "first" {
  subnet_id = values(aws_subnet.public)[0].id
}

resource "aws_instance" "listed" {
  subnet_id = [for s in aws_subnet.public : s.id][0]
}

# COULD NOT EVALUATE: it can be in the public tier.
resource "aws_instance" "either" {
  subnet_id = var.public ? aws_subnet.public["a"].id : aws_subnet.private[0].id
}

resource "aws_instance" "elsewhere" {
  subnet_id = module.other.subnet_id
}

# PASS: no form of it names the public tier.
resource "aws_instance" "private" {
  count     = 2
  subnet_id = element(aws_subnet.private[*].id, count.index)
}

resource "aws_instance" "maybe" {
  subnet_id = var.public ? null : aws_subnet.private[0].id
}

resource "aws_instance" "bare" {
  subnet_id = aws_subnet.bare.id
}

# The subnet of the caller, in a module.
module "public" {
  source    = "./modules/web"
  subnet_id = aws_subnet.public["a"].id
}

module "private" {
  source    = "./modules/web"
  subnet_id = aws_subnet.private[0].id
}
