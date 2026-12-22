variable "password" {
  sensitive = true
}

resource "aws_db_instance" "main" {
  count    = 2
  password = var.password
}

locals {
  passwords = aws_db_instance.main[*].password
  access = {
    host     = aws_db_instance.main[0].endpoint
    password = local.passwords[0]
  }
}

# VIOLATIONS: the password itself, of one instance or of each.
output "by_index" {
  value = aws_db_instance.main[0].password
}
output "of_each" {
  value = local.passwords
}
output "without_its_mark" {
  value = nonsensitive(aws_db_instance.main[0].password)
}

# NOT KNOWN: a larger value with the password in it.
output "perhaps" {
  value = try(aws_db_instance.main[0].password, null)
}
output "access" {
  value = local.access
}
output "the_whole_of_it" {
  value = aws_db_instance.main[0]
}

# PASS: no password in them, or protected.
output "host" {
  value = local.access.host
}
output "hosts" {
  value = { for i, db in aws_db_instance.main : i => db.endpoint }
}
output "first_host" {
  value = length(aws_db_instance.main) > 0 ? aws_db_instance.main[0].endpoint : null
}
output "protected" {
  value     = local.access
  sensitive = true
}
