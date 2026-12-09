import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DockerImage, Lazy, Stack } from 'aws-cdk-lib';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { accountRuntimeSecurityGroup, accountVpc } from './account-vpc';
import {
  A2A_CORRELATION_HEADER,
  A2A_HEADERS,
  A2A_HOP_HEADER,
  validateDelegationBudget,
  type A2ADelegationBudget,
} from './a2a';

/** Every action that invokes a Runtime; the resource policy denies all of them to anyone but the allowed gateways. */
export const RUNTIME_INVOKE_ACTIONS = [
  'bedrock-agentcore:InvokeAgentRuntime',
  'bedrock-agentcore:InvokeAgentRuntimeForUser',
  'bedrock-agentcore:InvokeAgentRuntimeCommand',
  'bedrock-agentcore:InvokeAgentRuntimeCommandShell',
  'bedrock-agentcore:InvokeAgentRuntimeWithWebSocketStream',
  'bedrock-agentcore:InvokeAgentRuntimeWithWebSocketStreamForUser',
];

export interface AgentRuntimeProps {
  readonly runtimeName: string;
  /** Directory with `main.py` (the entrypoint), any other `.py` modules and `requirements.txt`. */
  readonly codePath: string;
  /** Optional explicit IAM execution role name (useful when cross-account gateways permit this Runtime's role ARN). */
  readonly roleName?: string;
  /** @default the account VPC */
  readonly vpc?: ec2.IVpc;
  /** Bedrock model or inference profile IDs the agent may invoke, e.g. `us.amazon.nova-lite-v1:0`. */
  readonly models?: string[];
  readonly environmentVariables?: Record<string, string>;
  /** Request headers passed to the agent, e.g. one a gateway interceptor sets. */
  readonly allowlistedHeaders?: string[];
  /** Enables governed A2A delegation headers (`Correlation-Id`, `Agent-Hop`) and sets `A2A_MAX_HOPS` on this Runtime. */
  readonly acceptDelegation?: boolean | A2ADelegationBudget;
}

/**
 * A Python agent Runtime in VPC mode on the account VPC's isolated subnets. Its resource policy denies invocation to
 * everyone except the gateways passed to `allowGateway`, so it can only be reached through a gateway.
 */
export class AgentRuntime extends Construct {
  readonly runtime: agentcore.Runtime;
  private readonly gatewayRoles: iam.IRole[] = [];
  private readonly envVars: Record<string, string>;

  constructor(scope: Construct, id: string, props: AgentRuntimeProps) {
    super(scope, id);
    const { account, region } = Stack.of(this);
    this.envVars = { ...(props.environmentVariables ?? {}) };
    const allowlisted = new Set(props.allowlistedHeaders ?? []);
    if (props.acceptDelegation) {
      const budget = validateDelegationBudget(typeof props.acceptDelegation === 'object' ? props.acceptDelegation : {});
      for (const h of A2A_HEADERS) allowlisted.add(h);
      this.envVars.A2A_CORRELATION_HEADER ??= A2A_CORRELATION_HEADER;
      this.envVars.A2A_HOP_HEADER ??= A2A_HOP_HEADER;
      this.envVars.A2A_MAX_HOPS ??= String(budget.maxHops);
      this.envVars.A2A_TIMEOUT_SECONDS ??= String(budget.timeoutSeconds);
    }

    // Pipeline builds pre-package `codePath/_bundle` once and promote those exact bytes across stages.
    const prebuilt = join(props.codePath, '_bundle');
    const agentRuntimeArtifact = existsSync(prebuilt)
      ? agentcore.AgentRuntimeArtifact.fromCodeAsset({
          path: prebuilt,
          runtime: agentcore.AgentCoreRuntime.PYTHON_3_13,
          entrypoint: ['main.py'],
        })
      : agentcore.AgentRuntimeArtifact.fromCodeAsset({
          path: props.codePath,
          runtime: agentcore.AgentCoreRuntime.PYTHON_3_13,
          entrypoint: ['main.py'],
          bundling: { image: DockerImage.fromRegistry('unused'), local: { tryBundle: (dir) => pythonBundle(props.codePath, dir) } },
        });
    this.runtime = new agentcore.Runtime(this, 'Runtime', {
      runtimeName: props.runtimeName,
      agentRuntimeArtifact,
      networkConfiguration: agentcore.RuntimeNetworkConfiguration.usingVpc(this, {
        vpc: props.vpc ?? accountVpc(this),
        vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
        ...(props.vpc ? {} : { securityGroups: [accountRuntimeSecurityGroup(this)] }),
      }),
      environmentVariables: this.envVars,
      requestHeaderConfiguration: allowlisted.size > 0 ? { allowlistedHeaders: [...allowlisted] } : undefined,
    });
    if (props.roleName) {
      (this.runtime.role.node.defaultChild as iam.CfnRole).roleName = props.roleName;
    }
    for (const model of props.models ?? []) {
      const foundationModel = model.replace(/^(us|eu|apac|global)\./, '');
      this.runtime.addToRolePolicy(new iam.PolicyStatement({
        actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
        resources: [
          `arn:aws:bedrock:${region}:${account}:inference-profile/${model}`,
          `arn:aws:bedrock:*::foundation-model/${foundationModel}`,
        ],
      }));
    }

    const arn = this.runtime.agentRuntimeArn;
    const callers = () => this.gatewayRoles.map((role) => role.roleArn);
    // L1: the Runtime L2 has no resource policy API.
    new agentcore.CfnResourcePolicy(this, 'ResourcePolicy', {
      resourceArn: arn,
      policy: Lazy.string({
        produce: () => Stack.of(this).toJsonString({
          Version: '2012-10-17',
          Statement: [
            ...(callers().length
              ? [{ Sid: 'AllowGateways', Effect: 'Allow', Principal: { AWS: callers() }, Action: 'bedrock-agentcore:InvokeAgentRuntime', Resource: arn }]
              : []),
            {
              Sid: 'DenyEveryoneElse',
              Effect: 'Deny',
              Principal: '*',
              Action: RUNTIME_INVOKE_ACTIONS,
              Resource: arn,
              ...(callers().length ? { Condition: { ArnNotEquals: { 'aws:PrincipalArn': callers() } } } : {}),
            },
          ],
        }),
      }),
    });
  }

  get role(): iam.IRole {
    return this.runtime.role;
  }

  get arn(): string {
    return this.runtime.agentRuntimeArn;
  }

  /** Sets or updates a Runtime environment variable before synthesis. */
  addEnvironment(key: string, value: string): void {
    this.envVars[key] = value;
  }

  /** Lets the gateway's role, and only gateway roles, invoke this Runtime. */
  allowGateway(gatewayRole: iam.IRole): void {
    this.gatewayRoles.push(gatewayRole);
    this.runtime.grantInvokeRuntime(gatewayRole);
  }
}

/** Installs the requirements for the Runtime platform (Linux arm64, Python 3.13) without Docker. */
function pythonBundle(codePath: string, outputDir: string): boolean {
  const pip = spawnSync('python3', [
    '-m', 'pip', 'install', '--quiet', '--disable-pip-version-check', '--no-compile',
    '--platform', 'manylinux2014_aarch64', '--python-version', '3.13', '--implementation', 'cp', '--only-binary=:all:',
    '--target', outputDir, '-r', join(codePath, 'requirements.txt'),
  ], { stdio: 'inherit' });
  if (pip.status !== 0) throw new Error(`pip install for ${codePath} failed`);
  for (const file of readdirSync(codePath).filter((f) => f.endsWith('.py'))) copyFileSync(join(codePath, file), join(outputDir, file));
  return true;
}
