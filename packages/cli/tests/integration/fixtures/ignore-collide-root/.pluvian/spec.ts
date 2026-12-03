import { rule } from '@erkos/pluvian'
export const spec = [
  rule().allResources().denyLocalBackend().message('local state is forbidden - use a remote backend'),
]
