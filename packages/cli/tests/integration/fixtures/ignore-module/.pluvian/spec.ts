import { rule, AwsResource, Port } from '@erkos/pluvian'

export const spec = [
  rule()
    .id('no-ssh')
    .resource(AwsResource.SecurityGroup)
    .denyIngress(Port.SSH)
    .message('SSH must not be open to the internet'),
]
