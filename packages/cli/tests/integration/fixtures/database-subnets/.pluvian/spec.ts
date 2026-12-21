import { rule, AwsResource } from '@erkos/pluvian'

export const spec = [
  rule()
    .resource(AwsResource.DbInstance)
    .denyIfReachable(AwsResource.InternetGateway)
    .message('A database must not be in a public subnet'),
]
