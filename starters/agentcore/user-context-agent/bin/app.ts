import { join } from 'node:path';
import { App, CfnOutput, Duration, RemovalPolicy, Stack, Validations } from 'aws-cdk-lib';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import { Architecture, Code, Function, Runtime } from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { AgentCoreGatewayBaseline, AgentCoreRuntimeBaseline, INVOKE_AGENT, parseAgentCoreAvailabilityMode } from '@lz/agentcore-constructs';

// P2 interactive agent with user context. A signed-in user calls the users gateway with a user-client token; its
// interceptor exchanges that for a tools-audience token, which the agent forwards to the user-tools gateway. That
// gateway's interceptor passes the token subject to the records tool, which returns only that user's records.
const NAME = 'user-context-agent';
const MODEL_ID = 'us.amazon.nova-lite-v1:0';
const AGENTS_API = { identifier: `${NAME}-agents`, scope: `${NAME}-agents/invoke` };
const TOOLS_API = { identifier: `${NAME}-tools`, scope: `${NAME}-tools/records.read` };
const USERS_GROUP = 'agent-users';
// Interceptors set these headers and override any client value.
const USER_TOKEN_HEADER = 'X-Amzn-Bedrock-AgentCore-Runtime-Custom-User-Token';
const USER_HEADER = 'X-Agent-User';

const app = new App();
const stack = new Stack(app, 'UserContextAgent', {
  stackName: NAME,
  env: { account: process.env.LZ_TARGET_ACCOUNT, region: process.env.LZ_REGION },
});
const logGroup = (id: string) =>
  new logs.LogGroup(stack, `${id}Logs`, { retention: logs.RetentionDays.ONE_WEEK, removalPolicy: RemovalPolicy.DESTROY });
const nodeFunction = (id: string, dir: string, environment: Record<string, string>) =>
  new Function(stack, id, {
    runtime: Runtime.NODEJS_22_X,
    architecture: Architecture.ARM_64,
    handler: 'index.handler',
    code: Code.fromAsset(join(__dirname, '..', dir)),
    environment,
    logGroup: logGroup(id),
  });

// Users sign in to this pool; members of the group get both scopes, since token exchange can only narrow scopes.
const userPool = new cognito.UserPool(stack, 'UserPool', {
  userPoolName: NAME,
  featurePlan: cognito.FeaturePlan.ESSENTIALS,
  selfSignUpEnabled: false,
  signInAliases: { username: true },
  accountRecovery: cognito.AccountRecovery.NONE,
  removalPolicy: RemovalPolicy.DESTROY,
});
const apiScope = (id: string, api: typeof AGENTS_API) => {
  const scope = new cognito.ResourceServerScope({ scopeName: api.scope.split('/')[1], scopeDescription: api.scope });
  const server = userPool.addResourceServer(id, { identifier: api.identifier, scopes: [scope] });
  return cognito.OAuthScope.resourceServer(server, scope);
};
const agentsScope = apiScope('AgentsApi', AGENTS_API);
const toolsScope = apiScope('ToolsApi', TOOLS_API);
new cognito.UserPoolGroup(stack, 'AgentUsers', { userPool, groupName: USERS_GROUP });
userPool.addTrigger(
  cognito.UserPoolOperation.PRE_TOKEN_GENERATION_CONFIG,
  nodeFunction('PreTokenGeneration', 'pre-token', { USERS_GROUP, SCOPES: `${AGENTS_API.scope} ${TOOLS_API.scope}` }),
  cognito.LambdaVersion.V2_0,
);
// The code grant is there only so the clients may carry the resource-server scopes.
const oAuth = (scopes: cognito.OAuthScope[]) => ({ flows: { authorizationCodeGrant: true }, callbackUrls: ['https://localhost/callback'], scopes });
const userClient = userPool.addClient('UserClient', {
  userPoolClientName: `${NAME}-users`,
  authFlows: { userPassword: true },
  oAuth: oAuth([agentsScope, toolsScope]),
  accessTokenValidity: Duration.minutes(5),
  idTokenValidity: Duration.minutes(5),
});
// GetDerivedToken doesn't check IAM: this client's secret is what limits exchanges to the users-gateway interceptor.
const exchangeClient = userPool.addClient('ExchangeClient', {
  userPoolClientName: `${NAME}-exchange`,
  generateSecret: true,
  oAuth: oAuth([toolsScope]),
  accessTokenValidity: Duration.minutes(5),
  idTokenValidity: Duration.minutes(5),
});
// The L2 AuthFlow has no token-exchange flow.
const cfnExchangeClient = exchangeClient.node.defaultChild as cognito.CfnUserPoolClient;
cfnExchangeClient.explicitAuthFlows = ['ALLOW_TOKEN_EXCHANGE_IMPERSONATION'];
Validations.of(cfnExchangeClient).acknowledge({
  id: 'CloudFormation-Validate::W3030',
  reason: 'Cognito supports ALLOW_TOKEN_EXCHANGE_IMPERSONATION; bundled schema is stale.',
});
const exchangeSecret = new secretsmanager.Secret(stack, 'ExchangeClientSecret', {
  description: `Client secret of the ${NAME}-exchange user pool client.`,
  secretStringValue: exchangeClient.userPoolClientSecret,
  removalPolicy: RemovalPolicy.DESTROY,
});

