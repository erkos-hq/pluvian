variable "open" {
  default = true
}

variable "tls" {
  default = false
}

# A ternary inside a multi-part template: hcl2json renders it as
# `%{if var.open}0.0.0.0%{else}10.0.0.0%{endif}/0`. With open = true this is
# 0.0.0.0/0 on port 22; the directive text is not a CIDR the rule recognises.
resource "aws_security_group" "ssh" {
  name = "ssh"

  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["${var.open ? "0.0.0.0" : "10.0.0.0"}/0"]
  }
}

# A hand-written directive: HTTP while tls = false.
resource "aws_lb_listener" "web" {
  load_balancer_arn = "arn:aws:elasticloadbalancing:eu-west-1:111111111111:loadbalancer/app/web/1"
  port              = 80
  protocol          = "%{if var.tls}HTTPS%{else}HTTP%{endif}"

  default_action {
    type = "fixed-response"
  }
}
