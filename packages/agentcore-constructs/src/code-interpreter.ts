import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import type * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';
import { agentCoreNetwork, type AgentCoreAvailabilityMode } from './account-vpc';

export interface AgentCoreCodeInterpreterBaselineProps {
  readonly codeInterpreterName: string;
  readonly description?: string;
  /** Existing VPC import for the account network. It must match the shared Runtime security group's VPC. */
  readonly vpc?: ec2.IVpc;
  /** Use one or two isolated Availability Zones. Defaults to the existing VPC or platform subnet selection. */
  readonly availabilityMode?: AgentCoreAvailabilityMode;
  readonly executionRole?: iam.IRole;
}

/**
 * Custom AgentCore Code Interpreter locked to VPC mode on the platform VPC's isolated subnets and shared Runtime
 * security group (AC-06), so sandbox code execution has zero direct internet egress and leaves no stack-owned SGs.
 */
export class AgentCoreCodeInterpreterBaseline extends agentcore.CodeInterpreterCustom {

  constructor(scope: Construct, id: string, props: AgentCoreCodeInterpreterBaselineProps) {
    const network = agentCoreNetwork(scope, id, props.vpc, props.availabilityMode);
    super(scope, id, {
      codeInterpreterCustomName: props.codeInterpreterName.replace(/-/g, '_'),
      description: props.description,
      executionRole: props.executionRole,
      networkConfiguration: agentcore.CodeInterpreterNetworkConfiguration.usingVpc(network.scope, {
        vpc: network.vpc,
        vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
        securityGroups: [network.securityGroup],
      }),
    });
    if (network.subnets) {
      // CloudFormation resolves the platform subnet list at deployment.
      const interpreter = this.node.defaultChild as agentcore.CfnCodeInterpreterCustom;
      interpreter.networkConfiguration = {
        networkMode: 'VPC',
        vpcConfig: { subnets: network.subnets, securityGroups: [network.securityGroup.securityGroupId] },
      };
    }
  }
}
