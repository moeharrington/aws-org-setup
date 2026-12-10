import { join } from 'node:path';
import { App, CfnOutput, Duration, RemovalPolicy, Stack } from 'aws-cdk-lib';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Architecture, Code, Function, Runtime } from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import { AgentCoreGatewayBaseline, AgentCoreRuntimeBaseline, INVOKE_AGENT, parseAgentCoreAvailabilityMode } from '@lz/agentcore-constructs';

// P4 human-approval workflow. The agent Runtime can only propose PENDING actions into `approval-agent-requests` (with
// SHA-256 payload hash and 24h max TTL) and has zero IAM or Cedar permission to approve or execute the side effect.
// Members of the Cognito `approvers` group record APPROVED / REJECTED through the JWT `approvals` gateway (bound to
// authenticated `sub`), and a separate `ExecutorRole` atomically transitions APPROVED -> EXECUTED and writes the
// refund ledger record once.
const NAME = 'approval-agent';
const MODEL_ID = 'us.amazon.nova-lite-v1:0';
const APPROVALS_API = { identifier: `${NAME}-approvals`, scope: `${NAME}-approvals/decide` };
const APPROVERS_GROUP = 'approvers';
const REQUESTERS_GROUP = 'requesters';
const APPROVER_HEADER = 'X-Approver-Sub';

const app = new App();
const stack = new Stack(app, 'ApprovalAgent', {
  stackName: NAME,
  env: { account: process.env.LZ_TARGET_ACCOUNT, region: process.env.LZ_REGION },
});
const logGroup = (id: string) =>
  new logs.LogGroup(stack, `${id}Logs`, { retention: logs.RetentionDays.ONE_WEEK, removalPolicy: RemovalPolicy.DESTROY });

const requestsTable = new dynamodb.Table(stack, 'RequestsTable', {
  tableName: `${NAME}-requests`,
  partitionKey: { name: 'requestId', type: dynamodb.AttributeType.STRING },
  billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
  timeToLiveAttribute: 'expiresAt',
  removalPolicy: RemovalPolicy.DESTROY,
});
const ledgerTable = new dynamodb.Table(stack, 'LedgerTable', {
  tableName: `${NAME}-ledger`,
  partitionKey: { name: 'ledgerId', type: dynamodb.AttributeType.STRING },
  billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
  timeToLiveAttribute: 'expiresAt',
  removalPolicy: RemovalPolicy.DESTROY,
});

// Separate Cognito pool with distinct `approvers` and `requesters` groups; only `approvers` receive the decide scope.
const userPool = new cognito.UserPool(stack, 'UserPool', {
  userPoolName: NAME,
  featurePlan: cognito.FeaturePlan.ESSENTIALS,
  selfSignUpEnabled: false,
  signInAliases: { username: true },
  accountRecovery: cognito.AccountRecovery.NONE,
  removalPolicy: RemovalPolicy.DESTROY,
});
const decideScopeDef = new cognito.ResourceServerScope({ scopeName: 'decide', scopeDescription: APPROVALS_API.scope });
const approvalsServer = userPool.addResourceServer('ApprovalsApi', {
  identifier: APPROVALS_API.identifier,
  scopes: [decideScopeDef],
});
const decideScope = cognito.OAuthScope.resourceServer(approvalsServer, decideScopeDef);
new cognito.UserPoolGroup(stack, 'ApproverUsers', { userPool, groupName: APPROVERS_GROUP });
new cognito.UserPoolGroup(stack, 'RequesterUsers', { userPool, groupName: REQUESTERS_GROUP });
userPool.addTrigger(
  cognito.UserPoolOperation.PRE_TOKEN_GENERATION_CONFIG,
  new Function(stack, 'PreTokenGeneration', {
    runtime: Runtime.NODEJS_22_X,
    architecture: Architecture.ARM_64,
    handler: 'index.handler',
    code: Code.fromAsset(join(__dirname, '..', 'pre-token')),
    environment: { APPROVERS_GROUP, APPROVE_SCOPE: APPROVALS_API.scope },
    logGroup: logGroup('PreTokenGeneration'),
  }),
  cognito.LambdaVersion.V2_0,
);
const approverClient = userPool.addClient('ApproverClient', {
  userPoolClientName: `${NAME}-approvers`,
  authFlows: { userPassword: true },
  oAuth: { flows: { authorizationCodeGrant: true }, callbackUrls: ['https://localhost/callback'], scopes: [decideScope] },
  accessTokenValidity: Duration.minutes(5),
  idTokenValidity: Duration.minutes(5),
});