const interceptor = (id: string, handler: string, environment: Record<string, string>) =>
  new NodejsFunction(stack, id, {
    runtime: Runtime.NODEJS_22_X,
    architecture: Architecture.ARM_64,
    entry: join(__dirname, '..', 'interceptors', 'index.mjs'),
    handler,
    environment,
    timeout: Duration.seconds(10),
    // GetDerivedToken is newer than the SDK in the Lambda runtime.
    bundling: { bundleAwsSDK: true },
    logGroup: logGroup(id),
  });

// User-tools gateway: tools-audience tokens issued to the exchange client only.
const userTools = new AgentCoreGatewayBaseline(stack, 'UserTools', {
  gatewayName: `${NAME}-user-tools`,
  protocol: 'mcp',
  authorizer: agentcore.GatewayAuthorizer.usingCognito({
    userPool,
    allowedAudiences: [TOOLS_API.identifier],
    allowedClients: [exchangeClient],
    allowedScopes: [TOOLS_API.scope],
  }),
  interceptors: [agentcore.LambdaInterceptor.forRequest(interceptor('UserContextInterceptor', 'userContext', { USER_HEADER }), { passRequestHeaders: true })],
});
userTools.addLambdaTool('records', {
  fn: nodeFunction('RecordsTool', 'records', { USER_HEADER }),
  tools: [{
    name: 'get_my_records',
    description: "List the signed-in user's records.",
    inputSchema: {
      type: agentcore.SchemaDefinitionType.OBJECT,
      properties: { limit: { type: agentcore.SchemaDefinitionType.INTEGER, description: 'Maximum number of records' } },
    },
  }],
  allowedRequestHeaders: [USER_HEADER],
});
userTools.permitScope('record-readers', 'records', ['get_my_records'], TOOLS_API.scope);

const runtime = new AgentCoreRuntimeBaseline(stack, 'Agent', {
  availabilityMode: parseAgentCoreAvailabilityMode(process.env.LZ_AVAILABILITY_MODE ?? app.node.tryGetContext('availabilityMode') ?? 'single-az'),
  runtimeName: NAME.replace(/-/g, '_'),
  codePath: join(__dirname, '..', 'agent'),
  models: [MODEL_ID],
  environmentVariables: { USER_TOOLS_GATEWAY_URL: userTools.gatewayUrl!, USER_TOKEN_HEADER, MODEL_ID },
  allowlistedHeaders: [USER_TOKEN_HEADER],
});

// Users gateway: user-client tokens with the agents scope; the interceptor exchanges them for the agent.
const exchange = interceptor('TokenExchangeInterceptor', 'exchange', {
  EXCHANGE_CLIENT_ID: exchangeClient.userPoolClientId,
  EXCHANGE_SECRET_ARN: exchangeSecret.secretArn,
  AUDIENCE: TOOLS_API.identifier,
  SCOPE: TOOLS_API.scope,
  USER_TOKEN_HEADER,
});
exchangeSecret.grantRead(exchange);
const users = new AgentCoreGatewayBaseline(stack, 'Users', {
  gatewayName: `${NAME}-users`,
  protocol: 'http',
  authorizer: agentcore.GatewayAuthorizer.usingCognito({ userPool, allowedClients: [userClient], allowedScopes: [AGENTS_API.scope] }),
  interceptors: [agentcore.LambdaInterceptor.forRequest(exchange, { passRequestHeaders: true })],
});
users.addRuntimeTarget('agent', runtime, { allowedRequestHeaders: [USER_TOKEN_HEADER] });
users.permitScope('agent-users', 'agent', [INVOKE_AGENT], AGENTS_API.scope);

const outputs = {
  GatewayUrl: users.gatewayUrl!,
  UserToolsGatewayUrl: userTools.gatewayUrl!,
  AgentTarget: 'agent',
  RuntimeArn: runtime.agentRuntimeArn,
  UserPoolId: userPool.userPoolId,
  UserClientId: userClient.userPoolClientId,
  UsersGroup: USERS_GROUP,
  TokenExchangeLogGroup: exchange.logGroup.logGroupName,
};
for (const [id, value] of Object.entries(outputs)) new CfnOutput(stack, id, { value });
