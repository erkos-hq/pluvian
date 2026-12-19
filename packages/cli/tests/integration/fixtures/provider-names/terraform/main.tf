provider "aws" {
  region = "eu-west-1"
}

provider "aws" {
  alias  = "west"
  region = "us-west-2"
}

# A configuration of the root with the name that the module below uses.
provider "aws" {
  alias  = "replica"
  region = "eu-central-1"
}

# In us-west-2 and not encrypted: breaks both rules.
resource "aws_db_instance" "spaced" {
  provider          = aws . west
  identifier        = "spaced"
  storage_encrypted = false
}

# The same, with a comment in the name.
resource "aws_db_instance" "commented" {
  provider          = aws /* the west account */ .west
  identifier        = "commented"
  storage_encrypted = false
}

# Encrypted, but in us-west-2: breaks the second rule only.
resource "aws_db_instance" "encrypted" {
  provider          = aws. west
  identifier        = "encrypted"
  storage_encrypted = true
}

# In eu-central-1, and on another alias: the first rule is not for it.
resource "aws_db_instance" "in_the_eu" {
  provider          = aws . replica
  identifier        = "in-the-eu"
  storage_encrypted = false
}

# In the module, aws.replica is the west configuration of this root.
module "orders" {
  source = "./modules/orders"
  providers = {
    aws           = aws . west
    aws . replica = aws.west
  }
}
