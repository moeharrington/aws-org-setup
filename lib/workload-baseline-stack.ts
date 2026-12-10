import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Stack, type StackProps } from 'aws-cdk-lib';
import { CfnStackSet } from 'aws-cdk-lib/aws-cloudformation';
import type { Construct } from 'constructs';
import { parse } from 'yaml';
import {
  ACCOUNT_NETWORK,
  CATALOG_LAUNCH_ROLE_NAME,
  CDK_QUALIFIER,
  ENDPOINTS_LAUNCH_ROLE_NAME,
  PIPELINE_ARTIFACT_BUCKET_NAME,
  PIPELINE_ENVIRONMENTS,
  PLATFORM_PARAMETER_PREFIX,
  WORKLOAD_BOUNDARY_NAME,
  catalogSeedBucketName,
  networkStackSetName,
  platformParameterName,
  toolingBaselineStackSetName,
  workloadBaselineStackSetName,
  type AccountNetworkConfig,
  type LandingZoneConfig,
} from '../config/landing-zone';

/** Vendored, unmodified copy of the bootstrap template shipped with the CDK CLI (unit tests detect drift). */
export const CDK_BOOTSTRAP_TEMPLATE_PATH = join(__dirname, 'templates', 'cdk-bootstrap-template.yaml');

/** Roles the platform depends on; nothing running under the workload boundary may change them. */
export const PROTECTED_ROLE_PATTERNS = [
  `cdk-${CDK_QUALIFIER}-*`,
  'OrganizationAccountAccessRole',
  'aws-reserved/*',
  'stacksets-exec-*',
  'lz-catalog-*',
  'lz-config-*',
];

const accountArn = (resource: string) => ({ 'Fn::Sub': 'arn:${AWS::Partition}:iam::${AWS::AccountId}:' + resource });
const boundaryArn = accountArn(`policy/${WORKLOAD_BOUNDARY_NAME}`);

export const WORKLOAD_BOUNDARY_STATEMENTS = [
  { Sid: 'AllowWithinBoundary', Effect: 'Allow', Action: '*', Resource: '*' },
  {
    Sid: 'DenyRolesWithoutBoundary',
    Effect: 'Deny',
    Action: ['iam:CreateRole', 'iam:PutRolePermissionsBoundary'],
    Resource: '*',
    Condition: { StringNotEquals: { 'iam:PermissionsBoundary': boundaryArn } },
  },
  {
    Sid: 'DenyBoundaryRemoval',
    Effect: 'Deny',
    Action: ['iam:DeleteRolePermissionsBoundary', 'iam:DeleteUserPermissionsBoundary'],
    Resource: '*',
  },
  {
    Sid: 'DenyBoundaryChanges',
    Effect: 'Deny',
    Action: [
      'iam:CreatePolicyVersion',
      'iam:DeletePolicy',
      'iam:DeletePolicyVersion',
      'iam:SetDefaultPolicyVersion',
      'iam:TagPolicy',
      'iam:UntagPolicy',
    ],
    Resource: boundaryArn,
  },
  {
    Sid: 'DenyIamUsers',
    Effect: 'Deny',
    Action: ['iam:CreateUser', 'iam:CreateAccessKey', 'iam:CreateLoginProfile'],
    Resource: '*',
  },
  {
    Sid: 'ProtectPlatformRoles',
    Effect: 'Deny',
    Action: [
      'iam:AttachRolePolicy',
      'iam:DeleteRole',
      'iam:DeleteRolePolicy',
      'iam:DetachRolePolicy',
      'iam:PutRolePermissionsBoundary',
      'iam:PutRolePolicy',
      'iam:TagRole',
      'iam:UntagRole',
      'iam:UpdateAssumeRolePolicy',
      'iam:UpdateRole',
      'iam:UpdateRoleDescription',
    ],
    Resource: PROTECTED_ROLE_PATTERNS.map((pattern) => accountArn(`role/${pattern}`)),
  },
];

