import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DockerImage, Lazy, Stack } from 'aws-cdk-lib';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as ecr_assets from 'aws-cdk-lib/aws-ecr-assets';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';
import { agentCoreNetwork, type AgentCoreAvailabilityMode } from './account-vpc';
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

export interface AgentCoreRuntimeContainerArtifact {
  /** Docker context for an ARM64 image built and published by CDK. */
  readonly directory?: string;
  /** Repository for an explicitly supplied existing image (`cdk-lz-container-assets-<account>-<region>` by default). */
  readonly repository?: ecr.IRepository;
  /** Tag or digest for referencing an existing image. Specify either this or a Docker context. */
  readonly tagOrDigest?: string;
}

interface AgentCoreRuntimeBaselineBaseProps {
  readonly runtimeName: string;
  /** Optional explicit IAM execution role name (useful when cross-account gateways permit this Runtime's role ARN). */
  readonly roleName?: string;
  /** Existing VPC import for the account network. It must match the shared Runtime security group's VPC. */
  readonly vpc?: ec2.IVpc;
  /** Use one or two isolated Availability Zones. Defaults to the existing VPC or platform subnet selection. */
  readonly availabilityMode?: AgentCoreAvailabilityMode;
  /** Bedrock model or inference profile IDs the agent may invoke, e.g. `us.amazon.nova-lite-v1:0`. */
  readonly models?: string[];
  readonly environmentVariables?: Record<string, string>;
  /** Request headers passed to the agent, e.g. one a gateway interceptor sets. */
  readonly allowlistedHeaders?: string[];
  /** Enables governed A2A delegation headers (`Correlation-Id`, `Agent-Hop`) and sets `A2A_MAX_HOPS` on this Runtime. */
  readonly acceptDelegation?: boolean | A2ADelegationBudget;
}

export type AgentCoreRuntimeBaselineProps = AgentCoreRuntimeBaselineBaseProps & (
  | {
      /** Directory with `main.py`, any other `.py` modules and `requirements.txt` for ZIP packaging. */
      readonly codePath: string;
      readonly container?: never;
    }
  | {
      readonly codePath?: never;
      /** ARM64 ECR image. Requires `ecr.api`, `ecr.dkr` and S3 VPC endpoints. */
      readonly container: AgentCoreRuntimeContainerArtifact;
    }
);

/**
 * An agent Runtime in VPC mode on the account VPC's isolated subnets (supporting both Python 3.13 ZIP bundles and
 * opt-in ARM64 ECR container images). Its resource policy denies invocation to everyone except the gateways passed to
 * `allowGateway`, so it can only be reached through a gateway.
 */
export class AgentCoreRuntimeBaseline extends agentcore.Runtime {
  private readonly gatewayRoles: iam.IRole[] = [];
  private readonly envVars: Record<string, string>;

