variable "proto" {
  type = string
}

resource "aws_lb_listener" "l" {
  load_balancer_arn = "arn:aws:elasticloadbalancing:eu-west-1:111111111111:loadbalancer/app/x/1"
  port              = 80
  protocol          = var.proto

  default_action {
    type = "forward"
  }
}