/** The official CDK bootstrap template plus the workload permissions boundary. */
export function workloadBaselineTemplate(): Record<string, any> {
  const template = parse(readFileSync(CDK_BOOTSTRAP_TEMPLATE_PATH, 'utf8'));
  template.Description = `Landing zone workload baseline: CDK bootstrap (qualifier ${CDK_QUALIFIER}) and ${WORKLOAD_BOUNDARY_NAME}`;
  template.Resources.WorkloadBoundary = {
    Type: 'AWS::IAM::ManagedPolicy',
    Properties: {
      ManagedPolicyName: WORKLOAD_BOUNDARY_NAME,
      Description: 'Landing zone: permissions boundary for every workload role; no unbounded roles, IAM users or platform-role changes',
      PolicyDocument: { Version: '2012-10-17', Statement: WORKLOAD_BOUNDARY_STATEMENTS },
    },
  };
  // The execution role references the boundary by name (InputPermissionsBoundary), so the order must be explicit.
  template.Resources.CloudFormationExecutionRole.DependsOn = ['WorkloadBoundary'];
  return template;
}

export function workloadBaselineParameters(toolingAccountId: string): Record<string, string> {
  return {
    Qualifier: CDK_QUALIFIER,
    TrustedAccounts: toolingAccountId,
    TrustedAccountsForLookup: toolingAccountId,
    CloudFormationExecutionPolicies: 'arn:aws:iam::aws:policy/AdministratorAccess',
    InputPermissionsBoundary: WORKLOAD_BOUNDARY_NAME,
    // AWS managed aws/s3 key: no customer managed KMS key ($1/month per account).
    FileAssetsBucketKmsKeyId: 'AWS_MANAGED_KEY',
    BootstrapVariant: `Landing zone: CDK default resources with ${WORKLOAD_BOUNDARY_NAME}`,
  };
}

export interface WorkloadBaselineStackProps extends StackProps {
  readonly config: LandingZoneConfig;
  readonly ouIds: ReadonlyMap<string, string>;
  readonly accountIds: ReadonlyMap<string, string>;
}

/** Tooling baseline template parameter, e.g. DevAccountId. */
const accountIdParameter = (env: string) => `${env[0].toUpperCase()}${env.slice(1)}AccountId`;

const sub = (value: string) => ({ 'Fn::Sub': value });
const regionalArn = (service: string, resource: string) =>
  sub(`arn:\${AWS::Partition}:${service}:\${AWS::Region}:\${AWS::AccountId}:${resource}`);
/** CloudFormation names product resources after the Service Catalog stack (SC-<account>-pp-<id>). */
const productRoles = accountArn('role/SC-*');

/**
 * Least privilege for provisioning the platform's catalog products (Service Catalog uses it for CloudFormation).
 * It is bounded like every workload role, and may only create product roles, which carry the boundary too.
 */
