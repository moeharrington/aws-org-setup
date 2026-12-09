import { Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import { CfnStackSet } from 'aws-cdk-lib/aws-cloudformation';
import { PolicyStatement, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { BlockPublicAccess, Bucket, BucketEncryption, ObjectOwnership } from 'aws-cdk-lib/aws-s3';
import type { Construct } from 'constructs';
import {
  AGENTCORE_BASELINE_STACK_SET_NAME,
  AGENTCORE_RESOURCE_TYPES,
  CONFIG_DELIVERY_CHANNEL_NAME,
  CONFIG_EVALUATOR_FUNCTION_ROLE_NAME,
  CONFIG_EVALUATOR_ROLE_NAME,
  CONFIG_RECORDER_NAME,
  CONFIG_SERVICE_ROLE_STACK_SET_NAME,
  agentCoreOuPaths,
  configBucketName,
  type AgentCoreConfig,
} from '../config/agentcore';
import { WORKLOAD_BOUNDARY_NAME, type LandingZoneConfig } from '../config/landing-zone';

const sub = (value: string) => ({ 'Fn::Sub': value });
const accountArn = (service: string, resource: string) =>
  sub(`arn:\${AWS::Partition}:${service}:\${AWS::Region}:\${AWS::AccountId}:${resource}`);

/** Its own StackSet: in one stack CloudFormation started the recorder during the role's consistency check, then retried it into AlreadyExists. */
export function configServiceRoleTemplate(): Record<string, any> {
  return {
    AWSTemplateFormatVersion: '2010-09-09',
    Description: 'Landing zone AgentCore prerequisites: the AWS Config service-linked role',
    Resources: {
      ConfigServiceLinkedRole: { Type: 'AWS::IAM::ServiceLinkedRole', Properties: { AWSServiceName: 'config.amazonaws.com' } },
    },
  };
}

/** Read-only access for the custom organization rules (AC-03, AC-06), plus reporting their results. */
export const CONFIG_EVALUATOR_STATEMENTS = [
  { Sid: 'ReportEvaluations', Effect: 'Allow', Action: 'config:PutEvaluations', Resource: '*' },
  {
    Sid: 'ReadAgentCore',
    Effect: 'Allow',
    Action: [
      'bedrock-agentcore:GetAgentRuntime',
      'bedrock-agentcore:GetBrowser',
      'bedrock-agentcore:GetCodeInterpreter',
      'bedrock-agentcore:GetGateway',
      'bedrock-agentcore:GetGatewayTarget',
      'bedrock-agentcore:GetResourcePolicy',
    ],
    Resource: accountArn('bedrock-agentcore', '*'),
  },
  // AC-03 Runtime: which roles are gateway roles. ListGateways has no resource type.
  { Sid: 'ListGateways', Effect: 'Allow', Action: 'bedrock-agentcore:ListGateways', Resource: '*' },
  { Sid: 'ReadToolFunctionPolicies', Effect: 'Allow', Action: 'lambda:GetPolicy', Resource: accountArn('lambda', 'function:*') },
  { Sid: 'ReadToolRestApis', Effect: 'Allow', Action: 'apigateway:GET', Resource: accountArn('apigateway', '/restapis/*') },
  { Sid: 'ReadRuntimeRoutes', Effect: 'Allow', Action: ['ec2:DescribeRouteTables', 'ec2:DescribeSubnets'], Resource: '*' },
  { Sid: 'ListRoles', Effect: 'Allow', Action: 'iam:ListRoles', Resource: '*' },
  {
    Sid: 'FindToolInvokers',
    Effect: 'Allow',
    Action: 'iam:SimulatePrincipalPolicy',
    Resource: sub('arn:${AWS::Partition}:iam::${AWS::AccountId}:role/*'),
  },
];

/** Recorder for the AgentCore types, delivery to the management Config bucket, and the role the management account's evaluator Lambda assumes. */
export function agentCoreBaselineTemplate(config: LandingZoneConfig): Record<string, any> {
  const managementAccount = (resource: string) => sub(`arn:\${AWS::Partition}:iam::${config.managementAccountId}:${resource}`);
  return {
    AWSTemplateFormatVersion: '2010-09-09',
    Description: `Landing zone AgentCore prerequisites: ${CONFIG_RECORDER_NAME}, delivery to ${configBucketName(config)} and ${CONFIG_EVALUATOR_ROLE_NAME}`,
    Resources: {
      ConfigRecorder: {
        Type: 'AWS::Config::ConfigurationRecorder',
        Properties: {
          Name: CONFIG_RECORDER_NAME,
          RoleARN: sub('arn:${AWS::Partition}:iam::${AWS::AccountId}:role/aws-service-role/config.amazonaws.com/AWSServiceRoleForConfig'),
          RecordingGroup: {
            AllSupported: false,
            IncludeGlobalResourceTypes: false,
            ResourceTypes: AGENTCORE_RESOURCE_TYPES,
            RecordingStrategy: { UseOnly: 'INCLUSION_BY_RESOURCE_TYPES' },
          },
          // $0.003 per item vs $0.012 daily, and on-demand scans see the current state.
          RecordingMode: { RecordingFrequency: 'CONTINUOUS' },
        },
      },
      // Not DependsOn the recorder: the recorder's create waits for a channel.
      ConfigDeliveryChannel: {
        Type: 'AWS::Config::DeliveryChannel',
        Properties: { Name: CONFIG_DELIVERY_CHANNEL_NAME, S3BucketName: configBucketName(config) },
      },
      // Trusts the account, not the role ARN, so it can exist before the management Lambda role does.
      ConfigEvaluatorRole: {
        Type: 'AWS::IAM::Role',
        Properties: {
          RoleName: CONFIG_EVALUATOR_ROLE_NAME,
          Description: 'Landing zone: the management account evaluates the AgentCore Config rules with this role',
          AssumeRolePolicyDocument: {
            Version: '2012-10-17',
            Statement: [
              {
                Effect: 'Allow',
                Principal: { AWS: managementAccount('root') },
                Action: 'sts:AssumeRole',
                Condition: { ArnEquals: { 'aws:PrincipalArn': managementAccount(`role/${CONFIG_EVALUATOR_FUNCTION_ROLE_NAME}`) } },
              },
            ],
          },
          Policies: [
            {
              PolicyName: 'evaluate-agentcore-rules',
              PolicyDocument: { Version: '2012-10-17', Statement: CONFIG_EVALUATOR_STATEMENTS },
            },
          ],
        },
      },
      AgentCoreEventForwarderRole: {
        Type: 'AWS::IAM::Role',
        Properties: {
          RoleName: 'lz-config-events-forwarder',
          Description: 'Landing zone: forwards member AgentCore and Config security events to the management default bus',
          PermissionsBoundary: sub(`arn:\${AWS::Partition}:iam::\${AWS::AccountId}:policy/${WORKLOAD_BOUNDARY_NAME}`),
          AssumeRolePolicyDocument: {
            Version: '2012-10-17',
            Statement: [{ Effect: 'Allow', Principal: { Service: 'events.amazonaws.com' }, Action: 'sts:AssumeRole' }],
          },
          Policies: [
            {
              PolicyName: 'put-management-events',
              PolicyDocument: {
                Version: '2012-10-17',
                Statement: [
                  {
                    Effect: 'Allow',
                    Action: 'events:PutEvents',
                    Resource: sub(`arn:\${AWS::Partition}:events:${config.homeRegion}:${config.managementAccountId}:event-bus/default`),
                  },
                ],
              },
            },
          ],
        },
      },
      AgentCoreSecurityChangesRule: {
        Type: 'AWS::Events::Rule',
        Properties: {
          Name: 'lz-agentcore-security-changes',
          Description: 'Landing zone: AgentCore policy, resource-policy, gateway or Runtime mutations and Config recorder tampering',
          State: 'ENABLED',
          EventPattern: {
            'detail-type': ['AWS API Call via CloudTrail'],
            detail: {
              $or: [
                {
                  eventSource: ['bedrock-agentcore.amazonaws.com'],
                  eventName: [
                    'CreateGateway',
                    'UpdateGateway',
                    'DeleteGateway',
                    'CreateAgentRuntime',
                    'UpdateAgentRuntime',
                    'DeleteAgentRuntime',
                    'CreateCodeInterpreter',
                    'DeleteCodeInterpreter',
                    'CreateBrowser',
                    'DeleteBrowser',
                    'CreateMemory',
                    'UpdateMemory',
                    'DeleteMemory',
                    'PutResourcePolicy',
                    'DeleteResourcePolicy',
                    'CreatePolicy',
                    'UpdatePolicy',
                    'DeletePolicy',
                    'DeletePolicyEngine',
                  ],
                },
                {
                  eventSource: ['config.amazonaws.com'],
                  eventName: [
                    'StopConfigurationRecorder',
                    'DeleteConfigurationRecorder',
                    'DeleteDeliveryChannel',
                    'PutConfigurationRecorder',
                    'PutDeliveryChannel',
                  ],
                },
              ],
            },
          },
          Targets: [
            {
              Id: 'ManagementDefaultBus',
              Arn: sub(`arn:\${AWS::Partition}:events:${config.homeRegion}:${config.managementAccountId}:event-bus/default`),
              RoleArn: { 'Fn::GetAtt': ['AgentCoreEventForwarderRole', 'Arn'] },
            },
          ],
        },
      },
    },
  };
}

export interface AgentCoreBaselineStackProps extends StackProps {
  readonly config: LandingZoneConfig;
  readonly agentCore: AgentCoreConfig;
  /** OU id keyed by path, e.g. "Workloads/team-a/dev". */
  readonly ouIds: ReadonlyMap<string, string>;
  readonly organizationId: string;
}

/**
 * The Config delivery bucket, and two service-managed StackSets on the OUs of the AgentCore-enabled environments: the
 * Config service-linked role, then the baseline.
 */
export class AgentCoreBaselineStack extends Stack {
  public readonly configBucket: Bucket;
  public readonly serviceRoleStackSet: CfnStackSet;
  public readonly baselineStackSet: CfnStackSet;

  constructor(scope: Construct, id: string, props: AgentCoreBaselineStackProps) {
    super(scope, id, props);
    const { config, agentCore, ouIds, organizationId } = props;

    // Config needs a delivery channel to record; the scans read the Config APIs, not these files.
    this.configBucket = new Bucket(this, 'ConfigBucket', {
      bucketName: configBucketName(config),
      encryption: BucketEncryption.S3_MANAGED,
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      objectOwnership: ObjectOwnership.BUCKET_OWNER_ENFORCED,
      enforceSSL: true,
      lifecycleRules: [{ id: 'expire-config-history', expiration: Duration.days(config.logging.retentionDays) }],
      removalPolicy: RemovalPolicy.RETAIN,
    });
    // Service-linked role, so the writer is the service principal. One organization-wide condition instead of
    // aws:SourceAccount per account.
    const configService = new ServicePrincipal('config.amazonaws.com');
    const fromThisOrganization = { 'aws:SourceOrgID': organizationId };
    this.configBucket.addToResourcePolicy(
      new PolicyStatement({
        sid: 'ConfigBucketCheck',
        principals: [configService],
        actions: ['s3:GetBucketAcl', 's3:ListBucket'],
        resources: [this.configBucket.bucketArn],
        conditions: { StringEquals: fromThisOrganization },
      }),
    );
    this.configBucket.addToResourcePolicy(
      new PolicyStatement({
        sid: 'ConfigWrite',
        principals: [configService],
        actions: ['s3:PutObject'],
        resources: [this.configBucket.arnForObjects('AWSLogs/*/Config/*')],
        conditions: { StringEquals: { 's3:x-amz-acl': 'bucket-owner-full-control', ...fromThisOrganization } },
      }),
    );

    const organizationalUnitIds = agentCoreOuPaths(agentCore, config).map((path) => {
      const ouId = ouIds.get(path);
      if (!ouId) throw new Error(`no OU '${path}'`);
      return ouId;
    });
    const common = {
      permissionModel: 'SERVICE_MANAGED',
      capabilities: ['CAPABILITY_NAMED_IAM'],
      managedExecution: { Active: true },
      operationPreferences: { concurrencyMode: 'SOFT_FAILURE_TOLERANCE', maxConcurrentPercentage: 100, failureToleranceCount: 0 },
      stackInstancesGroup: [{ deploymentTargets: { organizationalUnitIds }, regions: [config.homeRegion] }],
    };

    this.serviceRoleStackSet = new CfnStackSet(this, 'ConfigServiceRole', {
      ...common,
      stackSetName: CONFIG_SERVICE_ROLE_STACK_SET_NAME,
      description: 'Landing zone: AWS Config service-linked role in AgentCore-enabled accounts',
      autoDeployment: { enabled: true, retainStacksOnAccountRemoval: false },
      templateBody: JSON.stringify(configServiceRoleTemplate()),
    });

    // The reference orders the first deployment; autoDeployment.dependsOn orders accounts that join an OU later.
    const serviceRoleStackSetArn = this.formatArn({
      service: 'cloudformation',
      resource: 'stackset',
      resourceName: this.serviceRoleStackSet.attrStackSetId,
    });
    this.baselineStackSet = new CfnStackSet(this, 'Baseline', {
      ...common,
      stackSetName: AGENTCORE_BASELINE_STACK_SET_NAME,
      description: 'Landing zone: AWS Config recorder, delivery channel and evaluator role in AgentCore-enabled accounts',
      autoDeployment: { enabled: true, retainStacksOnAccountRemoval: false, dependsOn: [serviceRoleStackSetArn] },
      templateBody: JSON.stringify(agentCoreBaselineTemplate(config)),
    });
    // PutDeliveryChannel checks that it can write to the bucket.
    this.baselineStackSet.node.addDependency(this.configBucket.policy!);
  }
}