const bundledHandler = (id: string, handler: string, environment: Record<string, string>) =>
  new NodejsFunction(stack, id, {
    runtime: Runtime.NODEJS_22_X,
    architecture: Architecture.ARM_64,
    entry: join(__dirname, '..', 'handlers', 'index.mjs'),
    handler,
    environment,
    timeout: Duration.seconds(15),
    bundling: { bundleAwsSDK: true },
    logGroup: logGroup(id),
  });

const proposalTool = bundledHandler('ProposalTool', 'propose', { REQUESTS_TABLE_NAME: requestsTable.tableName });
requestsTable.grant(proposalTool, 'dynamodb:PutItem', 'dynamodb:GetItem');

const approvalTool = bundledHandler('ApprovalTool', 'decide', {
  REQUESTS_TABLE_NAME: requestsTable.tableName,
  APPROVER_HEADER,
});
requestsTable.grant(approvalTool, 'dynamodb:GetItem', 'dynamodb:UpdateItem');

const executorTool = bundledHandler('ExecutorTool', 'execute', {
  REQUESTS_TABLE_NAME: requestsTable.tableName,
  LEDGER_TABLE_NAME: ledgerTable.tableName,
});
requestsTable.grant(executorTool, 'dynamodb:GetItem', 'dynamodb:UpdateItem');
ledgerTable.grant(executorTool, 'dynamodb:PutItem', 'dynamodb:GetItem');

// IAM tools gateway: `proposals` is open to the agent Runtime and caller; `executor` is restricted to ExecutorRole.
const tools = new AgentCoreGatewayBaseline(stack, 'Tools', { gatewayName: `${NAME}-tools`, protocol: 'mcp' });
tools.addLambdaTool('proposals', {
  fn: proposalTool,
  tools: [
    {
      name: 'propose_refund',
      description: 'Create a PENDING refund approval request.',
      inputSchema: {
        type: agentcore.SchemaDefinitionType.OBJECT,
        properties: {
          orderId: { type: agentcore.SchemaDefinitionType.STRING, description: 'Order identifier, e.g. ORD-9001' },
          amountCents: { type: agentcore.SchemaDefinitionType.INTEGER, description: 'Refund amount in cents (1..1000000)' },
          reason: { type: agentcore.SchemaDefinitionType.STRING, description: 'Business reason for the refund' },
          ttlSeconds: { type: agentcore.SchemaDefinitionType.INTEGER, description: 'Optional expiry in seconds (1..86400)' },
        },
        required: ['orderId', 'amountCents', 'reason'],
      },
    },
    {
      name: 'get_approval_status',
      description: 'Inspect the current approval status of a refund request.',
      inputSchema: {
        type: agentcore.SchemaDefinitionType.OBJECT,
        properties: { requestId: { type: agentcore.SchemaDefinitionType.STRING, description: 'Approval request UUID' } },
        required: ['requestId'],
      },
    },
  ],
});
tools.forbidPromptAttacks('proposal-guardrail', 'proposals', ['propose_refund'], ['context.input.orderId', 'context.input.reason']);

tools.addLambdaTool('executor', {
  fn: executorTool,
  tools: [
    {
      name: 'execute_refund',
      description: 'Execute a human-approved refund request atomically once.',
      inputSchema: {
        type: agentcore.SchemaDefinitionType.OBJECT,
        properties: {
          requestId: { type: agentcore.SchemaDefinitionType.STRING, description: 'Approved request UUID' },
          orderId: { type: agentcore.SchemaDefinitionType.STRING, description: 'Order identifier matching the approved payload' },
          amountCents: { type: agentcore.SchemaDefinitionType.INTEGER, description: 'Refund amount in cents matching the approved payload' },
          reason: { type: agentcore.SchemaDefinitionType.STRING, description: 'Reason matching the approved payload' },
        },
        required: ['requestId', 'orderId', 'amountCents', 'reason'],
      },
    },
  ],
});

