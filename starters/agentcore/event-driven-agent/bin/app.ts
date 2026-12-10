import { join } from 'node:path';
import { App, CfnOutput, Duration, RemovalPolicy, Stack } from 'aws-cdk-lib';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import { Architecture, Code, Function, Runtime } from 'aws-cdk-lib/aws-lambda';
import * as destinations from 'aws-cdk-lib/aws-lambda-destinations';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { AgentCoreGatewayBaseline, AgentCoreRuntimeBaseline, INVOKE_AGENT, parseAgentCoreAvailabilityMode } from '@lz/agentcore-constructs';

// P3 event-driven agent. An SNS event starts a trigger Lambda, which calls the agent through an IAM ingress gateway
// with its own role; the agent reads tickets through an IAM tools gateway with the Runtime role.
const NAME = 'event-driven-agent';
const MODEL_ID = 'us.amazon.nova-lite-v1:0';

const app = new App();
const stack = new Stack(app, 'EventDrivenAgent', {
  stackName: NAME,
  env: { account: process.env.LZ_TARGET_ACCOUNT, region: process.env.LZ_REGION },
});
const logGroup = (id: string) =>
  new logs.LogGroup(stack, `${id}Logs`, { retention: logs.RetentionDays.ONE_WEEK, removalPolicy: RemovalPolicy.DESTROY });

const tools = new AgentCoreGatewayBaseline(stack, 'Tools', { gatewayName: `${NAME}-tools`, protocol: 'mcp' });
tools.addLambdaTool('tickets', {
  fn: new Function(stack, 'TicketTool', {
    runtime: Runtime.NODEJS_22_X,
    architecture: Architecture.ARM_64,
    handler: 'index.handler',
    code: Code.fromAsset(join(__dirname, '..', 'tool')),
    logGroup: logGroup('TicketTool'),
  }),
  tools: [{
    name: 'get_ticket',
    description: 'Get an incident ticket by ID, e.g. INC-1.',
    inputSchema: {
      type: agentcore.SchemaDefinitionType.OBJECT,
      properties: { ticketId: { type: agentcore.SchemaDefinitionType.STRING, description: 'Ticket ID' } },
      required: ['ticketId'],
    },
  }],
});

const runtime = new AgentCoreRuntimeBaseline(stack, 'Agent', {
  availabilityMode: parseAgentCoreAvailabilityMode(process.env.LZ_AVAILABILITY_MODE ?? app.node.tryGetContext('availabilityMode') ?? 'single-az'),
  runtimeName: NAME.replace(/-/g, '_'),
  codePath: join(__dirname, '..', 'agent'),
  models: [MODEL_ID],
  environmentVariables: { TOOLS_GATEWAY_URL: tools.gatewayUrl!, MODEL_ID },
});
tools.grantInvoke(runtime.role);
tools.permitRoles('agent', 'tickets', ['get_ticket'], [runtime.role]);

const ingress = new AgentCoreGatewayBaseline(stack, 'Ingress', { gatewayName: `${NAME}-ingress`, protocol: 'http' });
ingress.addRuntimeTarget('agent', runtime);

const events = new sns.Topic(stack, 'Events', { topicName: `${NAME}-events` });
const statusTable = new dynamodb.Table(stack, 'StatusTable', {
  tableName: `${NAME}-status`,
  partitionKey: { name: 'id', type: dynamodb.AttributeType.STRING },
  billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
  timeToLiveAttribute: 'expiresAt',
  removalPolicy: RemovalPolicy.DESTROY,
});
const dlq = new sqs.Queue(stack, 'DeadLetterQueue', {
  queueName: `${NAME}-dlq`,
  retentionPeriod: Duration.days(7),
  enforceSSL: true,
});
const triggerLogs = logGroup('Trigger');
const trigger = new NodejsFunction(stack, 'Trigger', {
  runtime: Runtime.NODEJS_22_X,
  architecture: Architecture.ARM_64,
  entry: join(__dirname, '..', 'trigger', 'index.mjs'),
  environment: { INGRESS_GATEWAY_URL: ingress.gatewayUrl!, AGENT_TARGET: 'agent', STATUS_TABLE_NAME: statusTable.tableName },
  timeout: Duration.minutes(3),
  retryAttempts: 1,
  onFailure: new destinations.SqsDestination(dlq),
  // `@aws-cdk/aws-lambda-nodejs:sdkV3ExcludeSmithyPackages` excludes `@smithy/*` unless bundled explicitly.
  bundling: { bundleAwsSDK: true },
  logGroup: triggerLogs,
});
statusTable.grantReadWriteData(trigger);
events.addSubscription(new subscriptions.LambdaSubscription(trigger));
ingress.grantInvoke(trigger);
ingress.permitRoles('trigger', 'agent', [INVOKE_AGENT], [trigger.role!]);

const outputs = {
  EventsTopicArn: events.topicArn,
  StatusTableName: statusTable.tableName,
  DeadLetterQueueUrl: dlq.queueUrl,
  TriggerLogGroup: triggerLogs.logGroupName,
  RuntimeArn: runtime.agentRuntimeArn,
  ToolsGatewayUrl: tools.gatewayUrl!,
  IngressGatewayUrl: ingress.gatewayUrl!,
};
for (const [id, value] of Object.entries(outputs)) new CfnOutput(stack, id, { value });