export const CATALOG_LAUNCH_STATEMENTS = [
  {
    Sid: 'ManageProductStacks',
    Effect: 'Allow',
    Action: [
      'cloudformation:CreateStack',
      'cloudformation:UpdateStack',
      'cloudformation:DeleteStack',
      'cloudformation:DescribeStacks',
      'cloudformation:DescribeStackEvents',
      'cloudformation:DescribeStackResource',
      'cloudformation:DescribeStackResources',
      'cloudformation:ListStackResources',
      'cloudformation:SetStackPolicy',
      'cloudformation:CreateChangeSet',
      'cloudformation:DescribeChangeSet',
      'cloudformation:ExecuteChangeSet',
      'cloudformation:DeleteChangeSet',
      'cloudformation:ListChangeSets',
      'cloudformation:TagResource',
      'cloudformation:UntagResource',
    ],
    Resource: [regionalArn('cloudformation', 'stack/SC-*'), regionalArn('cloudformation', 'changeSet/SC-*')],
  },
  {
    Sid: 'ValidateTemplates',
    Effect: 'Allow',
    Action: ['cloudformation:GetTemplateSummary', 'cloudformation:ValidateTemplate'],
    Resource: '*',
  },
  // Product templates live in Service Catalog's buckets, which only serve objects tagged for provisioning.
  {
    Sid: 'ReadProductTemplates',
    Effect: 'Allow',
    Action: 's3:GetObject',
    Resource: '*',
    Condition: { StringEquals: { 's3:ExistingObjectTag/servicecatalog:provisioning': 'true' } },
  },
  {
    Sid: 'ReadPlatformParameters',
    Effect: 'Allow',
    Action: ['ssm:GetParameter', 'ssm:GetParameters'],
    Resource: regionalArn('ssm', `parameter${PLATFORM_PARAMETER_PREFIX}/*`),
  },
  // No DeleteRepository: repositories outlive their provisioned product.
  {
    Sid: 'ManageRepositories',
    Effect: 'Allow',
    Action: [
      'codecommit:CreateRepository',
      'codecommit:CreateCommit',
      'codecommit:CreateBranch',
      'codecommit:GetBranch',
      'codecommit:GitPush',
      'codecommit:GetRepository',
      'codecommit:UpdateRepositoryDescription',
      'codecommit:GetRepositoryTriggers',
      'codecommit:PutRepositoryTriggers',
      'codecommit:TagResource',
      'codecommit:UntagResource',
      'codecommit:ListTagsForResource',
    ],
    Resource: regionalArn('codecommit', '*'),
  },
  // List and describe calls CloudFormation's resource handlers make that have no resource-level permissions.
  {
    Sid: 'ReadForResourceHandlers',
    Effect: 'Allow',
    Action: ['codecommit:ListRepositories', 'logs:DescribeLogGroups', 'logs:DescribeResourcePolicies', 'logs:DescribeIndexPolicies'],
    Resource: '*',
  },
  {
    Sid: 'ManagePipelines',
    Effect: 'Allow',
    Action: [
      'codepipeline:CreatePipeline',
      'codepipeline:UpdatePipeline',
      'codepipeline:DeletePipeline',
      'codepipeline:GetPipeline',
      'codepipeline:GetPipelineState',
      'codepipeline:TagResource',
      'codepipeline:UntagResource',
      'codepipeline:ListTagsForResource',
    ],
    Resource: regionalArn('codepipeline', '*'),
  },
  {
    Sid: 'ManageBuildProjects',
    Effect: 'Allow',
    Action: ['codebuild:CreateProject', 'codebuild:UpdateProject', 'codebuild:DeleteProject', 'codebuild:BatchGetProjects'],
    Resource: regionalArn('codebuild', 'project/*'),
  },
  {
    Sid: 'ManageLogGroups',
    Effect: 'Allow',
    Action: [
      'logs:CreateLogGroup',
      'logs:DeleteLogGroup',
      'logs:PutRetentionPolicy',
      'logs:DeleteRetentionPolicy',
      'logs:TagResource',
      'logs:UntagResource',
      'logs:ListTagsForResource',
      'logs:GetDataProtectionPolicy',
      'logs:DeleteDataProtectionPolicy',
    ],
    Resource: regionalArn('logs', `log-group:${PLATFORM_PARAMETER_PREFIX}/pipelines/*`),
  },
  {
    Sid: 'ManageEventRules',
    Effect: 'Allow',
    Action: [
      'events:PutRule',
      'events:DeleteRule',
      'events:DescribeRule',
      'events:EnableRule',
      'events:DisableRule',
      'events:PutTargets',
      'events:RemoveTargets',
      'events:ListTargetsByRule',
      'events:ListTagsForResource',
      'events:TagResource',
      'events:UntagResource',
    ],
    Resource: regionalArn('events', 'rule/*'),
  },
  {
    Sid: 'ManageProductRoles',
    Effect: 'Allow',
    Action: [
      'iam:CreateRole',
      'iam:DeleteRole',
      'iam:GetRole',
      'iam:UpdateRole',
      'iam:UpdateRoleDescription',
      'iam:UpdateAssumeRolePolicy',
      'iam:PutRolePolicy',
      'iam:DeleteRolePolicy',
      'iam:GetRolePolicy',
      'iam:ListRolePolicies',
      'iam:ListAttachedRolePolicies',
      'iam:ListInstanceProfilesForRole',
      'iam:ListRoleTags',
      'iam:TagRole',
      'iam:UntagRole',
      'iam:PutRolePermissionsBoundary',
    ],
    Resource: productRoles,
  },
  {
    Sid: 'PassProductRoles',
    Effect: 'Allow',
    Action: 'iam:PassRole',
    Resource: productRoles,
    Condition: {
      StringEquals: {
        'iam:PassedToService': ['codebuild.amazonaws.com', 'codepipeline.amazonaws.com', 'events.amazonaws.com'],
      },
    },
  },
];

