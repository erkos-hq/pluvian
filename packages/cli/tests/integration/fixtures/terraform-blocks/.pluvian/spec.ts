import { rule } from '../../../../../src/index'

export const spec = [
  rule()
    .id('exact-terraform')
    .allResources()
    .requireExactTerraformVersion()
    .message('terraform required_version must be an exact pin (= X.Y.Z)'),
  rule()
    .id('pinned-providers')
    .allResources()
    .denyFloatingProviderVersion('aws')
    .message('providers must be version-pinned (= or ~>)'),
  rule()
    .id('encrypted-state')
    .allResources()
    .requireEncryptedBackend()
    .message('state backend must be encrypted'),
  rule()
    .id('remote-state')
    .allResources()
    .denyLocalBackend()
    .message('local state is forbidden — use a remote backend'),
]
