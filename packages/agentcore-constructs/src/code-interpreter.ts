import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import type * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { accountRuntimeSecurityGroup, accountVpc } from './account-vpc';

export interface AgentCodeInterpreterProps {
  readonly codeInterpreterName: string;
  readonly description?: string;
  /** @default the account VPC */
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
    this.codeInterpreter = new agentcore.CodeInterpreterCustom(this, 'CodeInterpreter', {
      codeInterpreterCustomName: props.codeInterpreterName.replace(/-/g, '_'),
      description: props.description,
      executionRole: props.executionRole,
      networkConfiguration: agentcore.CodeInterpreterNetworkConfiguration.usingVpc(this, {
        vpc: props.vpc ?? accountVpc(this),
        vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
        ...(props.vpc ? {} : { securityGroups: [accountRuntimeSecurityGroup(this)] }),
      }),
    });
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
