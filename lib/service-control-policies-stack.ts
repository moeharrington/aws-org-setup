import { Stack, type StackProps } from 'aws-cdk-lib';
import { CfnPolicy } from 'aws-cdk-lib/aws-organizations';
import type { Construct } from 'constructs';
import {
  CDK_QUALIFIER,
  CICD_ONLY_ENVIRONMENTS,
  CICD_ONLY_SCP_NAME,
  ENDPOINTS_LAUNCH_ROLE_NAME,
  NETWORK_GUARDRAILS_SCP_NAME,
  PIPELINE_ARTIFACT_BUCKET_PREFIX,
  PLATFORM_PARAMETER_PREFIX,
  WORKLOAD_BOUNDARY_NAME,
  WORKLOAD_GUARDRAILS_SCP_NAME,
  type LandingZoneConfig,
  type PermissionSetName,
} from '../config/landing-zone';
import { ORGANIZATION_ACCESS_ROLE_NAME } from './accounts-stack';
import { PROTECTED_ROLE_PATTERNS } from './workload-baseline-stack';

/** May change platform resources: admin path from the management account, StackSets, and member root (recovery). */
export const PLATFORM_PRINCIPALS = [
  `arn:aws:iam::*:role/${ORGANIZATION_ACCESS_ROLE_NAME}`,
  'arn:aws:iam::*:role/stacksets-exec-*',
  'arn:aws:iam::*:root',
];

/** Identity Center roles of a home region of us-east-1 (other home regions add the region to the path). */
const IDENTITY_CENTER_ROLES = 'arn:aws:iam::*:role/aws-reserved/sso.amazonaws.com/';

/** The only Identity Center roles that may act in CI/CD-only accounts; their permission sets only read and operate pipelines. */
export const CICD_ONLY_PERMISSION_SETS: readonly PermissionSetName[] = ['Viewer', 'Deployer'];

const exceptPlatform = { ArnNotLike: { 'aws:PrincipalArn': PLATFORM_PRINCIPALS } };
const BOUNDARY_ARN = `arn:aws:iam::\${aws:PrincipalAccount}:policy/${WORKLOAD_BOUNDARY_NAME}`;

