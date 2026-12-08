import { RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import { CfnUser } from 'aws-cdk-lib/aws-identitystore';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { CfnAssignment, CfnPermissionSet } from 'aws-cdk-lib/aws-sso';
import { AwsCustomResource, AwsCustomResourcePolicy, PhysicalResourceId } from 'aws-cdk-lib/custom-resources';
import type { Construct } from 'constructs';
import {
  CODEARTIFACT_DOMAIN_NAME,
  CODEARTIFACT_REPOSITORY_NAME,
  MANAGEMENT_ACCOUNT_KEY,
  WORKLOAD_BOUNDARY_NAME,
  accountAssignments,
  type LandingZoneConfig,
  type PermissionSetName,
} from '../config/landing-zone';

const VIEW_ONLY = 'arn:aws:iam::aws:policy/job-function/ViewOnlyAccess';
const BILLING_READ_ONLY = 'arn:aws:iam::aws:policy/AWSBillingReadOnlyAccess';
const POWER_USER = 'arn:aws:iam::aws:policy/PowerUserAccess';
const ADMINISTRATOR = 'arn:aws:iam::aws:policy/AdministratorAccess';

const readDeployments = {
  Sid: 'ReadDeployments',
  Effect: 'Allow',
  Action: [
    'cloudformation:Describe*',
    'cloudformation:List*',
    'cloudformation:Get*',
    'codepipeline:Get*',
    'codepipeline:List*',
    'codebuild:BatchGet*',
    'codebuild:List*',
    // ViewOnlyAccess has cloudwatch:Get*/List* but not Describe* (alarms, alarm history).
    'cloudwatch:Describe*',
    'logs:Describe*',
    'logs:Get*',
    'logs:FilterLogEvents',
    'logs:StartQuery',
    'logs:StopQuery',
    'servicecatalog:Describe*',
    'servicecatalog:Get*',
    'servicecatalog:List*',
    'servicecatalog:Scan*',
    'servicecatalog:Search*',
  ],
  Resource: '*',
};

// What AWSBillingReadOnlyAccess lacks: most Cost Explorer reports (forecast, anomalies, RI/SP, rightsizing),
// budget notifications, the Billing home dashboards and recommended actions.
const readCosts = {
  Sid: 'ReadCosts',
  Effect: 'Allow',
  Action: [
    'ce:Describe*',
    'ce:Get*',
    'ce:List*',
    'budgets:Describe*',
    'bcm-dashboards:Get*',
    'bcm-dashboards:List*',
    'bcm-recommended-actions:List*',
  ],
  Resource: '*',
};

// The console's Health and notification widgets.
const readNotifications = {
  Sid: 'ReadNotifications',
  Effect: 'Allow',
  Action: ['health:Describe*', 'notifications:Get*', 'notifications:List*'],
  Resource: '*',
};

const readSharedPackages = [
  {
    Sid: 'ReadSharedPackages',
    Effect: 'Allow',
    Action: [
      'codeartifact:Describe*',
      'codeartifact:GetAuthorizationToken',
      'codeartifact:GetPackageVersionReadme',
      'codeartifact:GetRepositoryEndpoint',
      'codeartifact:List*',
      'codeartifact:ReadFromRepository',
    ],
    Resource: [
      `arn:aws:codeartifact:*:*:domain/${CODEARTIFACT_DOMAIN_NAME}`,
      `arn:aws:codeartifact:*:*:repository/${CODEARTIFACT_DOMAIN_NAME}/${CODEARTIFACT_REPOSITORY_NAME}`,
      `arn:aws:codeartifact:*:*:package/${CODEARTIFACT_DOMAIN_NAME}/${CODEARTIFACT_REPOSITORY_NAME}/*`,
    ],
  },
  {
    Sid: 'CodeArtifactBearerToken',
    Effect: 'Allow',
    Action: 'sts:GetServiceBearerToken',
    Resource: '*',
    Condition: { StringEquals: { 'sts:AWSServiceName': 'codeartifact.amazonaws.com' } },
  },
];

interface PermissionSetDefinition {
  readonly description: string;
  readonly sessionDuration: string;
  readonly managedPolicies: string[];
  readonly inlineStatements?: object[];
  /** Customer managed policy name; it must exist in every account the set is assigned to. */
  readonly permissionsBoundary?: string;
}

export const PERMISSION_SETS: Record<PermissionSetName, PermissionSetDefinition> = {
  Viewer: {
    description: 'Read-only: resources, stacks, pipelines, logs and costs',
    sessionDuration: 'PT8H',
    managedPolicies: [VIEW_ONLY, BILLING_READ_ONLY],
    inlineStatements: [readDeployments, readCosts, readNotifications, ...readSharedPackages],
  },
  Deployer: {
    description: 'Viewer plus operating pipelines and stacks; changes go through CDK roles',
    sessionDuration: 'PT4H',
    managedPolicies: [VIEW_ONLY, BILLING_READ_ONLY],
    inlineStatements: [
      readDeployments,
      readCosts,
      readNotifications,
      ...readSharedPackages,
      {
        Sid: 'OperatePipelines',
        Effect: 'Allow',
        Action: [
          'codepipeline:StartPipelineExecution',
          'codepipeline:StopPipelineExecution',
          'codepipeline:RetryStageExecution',
          'codepipeline:PutApprovalResult',
        ],
        Resource: '*',
      },
      {
        Sid: 'OperateStacks',
        Effect: 'Allow',
        Action: ['cloudformation:DetectStackDrift', 'cloudformation:DetectStackResourceDrift', 'cloudformation:CancelUpdateStack'],
        Resource: '*',
      },
      // A push to main starts the team pipeline; Stg and Prd still wait for an approval.
      {
        Sid: 'UseRepositories',
        Effect: 'Allow',
        Action: [
          'codecommit:BatchGet*',
          'codecommit:Describe*',
          'codecommit:Get*',
          'codecommit:List*',
          'codecommit:GitPull',
          'codecommit:GitPush',
        ],
        Resource: '*',
      },
      // Whether a CDK role may be used is decided by that role's trust policy.
      {
        Sid: 'UseCdkRoles',
        Effect: 'Allow',
        Action: ['sts:AssumeRole', 'sts:TagSession'],
        Resource: 'arn:aws:iam::*:role/cdk-lz-*',
      },
      // Self-service in tooling accounts: the portfolio grants Deployer its products, which run with a launch role.
      { Sid: 'ProvisionCatalogProducts', Effect: 'Allow', Action: 'servicecatalog:ProvisionProduct', Resource: '*' },
      // Products provisioned by any Deployer session (role level) can be updated or terminated by Deployers.
      {
        Sid: 'ManageProvisionedProducts',
        Effect: 'Allow',
        Action: ['servicecatalog:UpdateProvisionedProduct', 'servicecatalog:TerminateProvisionedProduct'],
        Resource: '*',
        Condition: { StringEquals: { 'servicecatalog:roleLevel': 'self' } },
      },
    ],
  },
  DevPowerUser: {
    description: `Dev accounts only: PowerUser plus IAM role management, capped by ${WORKLOAD_BOUNDARY_NAME}`,
    sessionDuration: 'PT4H',
    managedPolicies: [POWER_USER],
    permissionsBoundary: WORKLOAD_BOUNDARY_NAME,
    inlineStatements: [
      {
        Sid: 'ManageWorkloadRolesAndPolicies',
        Effect: 'Allow',
        Action: [
          'iam:Get*',
          'iam:List*',
          'iam:SimulatePrincipalPolicy',
          'iam:SimulateCustomPolicy',
          'iam:CreateRole',
          'iam:DeleteRole',
          'iam:UpdateRole',
          'iam:UpdateRoleDescription',
          'iam:UpdateAssumeRolePolicy',
          'iam:TagRole',
          'iam:UntagRole',
          'iam:AttachRolePolicy',
          'iam:DetachRolePolicy',
          'iam:PutRolePolicy',
          'iam:DeleteRolePolicy',
          'iam:PutRolePermissionsBoundary',
          'iam:PassRole',
          'iam:CreatePolicy',
          'iam:DeletePolicy',
          'iam:CreatePolicyVersion',
          'iam:DeletePolicyVersion',
          'iam:SetDefaultPolicyVersion',
          'iam:TagPolicy',
          'iam:UntagPolicy',
          'iam:CreateInstanceProfile',
          'iam:DeleteInstanceProfile',
          'iam:AddRoleToInstanceProfile',
          'iam:RemoveRoleFromInstanceProfile',
          'iam:TagInstanceProfile',
          'iam:UntagInstanceProfile',
        ],
        Resource: '*',
      },
    ],
  },
  PlatformAdmin: {
    description: 'Full administrator of the management account',
    sessionDuration: 'PT1H',
    managedPolicies: [ADMINISTRATOR],
  },
};

export interface IdentityCenterStackProps extends StackProps {
  readonly config: LandingZoneConfig;
}

/** Permission sets (access levels). Assignments live in IdentityCenterAccessStack. */
export class IdentityCenterStack extends Stack {
  public readonly permissionSetArns = new Map<PermissionSetName, string>();

  constructor(scope: Construct, id: string, props: IdentityCenterStackProps) {
    super(scope, id, props);

    for (const [name, definition] of Object.entries(PERMISSION_SETS) as [PermissionSetName, PermissionSetDefinition][]) {
      const permissionSet = new CfnPermissionSet(this, `PermissionSet-${name}`, {
        instanceArn: props.config.identityCenter.instanceArn,
        name,
        description: definition.description,
        sessionDuration: definition.sessionDuration,
        managedPolicies: definition.managedPolicies,
        inlinePolicy: definition.inlineStatements && { Version: '2012-10-17', Statement: definition.inlineStatements },
        permissionsBoundary: definition.permissionsBoundary
          ? { customerManagedPolicyReference: { name: definition.permissionsBoundary } }
          : undefined,
      });
      this.permissionSetArns.set(name, permissionSet.attrPermissionSetArn);
    }
  }
}

export interface IdentityCenterAccessStackProps extends StackProps {
  readonly config: LandingZoneConfig;
  readonly permissionSetArns: ReadonlyMap<PermissionSetName, string>;
  /** Member account id keyed by account name. */
  readonly accountIds: ReadonlyMap<string, string>;
}

/** Users in the Identity Center directory and their per-account assignments. */
export class IdentityCenterAccessStack extends Stack {
  constructor(scope: Construct, id: string, props: IdentityCenterAccessStackProps) {
    super(scope, id, props);
    const { config } = props;
    const { instanceArn, identityStoreId } = config.identityCenter;

    const logGroup = new LogGroup(this, 'CustomResourceLogs', {
      retention: RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const userIds = new Map<string, string>();
    for (const user of config.identityCenter.users) {
      // No L2 for Identity Store users.
      const identityStoreUser = new CfnUser(this, `IdentityStoreUser-${user.userName}`, {
        identityStoreId,
        userName: user.userName,
        displayName: user.displayName,
        name: { givenName: user.givenName, familyName: user.familyName },
        emails: [{ value: user.email, primary: true }],
      });
      identityStoreUser.applyRemovalPolicy(RemovalPolicy.RETAIN);
      // Pointing PrincipalId at attrUserId instead replaces every assignment, even though the id is the same.
      const lookup = new AwsCustomResource(this, `User-${user.userName}`, {
        onUpdate: {
          service: 'IdentityStore',
          action: 'getUserId',
          parameters: {
            IdentityStoreId: identityStoreId,
            AlternateIdentifier: { UniqueAttribute: { AttributePath: 'userName', AttributeValue: user.userName } },
          },
          physicalResourceId: PhysicalResourceId.fromResponse('UserId'),
        },
        policy: AwsCustomResourcePolicy.fromSdkCalls({ resources: AwsCustomResourcePolicy.ANY_RESOURCE }),
        logGroup,
      });
      lookup.node.addDependency(identityStoreUser);
      userIds.set(user.userName, lookup.getResponseField('UserId'));
    }

    for (const { userName, accountName, permissionSet } of accountAssignments(config)) {
      new CfnAssignment(this, `Assignment-${userName}-${accountName}-${permissionSet}`, {
        instanceArn,
        permissionSetArn: props.permissionSetArns.get(permissionSet)!,
        principalType: 'USER',
        principalId: userIds.get(userName)!,
        targetType: 'AWS_ACCOUNT',
        targetId: accountName === MANAGEMENT_ACCOUNT_KEY ? config.managementAccountId : props.accountIds.get(accountName)!,
      });
    }
  }
}
