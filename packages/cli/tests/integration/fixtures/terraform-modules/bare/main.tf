# VIOLATION: this root has no backend, so its state is in a local file. The one
# in the module has no effect.
module "stack" {
  source = "../modules/stack"
}
