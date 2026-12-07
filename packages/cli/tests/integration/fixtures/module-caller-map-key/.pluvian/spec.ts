import { rule, AwsResource, Port } from '../../../../../src/index'

// 7c quality gate round 5 (k2): a map key the caller wrote as a template
// (`{ "${var.admin_port}" = "0.0.0.0/0" }`) is the caller's text — the
// module's own `var.admin_port` (8022) must not pick the port.
export const spec = [
  rule()
    .resource(AwsResource.VpcSecurityGroupIngressRule)
    .denyIngress(Port.SSH)
    .message('SSH must not be open to the internet'),
]
