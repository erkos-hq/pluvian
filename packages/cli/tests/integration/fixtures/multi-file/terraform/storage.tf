resource "aws_efs_file_system" "fs" {
  encrypted = true
}

# In a public subnet declared in network.tf → violation.
resource "aws_efs_mount_target" "mt" {
  file_system_id = aws_efs_file_system.fs.id
  subnet_id      = aws_subnet.public.id
}

resource "aws_s3_bucket" "data" {
  bucket = "example-data"
}
