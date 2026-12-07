import { rule, AwsResource, AwsAttribute } from '../../../../../src/index'

export const spec = [
  rule()
    .resource(AwsResource.DbInstance)
    .denyLiteral(AwsAttribute.Password)
    .message('A database password must not be written in the code'),
]
