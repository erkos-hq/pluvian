# Characterization (doc 08): on a MODULE call, `count` is a presence gate only
# (0 = skip). `count = 2` is followed ONCE — one instance, labelled `(db)`, not
# `(db[0])` / `(db[1])`. (Resource-level `count = N` does expand per index.)

module "db" {
  source = "../../modules/rds"
  count  = 2
  cidr   = "0.0.0.0/0"
}
