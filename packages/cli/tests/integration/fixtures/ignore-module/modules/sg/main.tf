# VIOLATION without an ignore — flagged in BOTH calls.
resource "aws_security_group" "open" {
  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

# Rule-scoped ignore that names THIS rule → suppressed in both calls.
# pluvian:ignore no-ssh: bastion host, SSH is public behind an allowlist
resource "aws_security_group" "bastion" {
  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

# Unscoped ignore → suppresses every rule on the block, in both calls.
# pluvian:ignore: legacy, tracked in the exceptions register
resource "aws_security_group" "silenced" {
  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

# Rule-scoped ignore for a DIFFERENT rule → must NOT suppress no-ssh.
# pluvian:ignore some-other-rule: wrong rule id
resource "aws_security_group" "wrong_rule" {
  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}
