import { rule } from '@erkos/pluvian'
export const spec = [
  rule().allResources().denyLocalBackend().message('local state forbidden'),
]