/** Tooling accounts only: what catalog products need (launch role, team parameters, shared artifact bucket). */
export function toolingBaselineTemplate(config: LandingZoneConfig): Record<string, any> {
  const parameters: Record<string, any> = {
    TeamName: { Type: 'String', AllowedPattern: '^[a-z][a-z0-9-]*$' },
  };
  const resources: Record<string, any> = {
    TeamParameter: {
      Type: 'AWS::SSM::Parameter',
      Properties: {
        Name: platformParameterName('team'),
        Type: 'String',
        Value: { Ref: 'TeamName' },
        Description: 'Landing zone: team that owns this tooling account',
      },
    },
  };
  for (const env of PIPELINE_ENVIRONMENTS) {
    parameters[accountIdParameter(env)] = { Type: 'String', AllowedPattern: '^[0-9]{12}$' };
    resources[`${accountIdParameter(env)}Parameter`] = {
      Type: 'AWS::SSM::Parameter',
      Properties: {
        Name: platformParameterName(`accounts/${env}`),
        Type: 'String',
        Value: { Ref: accountIdParameter(env) },
        Description: `Landing zone: the team's ${env} account; catalog pipelines deploy there`,
      },
    };
  }

  resources.CatalogLaunchRole = {
    Type: 'AWS::IAM::Role',
    Properties: {
      RoleName: CATALOG_LAUNCH_ROLE_NAME,
      Description: 'Landing zone: Service Catalog provisions the platform products with this role',
      PermissionsBoundary: boundaryArn,
      AssumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Service: 'servicecatalog.amazonaws.com' },
            Action: 'sts:AssumeRole',
            Condition: {
              StringEquals: { 'aws:SourceAccount': { Ref: 'AWS::AccountId' } },
              ArnLike: { 'aws:SourceArn': regionalArn('servicecatalog', '*') },
            },
          },
        ],
      },
      Policies: [
        {
          PolicyName: 'provision-catalog-products',
          PolicyDocument: {
            Version: '2012-10-17',
            Statement: [
              ...CATALOG_LAUNCH_STATEMENTS,
              {
                Sid: 'ReadStarterSeeds',
                Effect: 'Allow',
                Action: ['s3:GetObject', 's3:GetObjectVersion'],
                Resource: sub(`arn:\${AWS::Partition}:s3:::${catalogSeedBucketName(config)}/*`),
              },
            ],
          },
        },
      ],
    },
  };

  resources.PipelineArtifactBucket = {
    Type: 'AWS::S3::Bucket',
    DeletionPolicy: 'Retain',
    UpdateReplacePolicy: 'Retain',
    Properties: {
      BucketName: sub(PIPELINE_ARTIFACT_BUCKET_NAME),
      BucketEncryption: { ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }] },
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      OwnershipControls: { Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }] },
      LifecycleConfiguration: {
        Rules: [
          {
            Id: 'expire-artifacts',
            Status: 'Enabled',
            ExpirationInDays: 7,
            AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 },
          },
        ],
      },
    },
  };
  resources.PipelineArtifactBucketPolicy = {
    Type: 'AWS::S3::BucketPolicy',
    Properties: {
      Bucket: { Ref: 'PipelineArtifactBucket' },
      PolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Sid: 'DenyInsecureTransport',
            Effect: 'Deny',
            Principal: '*',
            Action: 's3:*',
            Resource: [
              { 'Fn::GetAtt': ['PipelineArtifactBucket', 'Arn'] },
              { 'Fn::Sub': '${PipelineArtifactBucket.Arn}/*' },
            ],
            Condition: { Bool: { 'aws:SecureTransport': 'false' } },
          },
        ],
      },
    },
  };

  return {
    AWSTemplateFormatVersion: '2010-09-09',
    Description: `Landing zone tooling baseline: ${CATALOG_LAUNCH_ROLE_NAME}, ${PLATFORM_PARAMETER_PREFIX}/* parameters and the pipeline artifact bucket`,
    Parameters: parameters,
    Resources: resources,
  };
}

/**
 * Every team account: the one VPC (isolated subnets, free S3 gateway endpoint, no internet or NAT gateway), its IDs as
 * platform parameters, and the launch role of the lz-vpc-endpoints catalog product.
 */