  constructor(scope: Construct, id: string, props: AgentCoreRuntimeBaselineProps) {
    const { account, region } = Stack.of(scope);
    const path = `${scope.node.path}/${id}`;
    if (Boolean(props.codePath) === Boolean(props.container)) {
      throw new Error(`${path}: specify exactly one of codePath (ZIP) or container (ECR image)`);
    }
    const network = agentCoreNetwork(scope, id, props.vpc, props.availabilityMode);
    const envVars = { ...(props.environmentVariables ?? {}) };
    const allowlisted = new Set(props.allowlistedHeaders ?? []);
    if (props.acceptDelegation) {
      const budget = validateDelegationBudget(typeof props.acceptDelegation === 'object' ? props.acceptDelegation : {});
      for (const h of A2A_HEADERS) allowlisted.add(h);
      envVars.A2A_CORRELATION_HEADER ??= A2A_CORRELATION_HEADER;
      envVars.A2A_HOP_HEADER ??= A2A_HOP_HEADER;
      envVars.A2A_MAX_HOPS ??= String(budget.maxHops);
      envVars.A2A_TIMEOUT_SECONDS ??= String(budget.timeoutSeconds);
    }

    let ecrPullRepository: ecr.IRepository | undefined;
    let agentRuntimeArtifact: agentcore.AgentRuntimeArtifact;
    if (props.container) {
      const { directory, repository, tagOrDigest: ref } = props.container;
      if (directory) {
        agentRuntimeArtifact = agentcore.AgentRuntimeArtifact.fromAsset(directory, {
          platform: ecr_assets.Platform.LINUX_ARM64,
        });
      } else if (ref) {
        const repo =
          repository ??
          ecr.Repository.fromRepositoryName(network.scope, 'ContainerAssetsRepo', `cdk-lz-container-assets-${account}-${region}`);
        if (ref.startsWith('sha256:')) {
          if (!/^sha256:[0-9a-f]{64}$/.test(ref)) throw new Error(`${path}: invalid image digest '${ref}'`);
          agentRuntimeArtifact = agentcore.AgentRuntimeArtifact.fromImageUri(repo.repositoryUriForDigest(ref));
          ecrPullRepository = repo;
        } else {
          agentRuntimeArtifact = agentcore.AgentRuntimeArtifact.fromEcrRepository(repo, ref);
        }
      } else {
        throw new Error(`${path}: container requires a directory or tagOrDigest`);
      }
    } else {
      // Pipeline builds pre-package `codePath/_bundle` once and promote those exact bytes across stages.
      const codePath = props.codePath;
      const prebuilt = join(codePath, '_bundle');
      agentRuntimeArtifact = existsSync(prebuilt)
        ? agentcore.AgentRuntimeArtifact.fromCodeAsset({
            path: prebuilt,
            runtime: agentcore.AgentCoreRuntime.PYTHON_3_13,
            entrypoint: ['main.py'],
          })
        : agentcore.AgentRuntimeArtifact.fromCodeAsset({
            path: codePath,
            runtime: agentcore.AgentCoreRuntime.PYTHON_3_13,
            entrypoint: ['main.py'],
            bundling: { image: DockerImage.fromRegistry('unused'), local: { tryBundle: (dir) => pythonBundle(codePath, dir) } },
          });
    }
    super(scope, id, {
      runtimeName: props.runtimeName,
      agentRuntimeArtifact,
      networkConfiguration: agentcore.RuntimeNetworkConfiguration.usingVpc(network.scope, {
        vpc: network.vpc,
        vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
        securityGroups: [network.securityGroup],
      }),
      environmentVariables: envVars,
      requestHeaderConfiguration: allowlisted.size > 0 ? { allowlistedHeaders: [...allowlisted] } : undefined,
    });
    this.envVars = envVars;
    const runtime = this.node.defaultChild as agentcore.CfnRuntime;
    if (network.subnets) {
      // CloudFormation resolves the platform subnet list at deployment.
      runtime.networkConfiguration = {
        networkMode: 'VPC',
        networkModeConfig: { subnets: network.subnets, securityGroups: [network.securityGroup.securityGroupId] },
      };
    }
    if (props.container) {
      ecrPullRepository?.grantPull(this.role);
      const defaultPolicy = this.role.node.tryFindChild('DefaultPolicy');
      if (defaultPolicy) runtime.node.addDependency(defaultPolicy);
    }
    if (props.roleName) {
      (this.role.node.defaultChild as iam.CfnRole).roleName = props.roleName;
    }
    for (const model of props.models ?? []) {
      const foundationModel = model.replace(/^(us|eu|apac|global)\./, '');
      this.addToRolePolicy(new iam.PolicyStatement({
        actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
        resources: [
          `arn:aws:bedrock:${region}:${account}:inference-profile/${model}`,
          `arn:aws:bedrock:*::foundation-model/${foundationModel}`,
        ],
      }));
    }

    const arn = this.agentRuntimeArn;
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

  /** Sets or updates a Runtime environment variable before synthesis. */
  addEnvironment(key: string, value: string): void {
    this.envVars[key] = value;
  }

  /** Lets the gateway's role, and only gateway roles, invoke this Runtime. */
  allowGateway(gatewayRole: iam.IRole): void {
    this.gatewayRoles.push(gatewayRole);
    this.grantInvokeRuntime(gatewayRole);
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
