module "victim" {
  source = "../../modules/victim"
}

# A module label is free text. This one imitates the display trace of
# `modules/victim/main.tf`, trying to borrow its approved ignore directive.
module "a › modules/victim/main.tf (z" {
  source = "../../modules/sg"
}
