import { join } from 'node:path';
import { App, CfnOutput, Duration, RemovalPolicy, Stack } from 'aws-cdk-lib';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import { Architecture, Code, Function, Runtime } from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import { AgentGateway, AgentRuntime, INVOKE_AGENT } from '@lz/agentcore-constructs';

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

const tools = new AgentGateway(stack, 'Tools', { gatewayName: `${NAME}-tools`, protocol: 'mcp' });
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

const runtime = new AgentRuntime(stack, 'Agent', {
  runtimeName: NAME.replace(/-/g, '_'),
  codePath: join(__dirname, '..', 'agent'),
  models: [MODEL_ID],
  environmentVariables: { TOOLS_GATEWAY_URL: tools.url, MODEL_ID },
});
tools.grantInvoke(runtime.role);
tools.permitRoles('agent', 'tickets', ['get_ticket'], [runtime.role]);

const ingress = new AgentGateway(stack, 'Ingress', { gatewayName: `${NAME}-ingress`, protocol: 'http' });
ingress.addRuntimeTarget('agent', runtime);

const events = new sns.Topic(stack, 'Events', { topicName: `${NAME}-events` });
const triggerLogs = logGroup('Trigger');
const trigger = new NodejsFunction(stack, 'Trigger', {
  runtime: Runtime.NODEJS_22_X,
  architecture: Architecture.ARM_64,
  entry: join(__dirname, '..', 'trigger', 'index.mjs'),
  environment: { INGRESS_GATEWAY_URL: ingress.url, AGENT_TARGET: 'agent' },
  timeout: Duration.minutes(3),
  retryAttempts: 0,
  // `@aws-cdk/aws-lambda-nodejs:sdkV3ExcludeSmithyPackages` excludes `@smithy/*` unless bundled explicitly.
  bundling: { bundleAwsSDK: true },
  logGroup: triggerLogs,
});
events.addSubscription(new subscriptions.LambdaSubscription(trigger));
ingress.grantInvoke(trigger);
ingress.permitRoles('trigger', 'agent', [INVOKE_AGENT], [trigger.role!]);

const outputs = {
  EventsTopicArn: events.topicArn,
  TriggerLogGroup: triggerLogs.logGroupName,
  RuntimeArn: runtime.arn,
  ToolsGatewayUrl: tools.url,
  IngressGatewayUrl: ingress.url,
};
for (const [id, value] of Object.entries(outputs)) new CfnOutput(stack, id, { value });
