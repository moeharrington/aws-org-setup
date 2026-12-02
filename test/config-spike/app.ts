import { join } from 'node:path';
import { App, CfnOutput, Duration, RemovalPolicy, Stack } from 'aws-cdk-lib';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import * as config from 'aws-cdk-lib/aws-config';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Code, Function, Runtime as LambdaRuntime } from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';

// Phase 1 spike: account-level AWS Config recording and rules for AgentCore in team-a-dev
// (see agentcore-enablement-plan-sandbox.md, section 9, Phase 1).
export const AGENTCORE_TYPES = [
  'AWS::BedrockAgentCore::Runtime',
  'AWS::BedrockAgentCore::Gateway',
  'AWS::BedrockAgentCore::GatewayTarget',
  'AWS::BedrockAgentCore::Policy',
];
export const RECORDER_NAME = 'config-spike';
export const DUMP_RULE_NAME = 'config-spike-dump';
export const ORG_RULE_NAME = 'config-spike-org-ac02';

const app = new App();
const env = { account: process.env.LZ_TARGET_ACCOUNT, region: process.env.LZ_REGION };
// Own stack: in one stack CloudFormation started the recorder during the role's consistency check, then retried it into AlreadyExists.
const roleStack = new Stack(app, 'ConfigSpikeRole', { stackName: 'config-spike-role', env });
// No L2 for service-linked roles.
new iam.CfnServiceLinkedRole(roleStack, 'ConfigServiceLinkedRole', { awsServiceName: 'config.amazonaws.com' });

const stack = new Stack(app, 'ConfigSpike', { stackName: 'config-spike', env });
stack.addStackDependency(roleStack);
const { account, partition } = stack;

const bucket = new s3.Bucket(stack, 'Delivery', {
  encryption: s3.BucketEncryption.S3_MANAGED,
  blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
  enforceSSL: true,
  lifecycleRules: [{ expiration: Duration.days(1) }],
  removalPolicy: RemovalPolicy.DESTROY,
  autoDeleteObjects: true,
});
const configPrincipal = new iam.ServicePrincipal('config.amazonaws.com');
const orgId = process.env.LZ_ORG_ID;
if (!orgId) throw new Error('LZ_ORG_ID is required');
// Tests one organization-wide statement, as lz-logs would need, instead of aws:SourceAccount per account.
const fromThisOrg = { StringEquals: { 'aws:SourceOrgID': orgId } };
bucket.addToResourcePolicy(new iam.PolicyStatement({
  sid: 'ConfigBucketCheck',
  principals: [configPrincipal],
  actions: ['s3:GetBucketAcl', 's3:ListBucket'],
  resources: [bucket.bucketArn],
  conditions: fromThisOrg,
}));
bucket.addToResourcePolicy(new iam.PolicyStatement({
  sid: 'ConfigDelivery',
  principals: [configPrincipal],
  actions: ['s3:PutObject'],
  resources: [bucket.arnForObjects('config/AWSLogs/*/Config/*')],
  conditions: { StringEquals: { 's3:x-amz-acl': 'bucket-owner-full-control', 'aws:SourceOrgID': orgId } },
}));

// No L2 for the recorder or the delivery channel.
const recorder = new config.CfnConfigurationRecorder(stack, 'Recorder', {
  name: RECORDER_NAME,
  roleArn: `arn:${partition}:iam::${account}:role/aws-service-role/config.amazonaws.com/AWSServiceRoleForConfig`,
  recordingGroup: {
    allSupported: false,
    includeGlobalResourceTypes: false,
    resourceTypes: AGENTCORE_TYPES,
    recordingStrategy: { useOnly: 'INCLUSION_BY_RESOURCE_TYPES' },
  },
  // Continuous: $0.003 per item vs $0.012 daily, and on-demand scans see current state.
  recordingMode: { recordingFrequency: 'CONTINUOUS' },
});
const channel = new config.CfnDeliveryChannel(stack, 'DeliveryChannel', {
  name: RECORDER_NAME,
  s3BucketName: bucket.bucketName,
  s3KeyPrefix: 'config',
});
// Not on the recorder, whose create waits for this channel; the bucket policy's delay lets the recorder exist first.
channel.node.addDependency(bucket.policy!);

