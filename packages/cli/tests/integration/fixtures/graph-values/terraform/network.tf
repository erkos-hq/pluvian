# One public and one private tier, and a subnet with no table of its own.
variable "zones" {
  type    = list(string)
  default = ["a", "b"]
}

variable "public" {
  type = bool
}

resource "aws_subnet" "public" {
  for_each = toset(var.zones)
}

resource "aws_subnet" "private" {
  count = length(var.zones)
}

resource "aws_subnet" "bare" {}

resource "aws_internet_gateway" "main" {}

resource "aws_route_table" "public" {
  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = one([aws_internet_gateway.main.id])
  }
}

resource "aws_route_table" "private" {}

resource "aws_route_table_association" "public" {
  for_each       = aws_subnet.public
  subnet_id      = each.value.id
  route_table_id = aws_route_table.public.id
}

resource "aws_route_table_association" "private" {
  count          = length(var.zones)
  subnet_id      = element(aws_subnet.private[*].id, count.index)
  route_table_id = aws_route_table.private.id
}
