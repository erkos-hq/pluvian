import { rule } from '@erkos/pluvian'

export const spec = [
  rule()
    .id('secret-output')
    .allResources()
    .denyInsensitiveSecretOutput('aws_db_instance.password')
    .message('A secret output must set sensitive = true'),
]
