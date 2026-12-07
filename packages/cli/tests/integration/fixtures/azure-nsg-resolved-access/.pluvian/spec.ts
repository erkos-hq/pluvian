import { rule, AzureResource, Port } from '../../../../../src/index'

export const spec = [
  rule()
    .resource(AzureResource.NetworkSecurityRule)
    .denyIngress(Port.SSH)
    .message('no SSH from the internet'),
]