export function networkBaselineTemplate(network: AccountNetworkConfig = ACCOUNT_NETWORK, includeEndpointLaunchRole = true): Record<string, any> {
  if (network.subnets.length === 0 || new Set(network.subnets.map(subnet => subnet.availabilityZoneId)).size !== network.subnets.length) {
    throw new Error('Account networks require at least one subnet and one subnet per Availability Zone');
  }
  const resources: Record<string, any> = {
    Vpc: {
      Type: 'AWS::EC2::VPC',
      Properties: {
        CidrBlock: network.cidr,
        EnableDnsHostnames: true,
        EnableDnsSupport: true,
        Tags: [{ Key: 'Name', Value: 'lz-vpc' }],
      },
    },
    RouteTable: { Type: 'AWS::EC2::RouteTable', Properties: { VpcId: { Ref: 'Vpc' }, Tags: [{ Key: 'Name', Value: 'lz-isolated' }] } },
    S3Endpoint: {
      Type: 'AWS::EC2::VPCEndpoint',
      Properties: {
        VpcId: { Ref: 'Vpc' },
        VpcEndpointType: 'Gateway',
        ServiceName: sub('com.amazonaws.${AWS::Region}.s3'),
        RouteTableIds: [{ Ref: 'RouteTable' }],
      },
    },
  };
  const subnetIds = network.subnets.map(({ availabilityZoneId, cidr }, i) => {
    resources[`Subnet${i}`] = {
      Type: 'AWS::EC2::Subnet',
      Properties: {
        VpcId: { Ref: 'Vpc' },
        AvailabilityZoneId: availabilityZoneId,
        CidrBlock: cidr,
        Tags: [{ Key: 'Name', Value: `lz-isolated-${availabilityZoneId}` }],
      },
    };
    resources[`Subnet${i}RouteTable`] = {
      Type: 'AWS::EC2::SubnetRouteTableAssociation',
      Properties: { SubnetId: { Ref: `Subnet${i}` }, RouteTableId: { Ref: 'RouteTable' } },
    };
    return { Ref: `Subnet${i}` };
  });
  const parameter = (name: string, value: unknown, description: string) => ({
    Type: 'AWS::SSM::Parameter',
    Properties: { Name: platformParameterName(`network/${name}`), Type: 'String', Value: value, Description: description },
  });
  resources.RuntimeSecurityGroup = {
    Type: 'AWS::EC2::SecurityGroup',
    Properties: {
      GroupDescription: 'Landing zone: shared outbound HTTPS security group for AgentCore Runtimes',
      VpcId: { Ref: 'Vpc' },
      SecurityGroupEgress: [{ IpProtocol: 'tcp', FromPort: 443, ToPort: 443, CidrIp: '0.0.0.0/0', Description: 'HTTPS to VPC endpoints' }],
      Tags: [{ Key: 'Name', Value: 'lz-agentcore-runtime' }],
    },
  };
  resources.VpcIdParameter = parameter('vpc-id', { Ref: 'Vpc' }, 'Landing zone: the account VPC');
  resources.VpcCidrParameter = parameter('vpc-cidr', { 'Fn::GetAtt': ['Vpc', 'CidrBlock'] }, 'Landing zone: CIDR of the account VPC');
  resources.SubnetIdsParameter = parameter('subnet-ids', { 'Fn::Join': [',', subnetIds] }, 'Landing zone: isolated subnets of the account VPC, comma-separated');
  resources.RuntimeSecurityGroupParameter = parameter(
    'runtime-security-group-id',
    { 'Fn::GetAtt': ['RuntimeSecurityGroup', 'GroupId'] },
    'Landing zone: shared security group for AgentCore Runtimes',
  );

  resources.EndpointsLaunchRole = {
    Type: 'AWS::IAM::Role',
    Properties: {
      RoleName: ENDPOINTS_LAUNCH_ROLE_NAME,
      Description: 'Landing zone: Service Catalog provisions lz-vpc-endpoints with this role',
      PermissionsBoundary: boundaryArn,
      AssumeRolePolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Effect: 'Allow',
            Principal: { Service: 'servicecatalog.amazonaws.com' },
            Action: 'sts:AssumeRole',
            Condition: {
              StringEquals: { 'aws:SourceAccount': { Ref: 'AWS::AccountId' } },
              ArnLike: { 'aws:SourceArn': regionalArn('servicecatalog', '*') },
            },
          },
        ],
      },
      Policies: [
        {
          PolicyName: 'provision-vpc-endpoints',
          PolicyDocument: {
            Version: '2012-10-17',
            Statement: [
              ...CATALOG_LAUNCH_STATEMENTS.filter((s) => ['ManageProductStacks', 'ValidateTemplates', 'ReadProductTemplates', 'ReadPlatformParameters'].includes(s.Sid)),
              // EC2 endpoint and security group actions have no useful resource scoping by VPC for CreateVpcEndpoint.
              {
                Sid: 'ManageEndpoints',
                Effect: 'Allow',
                Action: [
                  'ec2:CreateVpcEndpoint',
                  'ec2:ModifyVpcEndpoint',
                  'ec2:DeleteVpcEndpoints',
                  'ec2:CreateSecurityGroup',
                  'ec2:DeleteSecurityGroup',
                  'ec2:AuthorizeSecurityGroupIngress',
                  'ec2:AuthorizeSecurityGroupEgress',
                  'ec2:RevokeSecurityGroupIngress',
                  'ec2:RevokeSecurityGroupEgress',
                  'ec2:CreateTags',
                  'ec2:DeleteTags',
                  'ec2:Describe*',
                  // Private DNS for interface endpoints.
                  'route53:AssociateVPCWithHostedZone',
                ],
                Resource: '*',
              },
            ],
          },
        },
      ],
    },
  };
  if (!includeEndpointLaunchRole) delete resources.EndpointsLaunchRole;
  return {
    AWSTemplateFormatVersion: '2010-09-09',
    Description: includeEndpointLaunchRole
      ? `Landing zone network: the account VPC, ${PLATFORM_PARAMETER_PREFIX}/network/* parameters and ${ENDPOINTS_LAUNCH_ROLE_NAME}`
      : `Landing zone network: the account VPC and ${PLATFORM_PARAMETER_PREFIX}/network/* parameters`,
    Resources: resources,
  };
}

