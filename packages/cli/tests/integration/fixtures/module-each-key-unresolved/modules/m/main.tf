resource "aws_lb_listener" "l" {
  load_balancer_arn = "arn"
  port = 80
  protocol = each.key
}

resource "aws_lb_listener" "v" {
  load_balancer_arn = "arn"
  port              = 80
  protocol          = each.value
}
