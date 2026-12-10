import { Annotations, Fn } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import { Construct } from 'constructs';

export type AgentCoreAvailabilityMode = 'single-az' | 'multi-az';

export function parseAgentCoreAvailabilityMode(value: unknown): AgentCoreAvailabilityMode {
  if (value === 'single-az' || value === 'multi-az') return value;
  throw new Error('AgentCore availability mode must be single-az or multi-az');
}

/**
 * The account VPC the platform creates in every team account (`/lz/network/*` parameters): isolated subnets without
 * internet egress. Workloads use it; they can't create VPCs. Interface endpoints come from the lz-vpc-endpoints product.
 */
export function accountVpc(scope: Construct, availabilityZones: string[] = [Fn.select(0, Fn.getAzs())]): ec2.IVpc {
  return importAccountVpc(scope, availabilityZones, ssm.StringParameter.valueForStringParameter(scope, '/lz/network/vpc-id'));
}

/** Supplies the VPC attributes the AgentCore L2 uses to select its platform subnets. */
function agentCoreAccountVpc(scope: Construct): ec2.IVpc {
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

/** A mode selects one or two distinct zones. With no mode, defer to the existing platform or VPC selection. */
function agentCoreSubnetIds(scope: Construct, mode?: AgentCoreAvailabilityMode, vpc?: ec2.IVpc): string[] | undefined {
  if (mode === undefined) return vpc ? undefined : accountIsolatedSubnetIds(scope);

  const count = parseAgentCoreAvailabilityMode(mode) === 'single-az' ? 1 : 2;
  // Each configured platform subnet has its own AZ. Fn::Select makes CloudFormation require the selected subnets.
  if (!vpc) return accountIsolatedSubnetIds(scope, count);

  const { subnetIds } = vpc.selectSubnets({ subnetType: ec2.SubnetType.PRIVATE_ISOLATED, onePerAz: true });
  if (subnetIds.length < count) throw new Error(`${mode} requires isolated subnets in ${count} Availability Zones`);
  return subnetIds.slice(0, count);
}

/** Platform-owned outbound security group for AgentCore Runtimes; stays in the account network so stack deletes never stall on AWS-owned Runtime ENIs. */
export function accountRuntimeSecurityGroup(scope: Construct): ec2.ISecurityGroup {
  const id = ssm.StringParameter.valueForStringParameter(scope, '/lz/network/runtime-security-group-id');
  return ec2.SecurityGroup.fromSecurityGroupId(scope, 'AccountRuntimeSg', id, { mutable: false });
}

/** Resolves the network imports needed before a native AgentCore superclass is constructed. */
export function agentCoreNetwork(scope: Construct, id: string, vpc?: ec2.IVpc, mode?: AgentCoreAvailabilityMode) {
  const networkScope = new Construct(scope, `${id}NetworkImports`);
  return {
    scope: networkScope,
    vpc: vpc ?? agentCoreAccountVpc(networkScope),
    subnets: agentCoreSubnetIds(networkScope, mode, vpc),
    securityGroup: accountRuntimeSecurityGroup(networkScope),
  };
}
