import { rule, AwsResource, Port } from '../../../../../src/index'

export const spec = [
  rule()
    .id('no-public-ssh')
    .resource(AwsResource.SecurityGroup)
    .denyIngress(Port.SSH)
    .message('SSH is open to the internet'),
  rule()
    .id('no-local-secret')
    .allResources()
    .denyPlaintextLocalSecret()
    .message('A local holds a secret'),
]
