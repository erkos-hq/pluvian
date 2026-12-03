# Public subnet (network.tf routes it to the IGW) → violation.
resource "aws_db_instance" "public" {
  db_subnet_group_name = "public"
  subnet_id            = aws_subnet.public.id
}

# Private subnet (no route to the IGW) → pass.
resource "aws_db_instance" "private" {
  db_subnet_group_name = "private"
  subnet_id            = aws_subnet.private.id
}
