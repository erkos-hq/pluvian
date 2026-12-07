variable "base" {
  type    = map(string)
  default = { owner = "platform" }
}

variable "tags" { type = map(string) }

resource "aws_s3_bucket" "logs" {
  tags = var.tags
}