// Created after recording starts, to see whether Config records AgentCore change events.
const gateway = new agentcore.Gateway(stack, 'ProbeGateway', {
  gatewayName: 'config-spike-gateway',
  authorizerConfiguration: agentcore.GatewayAuthorizer.usingAwsIam(),
});
gateway.node.addDependency(recorder, channel);

const dumpFunction = new Function(stack, 'DumpRuleFunction', {
  runtime: LambdaRuntime.NODEJS_22_X,
  handler: 'index.handler',
  code: Code.fromAsset(join(__dirname, 'rule')),
  timeout: Duration.seconds(30),
  logGroup: new logs.LogGroup(stack, 'DumpRuleLogs', { retention: logs.RetentionDays.ONE_DAY, removalPolicy: RemovalPolicy.DESTROY }),
});
const dumpRule = new config.CustomRule(stack, 'DumpRule', {
  configRuleName: DUMP_RULE_NAME,
  lambdaFunction: dumpFunction,
  configurationChanges: true,
  periodic: true,
  maximumExecutionFrequency: config.MaximumExecutionFrequency.TWENTY_FOUR_HOURS,
  ruleScope: config.RuleScope.fromResources(AGENTCORE_TYPES.map((type) => config.ResourceType.of(type))),
});
// Rules only evaluate recorded items once the recorder and channel exist.
dumpRule.node.addDependency(recorder, channel);

// Guard rules read only the recorded item, so they need no Lambda (and, as organization rules, no member role).
const guardRules = {
  'config-spike-ac01-jwt-callers': {
    type: 'AWS::BedrockAgentCore::Gateway',
    policyText: `rule jwt_gateway_restricts_callers when resourceType == "AWS::BedrockAgentCore::Gateway" {
  when configuration.AuthorizerType == "CUSTOM_JWT" {
    configuration.AuthorizerConfiguration.CustomJWTAuthorizer.AllowedClients !empty OR
    configuration.AuthorizerConfiguration.CustomJWTAuthorizer.AllowedAudience !empty
  }
}`,
  },
  'config-spike-ac02-policy-enforced': {
    type: 'AWS::BedrockAgentCore::Policy',
    policyText: `rule policy_not_log_only when resourceType == "AWS::BedrockAgentCore::Policy" {
  configuration.EnforcementMode !exists OR
  configuration.EnforcementMode != "LOG_ONLY"
}`,
  },
};
for (const [configRuleName, { type, policyText }] of Object.entries(guardRules)) {
  const rule = new config.CustomPolicy(stack, configRuleName, {
    configRuleName,
    policyText,
    enableDebugLog: true,
    ruleScope: config.RuleScope.fromResources([config.ResourceType.of(type)]),
  });
  rule.node.addDependency(recorder, channel);
}

new CfnOutput(stack, 'DeliveryBucket', { value: bucket.bucketName });
new CfnOutput(stack, 'DumpRuleLogGroup', { value: dumpFunction.logGroup.logGroupName });

// Organization rule test, deployed from management with lz-admin only when LZ_MANAGEMENT_ACCOUNT is set.
const managementAccount = process.env.LZ_MANAGEMENT_ACCOUNT;
if (managementAccount) {
  const orgStack = new Stack(app, 'ConfigSpikeOrg', {
    stackName: 'config-spike-org',
    env: { account: managementAccount, region: process.env.LZ_REGION },
  });
  const ac02 = guardRules['config-spike-ac02-policy-enforced'];
  // No L2 for organization rules.
  new config.CfnOrganizationConfigRule(orgStack, 'OrgPolicyEnforced', {
    organizationConfigRuleName: ORG_RULE_NAME,
    excludedAccounts: (process.env.LZ_EXCLUDED_ACCOUNTS ?? '').split(',').filter(Boolean),
    organizationCustomPolicyRuleMetadata: {
      runtime: 'guard-2.x.x',
      policyText: ac02.policyText,
      resourceTypesScope: [ac02.type],
      organizationConfigRuleTriggerTypes: ['ConfigurationItemChangeNotification', 'OversizedConfigurationItemChangeNotification'],
    },
  });
}