/** Extra Regions reuse the account's IAM boundary and get their own bootstrap assets and private network. */
export function regionalWorkloadTemplate(network: AccountNetworkConfig): Record<string, any> {
  const bootstrap = workloadBaselineTemplate();
  delete bootstrap.Resources.WorkloadBoundary;
  delete bootstrap.Resources.CloudFormationExecutionRole.DependsOn;
  return {
    ...bootstrap,
    Description: `Landing zone: regional CDK bootstrap and account VPC using ${WORKLOAD_BOUNDARY_NAME}`,
    Resources: { ...bootstrap.Resources, ...networkBaselineTemplate(network, false).Resources },
  };
}

/** Each opt-in Regional baseline is independently removable from the home Region and targets one environment OU. */
export class RegionalWorkloadBaselineStack extends Stack {
  constructor(scope: Construct, id: string, props: WorkloadBaselineStackProps) {
    super(scope, id, props);
    const { config, ouIds, accountIds } = props;
    const targets = new Set<string>();
    for (const { team, environment, region, network } of config.regionalWorkloads ?? []) {
      const target = `${team}-${environment}-${region}`;
      const targetOu = ouIds.get(`Workloads/${team}/${environment}`);
      const toolingAccount = accountIds.get(`${team}-tooling`);
      if (!targetOu || !toolingAccount || region === config.homeRegion || targets.has(target)) {
        throw new Error(`Invalid regional workload target ${target}`);
      }
      targets.add(target);
      // L1: CDK has no StackSet L2.
      new CfnStackSet(this, `Regional-${target}`, {
        stackSetName: `lz-regional-${target}`,
        permissionModel: 'SERVICE_MANAGED',
        autoDeployment: { enabled: true, retainStacksOnAccountRemoval: false },
        capabilities: ['CAPABILITY_NAMED_IAM'],
        parameters: Object.entries(workloadBaselineParameters(toolingAccount)).map(
          ([parameterKey, parameterValue]) => ({ parameterKey, parameterValue }),
        ),
        stackInstancesGroup: [{ deploymentTargets: { organizationalUnitIds: [targetOu] }, regions: [region] }],
        templateBody: JSON.stringify(regionalWorkloadTemplate(network)),
      });
    }
  }
}

/**
 * One service-managed StackSet per team, targeting the team OU: every current and future team account gets
 * the CDK bootstrap (trusting only the team's tooling account for deployments) and the workload boundary.
 * A second StackSet per team adds what Service Catalog products need to the team's tooling OU, and a third the
 * account VPC.
 */
export class WorkloadBaselineStack extends Stack {
  public readonly stackSets = new Map<string, CfnStackSet>();
  public readonly toolingStackSets = new Map<string, CfnStackSet>();
  public readonly networkStackSets = new Map<string, CfnStackSet>();

