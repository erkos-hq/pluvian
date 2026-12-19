# pluvian.json says that this root is production. It has no provider block,
# as a root that gets its region from the environment of the CI job.
resource "aws_db_instance" "ledger" {
  identifier        = "ledger"
  storage_encrypted = false
}
