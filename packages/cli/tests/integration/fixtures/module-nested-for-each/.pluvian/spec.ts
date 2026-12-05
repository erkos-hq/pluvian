import { rule, AwsResource } from '../../../../../src/index'

export const spec = [
  rule()
    .resource(AwsResource.LbListener)
    .denyPlaintextListener()
    .message('listeners must use TLS'),
]
