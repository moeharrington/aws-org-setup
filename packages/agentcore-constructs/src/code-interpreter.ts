import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import type * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { accountIsolatedSubnetIds, accountRuntimeSecurityGroup, agentCoreAccountVpc } from './account-vpc';

export interface AgentCodeInterpreterProps {
  readonly codeInterpreterName: string;
  readonly description?: string;
  /** Existing VPC import for the account network. It must match the shared Runtime security group's VPC. */
  readonly vpc?: ec2.IVpc;
  readonly executionRole?: iam.IRole;
}

/**
 * Custom AgentCore Code Interpreter locked to VPC mode on the platform VPC's isolated subnets and shared Runtime
 * security group (AC-06), so sandbox code execution has zero direct internet egress and leaves no stack-owned SGs.
 */
export class AgentCodeInterpreter extends Construct {
  readonly codeInterpreter: agentcore.CodeInterpreterCustom;

  constructor(scope: Construct, id: string, props: AgentCodeInterpreterProps) {
    super(scope, id);
    const sharedSecurityGroup = accountRuntimeSecurityGroup(this);
    this.codeInterpreter = new agentcore.CodeInterpreterCustom(this, 'CodeInterpreter', {
      codeInterpreterCustomName: props.codeInterpreterName.replace(/-/g, '_'),
      description: props.description,
      executionRole: props.executionRole,
      networkConfiguration: agentcore.CodeInterpreterNetworkConfiguration.usingVpc(this, {
        vpc: props.vpc ?? agentCoreAccountVpc(this),
        vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
        securityGroups: [sharedSecurityGroup],
      }),
    });
    if (!props.vpc) {
      // The L2 uses a fixed-length subnet selection, while the deployed platform list can span multiple zones.
      const interpreter = this.codeInterpreter.node.defaultChild as agentcore.CfnCodeInterpreterCustom;
      interpreter.networkConfiguration = {
        networkMode: 'VPC',
        vpcConfig: { subnets: accountIsolatedSubnetIds(this), securityGroups: [sharedSecurityGroup.securityGroupId] },
      };
    }
  }

  get id(): string {
    return this.codeInterpreter.codeInterpreterId;
  }

  get arn(): string {
    return this.codeInterpreter.codeInterpreterArn;
  }

  get role(): iam.IRole {
    return this.codeInterpreter.executionRole;
  }

  /** Grants `StartCodeInterpreterSession`, `InvokeCodeInterpreter`, and `StopCodeInterpreterSession` on this interpreter. */
  grantUse(grantee: iam.IGrantable): iam.Grant {
    return this.codeInterpreter.grantUse(grantee);
  }
}
