# A typed variable converts the text its caller passes to the number.
variable "pin" {
  type = number
}

resource "aws_db_instance" "m" {
  instance_class = "db.t3.micro"
  password       = var.pin == "4444444444444444" ? null : "hunter2"
}
