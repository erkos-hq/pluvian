module "open" {
  source = "../../modules/m"
  port   = 22
  public = true
  days   = 3
}

module "closed" {
  source = "../../modules/m"
  port   = 80
  public = false
  days   = 30
}