/** Attached to the Workloads OU: applies to every workload account and principal except the platform principals. */
export const WORKLOAD_GUARDRAILS_POLICY = {
  Version: '2012-10-17',
  Statement: [
    { Sid: 'DenyLeaveOrganization', Effect: 'Deny', Action: 'organizations:LeaveOrganization', Resource: '*' },
    {
      Sid: 'EnforceWorkloadBoundary',
      Effect: 'Deny',
      Action: ['iam:CreateRole', 'iam:PutRolePermissionsBoundary'],
      Resource: '*',
      Condition: { StringNotEquals: { 'iam:PermissionsBoundary': BOUNDARY_ARN }, ...exceptPlatform },
    },
    {
      Sid: 'DenyBoundaryRemoval',
      Effect: 'Deny',
      Action: ['iam:DeleteRolePermissionsBoundary', 'iam:DeleteUserPermissionsBoundary'],
      Resource: '*',
      Condition: exceptPlatform,
    },
    {
      Sid: 'DenyIamUsers',
      Effect: 'Deny',
      Action: ['iam:CreateUser', 'iam:CreateAccessKey', 'iam:CreateLoginProfile'],
      Resource: '*',
      Condition: exceptPlatform,
    },
    // CreateRole too: a look-alike role name (e.g. stacksets-exec-x) would otherwise inherit the platform exemption.
    {
      Sid: 'ProtectPlatformRoles',
      Effect: 'Deny',
      Action: [
        'iam:AttachRolePolicy',
        'iam:CreateRole',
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
      Resource: PROTECTED_ROLE_PATTERNS.map((pattern) => `arn:aws:iam::*:role/${pattern}`),
      Condition: exceptPlatform,
    },
    {
      Sid: 'ProtectBoundaryPolicy',
      Effect: 'Deny',
      Action: [
        'iam:CreatePolicyVersion',
        'iam:DeletePolicy',
        'iam:DeletePolicyVersion',
        'iam:SetDefaultPolicyVersion',
        'iam:TagPolicy',
        'iam:UntagPolicy',
      ],
      Resource: `arn:aws:iam::*:policy/${WORKLOAD_BOUNDARY_NAME}`,
      Condition: exceptPlatform,
    },
    {
      Sid: 'ProtectBootstrapStack',
      Effect: 'Deny',
      Action: [
        'cloudformation:CancelUpdateStack',
        'cloudformation:ContinueUpdateRollback',
        'cloudformation:CreateChangeSet',
        'cloudformation:DeleteStack',
        'cloudformation:ExecuteChangeSet',
        'cloudformation:RollbackStack',
        'cloudformation:SetStackPolicy',
        'cloudformation:TagResource',
        'cloudformation:UntagResource',
        'cloudformation:UpdateStack',
        'cloudformation:UpdateTerminationProtection',
      ],
      Resource: 'arn:aws:cloudformation:*:*:stack/StackSet-lz-*',
      Condition: exceptPlatform,
    },
    {
      Sid: 'ProtectPlatformParameters',
      Effect: 'Deny',
      Action: [
        'ssm:AddTagsToResource',
        'ssm:DeleteParameter',
        'ssm:DeleteParameters',
        'ssm:LabelParameterVersion',
        'ssm:PutParameter',
        'ssm:RemoveTagsFromResource',
        'ssm:UnlabelParameterVersion',
      ],
      Resource: [
        `arn:aws:ssm:*:*:parameter/cdk-bootstrap/${CDK_QUALIFIER}/*`,
        `arn:aws:ssm:*:*:parameter${PLATFORM_PARAMETER_PREFIX}/*`,
      ],
      Condition: exceptPlatform,
    },
    // Bucket and repository configuration only; publishing and reading assets and artifacts stays allowed.
    {
      Sid: 'ProtectPlatformStorage',
      Effect: 'Deny',
      Action: [
        's3:DeleteBucket',
        's3:DeleteBucketPolicy',
        's3:PutBucketAcl',
        's3:PutBucketOwnershipControls',
        's3:PutBucketPolicy',
        's3:PutBucketPublicAccessBlock',
        's3:PutBucketVersioning',
        's3:PutEncryptionConfiguration',
        's3:PutLifecycleConfiguration',
        'ecr:DeleteLifecyclePolicy',
        'ecr:DeleteRepository',
        'ecr:DeleteRepositoryPolicy',
        'ecr:PutImageScanningConfiguration',
        'ecr:PutImageTagMutability',
        'ecr:PutLifecyclePolicy',
        'ecr:SetRepositoryPolicy',
      ],
      Resource: [
        `arn:aws:s3:::cdk-${CDK_QUALIFIER}-assets-*`,
        `arn:aws:s3:::${PIPELINE_ARTIFACT_BUCKET_PREFIX}*`,
        `arn:aws:ecr:*:*:repository/cdk-${CDK_QUALIFIER}-container-assets-*`,
      ],
      Condition: exceptPlatform,
    },
  ],
};

/** Attached to the CI/CD-only environment OUs: humans read and operate pipelines; changes come only from pipeline roles. */
export const CICD_ONLY_POLICY = {
  Version: '2012-10-17',
  Statement: [
    {
      Sid: 'DenyOtherIdentityCenterRoles',
      Effect: 'Deny',
      Action: '*',
      Resource: '*',
      Condition: {
        ArnLike: { 'aws:PrincipalArn': `${IDENTITY_CENTER_ROLES}*` },
        ArnNotLike: { 'aws:PrincipalArn': CICD_ONLY_PERMISSION_SETS.map((name) => `${IDENTITY_CENTER_ROLES}AWSReservedSSO_${name}_*`) },
      },
    },
    // Role assumption and IAM writes are how a human would get around CI/CD, whatever the permission set says.
    {
      Sid: 'DenyHumanRoleAssumptionAndIamChanges',
      Effect: 'Deny',
      Action: [
        'sts:AssumeRole',
        'iam:Add*',
        'iam:Attach*',
        'iam:Create*',
        'iam:Delete*',
        'iam:Detach*',
        'iam:PassRole',
        'iam:Put*',
        'iam:Remove*',
        'iam:Set*',
        'iam:Tag*',
        'iam:Untag*',
        'iam:Update*',
        'iam:Upload*',
      ],
      Resource: '*',
      Condition: { ArnLike: { 'aws:PrincipalArn': `${IDENTITY_CENTER_ROLES}*` } },
    },
  ],
};

/**
 * Attached to the Workloads OU: each account has one VPC, created by the platform. Teams may not change it or create
 * another; interface endpoints come only from the lz-vpc-endpoints catalog product. Security groups stay with teams.
 */
export const NETWORK_GUARDRAILS_POLICY = {
  Version: '2012-10-17',
  Statement: [
    {
      Sid: 'PlatformNetworkOnly',
      Effect: 'Deny',
      Action: [
        'ec2:CreateVpc',
        'ec2:DeleteVpc',
        'ec2:ModifyVpcAttribute',
        'ec2:*VpcCidrBlock',
        'ec2:CreateDefault*',
        'ec2:CreateSubnet',
        'ec2:DeleteSubnet',
        'ec2:ModifySubnetAttribute',
        'ec2:*Route',
        'ec2:CreateRouteTable',
        'ec2:DeleteRouteTable',
        'ec2:AssociateRouteTable',
        'ec2:DisassociateRouteTable',
        'ec2:ReplaceRouteTableAssociation',
        'ec2:*InternetGateway',
        'ec2:*NatGateway',
        'ec2:*VpnGateway',
        'ec2:*VpcPeeringConnection',
        'ec2:*TransitGatewayVpcAttachment',
        'ec2:CreateNetworkAcl*',
        'ec2:DeleteNetworkAcl*',
        'ec2:ReplaceNetworkAcl*',
      ],
      Resource: '*',
      Condition: exceptPlatform,
    },
    {
      Sid: 'EndpointsThroughCatalog',
      Effect: 'Deny',
      Action: ['ec2:CreateVpcEndpoint', 'ec2:ModifyVpcEndpoint', 'ec2:DeleteVpcEndpoints'],
      Resource: '*',
      Condition: { ArnNotLike: { 'aws:PrincipalArn': [...PLATFORM_PRINCIPALS, `arn:aws:iam::*:role/${ENDPOINTS_LAUNCH_ROLE_NAME}`] } },
    },
  ],
};

export interface ServiceControlPoliciesStackProps extends StackProps {
  readonly config: LandingZoneConfig;
  /** OU id keyed by path, e.g. "Workloads/team-a/prd". */
  readonly ouIds: ReadonlyMap<string, string>;
}

/** SCPs for workload accounts. The management account is never affected by SCPs. */
export class ServiceControlPoliciesStack extends Stack {
  constructor(scope: Construct, id: string, props: ServiceControlPoliciesStackProps) {
    super(scope, id, props);

    const ouId = (path: string) => {
      const ou = props.ouIds.get(path);
      if (!ou) throw new Error(`no OU '${path}'`);
      return ou;
    };

    new CfnPolicy(this, 'WorkloadGuardrails', {
      name: WORKLOAD_GUARDRAILS_SCP_NAME,
      description: 'Landing zone: no leaving the org, workload boundary required, platform roles and CDK bootstrap protected',
      type: 'SERVICE_CONTROL_POLICY',
      content: WORKLOAD_GUARDRAILS_POLICY,
      targetIds: [ouId('Workloads')],
    });

    new CfnPolicy(this, 'NetworkGuardrails', {
      name: NETWORK_GUARDRAILS_SCP_NAME,
      description: 'Landing zone: one platform VPC per account; interface endpoints only through the catalog',
      type: 'SERVICE_CONTROL_POLICY',
      content: NETWORK_GUARDRAILS_POLICY,
      targetIds: [ouId('Workloads')],
    });

    new CfnPolicy(this, 'CicdOnly', {
      name: CICD_ONLY_SCP_NAME,
      description: `Landing zone: in ${CICD_ONLY_ENVIRONMENTS.join('/')} humans only read and operate pipelines`,
      type: 'SERVICE_CONTROL_POLICY',
      content: CICD_ONLY_POLICY,
      targetIds: props.config.teams.flatMap((team) =>
        team.environments.filter((env) => CICD_ONLY_ENVIRONMENTS.includes(env)).map((env) => ouId(`Workloads/${team.name}/${env}`)),
      ),
    });
  }
}
