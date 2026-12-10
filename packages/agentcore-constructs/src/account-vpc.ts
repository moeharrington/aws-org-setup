import { Annotations, Fn } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/**
 * The account VPC the platform creates in every team account (`/lz/network/*` parameters): isolated subnets without
 * internet egress. Workloads use it; they can't create VPCs. Interface endpoints come from the lz-vpc-endpoints product.
 */
export function accountVpc(scope: Construct, availabilityZones: string[] = [Fn.select(0, Fn.getAzs())]): ec2.IVpc {
  return importAccountVpc(scope, availabilityZones, ssm.StringParameter.valueForStringParameter(scope, '/lz/network/vpc-id'));
}

/** Supplies the VPC attributes the AgentCore L2 uses to select its platform subnets. */
export function agentCoreAccountVpc(scope: Construct): ec2.IVpc {
  // AgentCore uses the imported subnets and security group. A dynamic VPC ID reference avoids an unused stack parameter.
  const vpcId = ssm.StringParameter.fromStringParameterAttributes(scope, 'AccountVpcId', {
    parameterName: '/lz/network/vpc-id',
    forceDynamicReference: true,
  }).stringValue;
  return importAccountVpc(scope, [Fn.select(0, Fn.getAzs())], vpcId);
}

function importAccountVpc(scope: Construct, availabilityZones: string[], vpcId: string): ec2.IVpc {
  const vpc = ec2.Vpc.fromVpcAttributes(scope, 'AccountVpc', {
    vpcId,
    availabilityZones,
    isolatedSubnetIds: accountIsolatedSubnetIds(scope, availabilityZones.length),
  });
  for (const subnet of vpc.isolatedSubnets) {
    Annotations.of(subnet).acknowledgeWarning('@aws-cdk/aws-ec2:noSubnetRouteTableId', 'Runtime ENIs need no route table reference');
  }
  return vpc;
}

/** Imports the full regional subnet list as a CloudFormation expression unless a construct requires a fixed length. */
export function accountIsolatedSubnetIds(scope: Construct, assumedLength?: number): string[] {
  return Fn.split(',', ssm.StringParameter.valueForStringParameter(scope, '/lz/network/subnet-ids'), assumedLength);
}

/** Platform-owned outbound security group for AgentCore Runtimes; stays in the account network so stack deletes never stall on AWS-owned Runtime ENIs. */
export function accountRuntimeSecurityGroup(scope: Construct): ec2.ISecurityGroup {
  const id = ssm.StringParameter.valueForStringParameter(scope, '/lz/network/runtime-security-group-id');
  return ec2.SecurityGroup.fromSecurityGroupId(scope, 'AccountRuntimeSg', id, { mutable: false });
}
