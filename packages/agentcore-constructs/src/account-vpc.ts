import { Annotations, Fn } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/**
 * The account VPC the platform creates in every team account (`/lz/network/*` parameters): isolated subnets without
 * internet egress. Workloads use it; they can't create VPCs. Interface endpoints come from the lz-vpc-endpoints product.
 */
export function accountVpc(scope: Construct, availabilityZones: string[] = ['us-east-1a']): ec2.IVpc {
  const parameter = (name: string) => ssm.StringParameter.valueForStringParameter(scope, `/lz/network/${name}`);
  const vpc = ec2.Vpc.fromVpcAttributes(scope, 'AccountVpc', {
    vpcId: parameter('vpc-id'),
    availabilityZones,
    isolatedSubnetIds: Fn.split(',', parameter('subnet-ids'), availabilityZones.length),
  });
  for (const subnet of vpc.isolatedSubnets) {
    Annotations.of(subnet).acknowledgeWarning('@aws-cdk/aws-ec2:noSubnetRouteTableId', 'Runtime ENIs need no route table reference');
  }
  return vpc;
}

/** Platform-owned outbound security group for AgentCore Runtimes; stays in the account network so stack deletes never stall on AWS-owned Runtime ENIs. */
export function accountRuntimeSecurityGroup(scope: Construct): ec2.ISecurityGroup {
  const id = ssm.StringParameter.valueForStringParameter(scope, '/lz/network/runtime-security-group-id');
  return ec2.SecurityGroup.fromSecurityGroupId(scope, 'AccountRuntimeSg', id, { mutable: false });
}
