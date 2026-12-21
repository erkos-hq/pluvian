variable "subnets" {
  type = list(string)
}

resource "aws_db_subnet_group" "mixed" {
  subnet_ids = [aws_subnet.private[0].id, aws_subnet.public[0].id]
}

resource "aws_db_subnet_group" "named" {
  name       = "legacy"
  subnet_ids = aws_subnet.public[*].id
}

# The first of these is in the group `mixed` too, which is no way from it to the
# public subnet of that group.
resource "aws_db_subnet_group" "private" {
  subnet_ids = aws_subnet.private[*].id
}

resource "aws_db_subnet_group" "routed" {
  subnet_ids = [aws_subnet.routed.id]
}

resource "aws_db_subnet_group" "given" {
  subnet_ids = var.subnets
}

resource "aws_db_subnet_group" "tier_public" {
  subnet_ids = [aws_subnet.tier["public"].id]
}

resource "aws_db_subnet_group" "tier_private" {
  subnet_ids = [aws_subnet.tier["private"].id]
}

# VIOLATION: a subnet of the group is public.
resource "aws_db_instance" "mixed" {
  db_subnet_group_name = aws_db_subnet_group.mixed.name
}

resource "aws_db_instance" "named" {
  db_subnet_group_name = "legacy"
}

resource "aws_db_instance" "tier_public" {
  db_subnet_group_name = aws_db_subnet_group.tier_public.name
}

# COULD NOT EVALUATE
resource "aws_db_instance" "given" {
  db_subnet_group_name = aws_db_subnet_group.given.name
}

# What the machine lets in is not known.
resource "aws_db_instance" "routed" {
  db_subnet_group_name = aws_db_subnet_group.routed.name
}

module "database" {
  source = "./modules/database"
  group  = aws_db_subnet_group.mixed.name
}

# PASS
resource "aws_db_instance" "private" {
  db_subnet_group_name = aws_db_subnet_group.private.name
}

resource "aws_db_instance" "tier_private" {
  db_subnet_group_name = aws_db_subnet_group.tier_private.name
}

module "private" {
  source = "./modules/database"
  group  = aws_db_subnet_group.private.name
}
