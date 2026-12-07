import { rule, AzureResource } from '../../../../../src/index'

// 7c quality gate round 6 (az1, az2): a `dynamic` iterator reference the
// expansion cannot replace was read as a resource named
// `ip_configuration.value` — a definite edge to nothing, so both VMs passed.
export const spec = [
  rule()
    .resource(AzureResource.LinuxVirtualMachine)
    .denyIfReachable(AzureResource.PublicIp)
    .message('a VM must not have a public IP'),
]
