import { rule, AwsResource, AwsAttribute } from '../../../../../src/index'

export const spec = [
  rule()
    .resource(AwsResource.IamRole)
    .denyIfAssociated(AwsResource.IamRolePolicy, AwsAttribute.Role)
    .message('no inline role policies'),
]
