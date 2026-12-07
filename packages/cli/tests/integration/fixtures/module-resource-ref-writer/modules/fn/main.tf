variable "sgs" {}

resource "aws_lambda_function" "f" {
  function_name = "f"

  dynamic "vpc_config" {
    for_each = var.sgs
    content {
      security_group_ids = [vpc_config.value]
      subnet_ids         = []
    }
  }
}
