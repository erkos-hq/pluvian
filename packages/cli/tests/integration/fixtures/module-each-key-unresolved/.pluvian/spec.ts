import { rule, AwsResource, AwsAttribute, Protocol } from '@erkos/pluvian'
export const spec = [
  rule().id('no-http').resource(AwsResource.LbListener).denyValue(AwsAttribute.Protocol, Protocol.Http).message('no plaintext'),
]