  constructor(scope: Construct, id: string, props: WorkloadBaselineStackProps) {
    super(scope, id, props);
    const { config, ouIds, accountIds } = props;
    const templateBody = JSON.stringify(workloadBaselineTemplate());
    const toolingTemplateBody = JSON.stringify(toolingBaselineTemplate(config));
    const networkTemplateBody = JSON.stringify(networkBaselineTemplate(config.homeNetwork));
    const operationPreferences = {
      concurrencyMode: 'SOFT_FAILURE_TOLERANCE',
      maxConcurrentPercentage: 100,
      failureToleranceCount: 0,
    };

    for (const team of config.teams) {
      const ouId = ouIds.get(`Workloads/${team.name}`);
      const toolingOuId = ouIds.get(`Workloads/${team.name}/tooling`);
      const toolingAccountId = accountIds.get(`${team.name}-tooling`);
      if (!ouId || !toolingOuId || !toolingAccountId) {
        throw new Error(`Team ${team.name} needs a Workloads/${team.name} OU and a tooling account`);
      }

      const stackSet = new CfnStackSet(this, `WorkloadBaseline-${team.name}`, {
        stackSetName: workloadBaselineStackSetName(team.name),
        description: `Landing zone: CDK bootstrap and ${WORKLOAD_BOUNDARY_NAME} for team ${team.name}`,
        permissionModel: 'SERVICE_MANAGED',
        autoDeployment: { enabled: true, retainStacksOnAccountRemoval: false },
        capabilities: ['CAPABILITY_NAMED_IAM'],
        managedExecution: { Active: true },
        operationPreferences,
        parameters: Object.entries(workloadBaselineParameters(toolingAccountId)).map(
          ([parameterKey, parameterValue]) => ({ parameterKey, parameterValue }),
        ),
        stackInstancesGroup: [
          { deploymentTargets: { organizationalUnitIds: [ouId] }, regions: [config.homeRegion] },
        ],
        templateBody,
      });
      this.stackSets.set(team.name, stackSet);

      const pipelineAccounts = PIPELINE_ENVIRONMENTS.map((env) => {
        const accountId = accountIds.get(`${team.name}-${env}`);
        if (!accountId) throw new Error(`Team ${team.name} needs a ${env} account for catalog pipelines`);
        return { parameterKey: accountIdParameter(env), parameterValue: accountId };
      });
      const toolingStackSet = new CfnStackSet(this, `ToolingBaseline-${team.name}`, {
        stackSetName: toolingBaselineStackSetName(team.name),
        description: `Landing zone: Service Catalog launch role, parameters and artifact bucket for team ${team.name}`,
        permissionModel: 'SERVICE_MANAGED',
        autoDeployment: { enabled: true, retainStacksOnAccountRemoval: false },
        capabilities: ['CAPABILITY_NAMED_IAM'],
        managedExecution: { Active: true },
        operationPreferences,
        parameters: [{ parameterKey: 'TeamName', parameterValue: team.name }, ...pipelineAccounts],
        stackInstancesGroup: [
          { deploymentTargets: { organizationalUnitIds: [toolingOuId] }, regions: [config.homeRegion] },
        ],
        templateBody: toolingTemplateBody,
      });
      // The launch role references the boundary that the workload baseline creates.
      toolingStackSet.addResourceDependency(stackSet);
      this.toolingStackSets.set(team.name, toolingStackSet);

      const networkStackSet = new CfnStackSet(this, `Network-${team.name}`, {
        stackSetName: networkStackSetName(team.name),
        description: `Landing zone: the account VPC and ${ENDPOINTS_LAUNCH_ROLE_NAME} for team ${team.name}`,
        permissionModel: 'SERVICE_MANAGED',
        autoDeployment: { enabled: true, retainStacksOnAccountRemoval: false },
        capabilities: ['CAPABILITY_NAMED_IAM'],
        managedExecution: { Active: true },
        operationPreferences,
        stackInstancesGroup: [
          { deploymentTargets: { organizationalUnitIds: [ouId] }, regions: [config.homeRegion] },
        ],
        templateBody: networkTemplateBody,
      });
      networkStackSet.addResourceDependency(stackSet);
      this.networkStackSets.set(team.name, networkStackSet);
    }
  }
}
