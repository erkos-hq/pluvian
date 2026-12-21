# A public tier, a private one, and one whose traffic goes out by a machine in the
# public tier.
resource "aws_internet_gateway" "main" {}

resource "aws_subnet" "public" {
  count = 2
}

resource "aws_subnet" "private" {
  count = 2
}

resource "aws_subnet" "routed" {}

resource "aws_route_table" "public" {
  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.main.id
  }
}

resource "aws_route_table" "private" {}

resource "aws_route_table" "routed" {}

resource "aws_route" "out" {
  route_table_id         = aws_route_table.routed.id
  destination_cidr_block = "0.0.0.0/0"
  network_interface_id   = aws_instance.nat.primary_network_interface_id
}

resource "aws_instance" "nat" {
  subnet_id = aws_subnet.public[0].id
}

resource "aws_route_table_association" "public" {
  count          = 2
  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public.id
}

resource "aws_route_table_association" "private" {
  count          = 2
  subnet_id      = aws_subnet.private[count.index].id
  route_table_id = aws_route_table.private.id
}

resource "aws_route_table_association" "routed" {
  subnet_id      = aws_subnet.routed.id
  route_table_id = aws_route_table.routed.id
}

# One block for a public and a private subnet, each with a table of its own.
resource "aws_subnet" "tier" {
  for_each   = { public = "10.0.1.0/24", private = "10.0.2.0/24" }
  cidr_block = each.value
}

resource "aws_route_table_association" "tier_public" {
  subnet_id      = aws_subnet.tier["public"].id
  route_table_id = aws_route_table.public.id
}

resource "aws_route_table_association" "tier_private" {
  subnet_id      = aws_subnet.tier["private"].id
  route_table_id = aws_route_table.private.id
}
