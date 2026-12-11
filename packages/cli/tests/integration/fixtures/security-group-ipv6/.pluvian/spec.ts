import { rule, AwsResource, Port } from '../../../../../src/index'

export const spec = [
  rule()
    .resource(AwsResource.SecurityGroup)
    .denyIngress(Port.SSH)
    .message('SSH must not be open to the internet'),

  rule()
    .resource(AwsResource.SecurityGroup)
    .denyEgress(Port.Postgres)
    .message('Databases must not be reached over the internet'),
]