// Cognito JWT approvals gateway: only tokens with the `decide` scope (granted solely to `approvers`) enter, and the
// request interceptor overwrites X-Approver-Sub from the verified JWT `sub`.
const approverInterceptor = new Function(stack, 'ApproverContextInterceptor', {
  runtime: Runtime.NODEJS_22_X,
  architecture: Architecture.ARM_64,
  handler: 'index.approverContext',
  code: Code.fromAsset(join(__dirname, '..', 'interceptors')),
  environment: { APPROVER_HEADER },
  timeout: Duration.seconds(10),
  logGroup: logGroup('ApproverContextInterceptor'),
});
const approvals = new AgentCoreGatewayBaseline(stack, 'Approvals', {
  gatewayName: `${NAME}-approvals`,
  protocol: 'mcp',
  authorizer: agentcore.GatewayAuthorizer.usingCognito({
    userPool,
    allowedClients: [approverClient],
    allowedScopes: [APPROVALS_API.scope],
  }),
  interceptors: [agentcore.LambdaInterceptor.forRequest(approverInterceptor, { passRequestHeaders: true })],
});
approvals.addLambdaTool('approvals', {
  fn: approvalTool,
  tools: [
    {
      name: 'decide_refund',
      description: 'Approve or reject a pending refund request as an authenticated human approver.',
      inputSchema: {
        type: agentcore.SchemaDefinitionType.OBJECT,
        properties: {
          requestId: { type: agentcore.SchemaDefinitionType.STRING, description: 'Pending request UUID' },
          decision: { type: agentcore.SchemaDefinitionType.STRING, description: 'APPROVED or REJECTED' },
          note: { type: agentcore.SchemaDefinitionType.STRING, description: 'Optional decision rationale' },
        },
        required: ['requestId', 'decision'],
      },
    },
  ],
  allowedRequestHeaders: [APPROVER_HEADER],
});
approvals.permitScope('human-approvers', 'approvals', ['decide_refund'], APPROVALS_API.scope);

const runtime = new AgentCoreRuntimeBaseline(stack, 'Agent', {
  availabilityMode: parseAgentCoreAvailabilityMode(process.env.LZ_AVAILABILITY_MODE ?? app.node.tryGetContext('availabilityMode') ?? 'single-az'),
  runtimeName: NAME.replace(/-/g, '_'),
  codePath: join(__dirname, '..', 'agent'),
  models: [MODEL_ID],
  environmentVariables: { TOOLS_GATEWAY_URL: tools.gatewayUrl!, MODEL_ID },
});

const callerRole = new iam.Role(stack, 'Caller', { assumedBy: new iam.AccountRootPrincipal() });
const executorRole = new iam.Role(stack, 'Executor', { assumedBy: new iam.AccountRootPrincipal() });

tools.grantInvoke(runtime.role);
tools.grantInvoke(callerRole);
tools.grantInvoke(executorRole);
tools.permitRoles('agent-proposals', 'proposals', ['propose_refund', 'get_approval_status'], [runtime.role, callerRole]);
tools.permitRoles('trusted-executor', 'executor', ['execute_refund'], [executorRole]);

const ingress = new AgentCoreGatewayBaseline(stack, 'Ingress', { gatewayName: `${NAME}-ingress`, protocol: 'http' });
ingress.addRuntimeTarget('agent', runtime);
ingress.grantInvoke(callerRole);
ingress.permitRoles('callers', 'agent', [INVOKE_AGENT], [callerRole]);

const outputs = {
  IngressGatewayUrl: ingress.gatewayUrl!,
  AgentTarget: 'agent',
  CallerRoleArn: callerRole.roleArn,
  ToolsGatewayUrl: tools.gatewayUrl!,
  ApprovalsGatewayUrl: approvals.gatewayUrl!,
  ExecutorRoleArn: executorRole.roleArn,
  RuntimeArn: runtime.agentRuntimeArn,
  UserPoolId: userPool.userPoolId,
  ApproverClientId: approverClient.userPoolClientId,
  ApproversGroup: APPROVERS_GROUP,
  RequestersGroup: REQUESTERS_GROUP,
  RequestsTableName: requestsTable.tableName,
  LedgerTableName: ledgerTable.tableName,
};
for (const [id, value] of Object.entries(outputs)) new CfnOutput(stack, id, { value });
