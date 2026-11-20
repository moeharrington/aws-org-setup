import { spawnSync } from 'node:child_process';
import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { App, CfnOutput, DockerImage, Duration, RemovalPolicy, Stack } from 'aws-cdk-lib';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Code, Function, Runtime as LambdaRuntime } from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import { PILOT_GATEWAY_PREFIX, gatewayGuardrailStatements, runtimeNetworkStatements } from './gateway-guardrails';
import { AGENTS_API, TOOLS_API, USERS_GROUP, USER_HEADER, USER_TOKEN_HEADER } from './identity';

// Phase 0a/0b AgentCore feasibility probe for team-a-dev (see agentcore-enablement-plan-sandbox.md).
const MODEL_ID = 'us.amazon.nova-lite-v1:0';
const TOOL_TARGET = 'inventory';
const AGENT_TARGET = 'agent';
const RECORDS_TARGET = 'records';
// Guardrails in Policy call Bedrock with the gateway role; the action has no resource type.
const guardrailChecks = new iam.PolicyStatement({ actions: ['bedrock:InvokeGuardrailChecks'], resources: ['*'] });

const app = new App();
const stack = new Stack(app, 'AgentCoreProbe', {
  stackName: 'agentcore-probe',
  env: { account: process.env.LZ_TARGET_ACCOUNT, region: process.env.LZ_REGION },
});
const { account, region } = stack;

const vpc = new ec2.Vpc(stack, 'Vpc', {
  availabilityZones: ['us-east-1a'], // use1-az1 in team-a-dev; Runtime VPC mode supports use1-az1, -az2, -az4 and -az6.
  natGateways: 0,
  subnetConfiguration: [{ name: 'Isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 }],
});
vpc.addGatewayEndpoint('S3', { service: ec2.GatewayVpcEndpointAwsService.S3 });
vpc.addInterfaceEndpoint('Logs', { service: ec2.InterfaceVpcEndpointAwsService.CLOUDWATCH_LOGS });
vpc.addInterfaceEndpoint('BedrockRuntime', { service: ec2.InterfaceVpcEndpointAwsService.BEDROCK_RUNTIME });
vpc.addInterfaceEndpoint('AgentCoreGateway', { service: ec2.InterfaceVpcEndpointAwsService.BEDROCK_AGENTCORE_GATEWAY });

const functionLogs = (id: string) =>
  new logs.LogGroup(stack, `${id}Logs`, { retention: logs.RetentionDays.ONE_DAY, removalPolicy: RemovalPolicy.DESTROY });
const toolFunction = new Function(stack, 'Tool', {
  runtime: LambdaRuntime.NODEJS_22_X,
  handler: 'index.handler',
  code: Code.fromAsset(join(__dirname, 'handler')),
  logGroup: functionLogs('Tool'),
});

const policyEngine = new agentcore.PolicyEngine(stack, 'PolicyEngine', { policyEngineName: 'agentcore_probe' });

const toolsGateway = new agentcore.Gateway(stack, 'ToolsGateway', {
  gatewayName: 'agentcore-probe-tools',
  authorizerConfiguration: agentcore.GatewayAuthorizer.usingAwsIam(),
  exceptionLevel: agentcore.GatewayExceptionLevel.DEBUG,
  policyEngineConfiguration: { policyEngine, mode: agentcore.PolicyEngineMode.ENFORCE },
});
const toolsTarget = toolsGateway.addLambdaTarget('InventoryTarget', {
  gatewayTargetName: TOOL_TARGET,
  lambdaFunction: toolFunction,
  toolSchema: agentcore.ToolSchema.fromInline(
    ['get_inventory', 'delete_item'].map((name) => ({
      name,
      description: name === 'get_inventory' ? 'Get the stock quantity of an item.' : 'Delete an item from the inventory.',
      inputSchema: {
        type: agentcore.SchemaDefinitionType.OBJECT,
        properties: { item: { type: agentcore.SchemaDefinitionType.STRING, description: 'Item name' } },
        required: ['item'],
      },
    })),
  ),
});

// 0b: probe users sign in to a Cognito user pool. Each gateway accepts only its own audience and client.
const userPool = new cognito.UserPool(stack, 'UserPool', {
  userPoolName: 'agentcore-probe',
  featurePlan: cognito.FeaturePlan.ESSENTIALS,
  selfSignUpEnabled: false,
  signInAliases: { username: true },
  accountRecovery: cognito.AccountRecovery.NONE,
  removalPolicy: RemovalPolicy.DESTROY,
});
const discoveryUrl = `https://cognito-idp.${region}.amazonaws.com/${userPool.userPoolId}/.well-known/openid-configuration`;
const apiScope = (id: string, api: typeof AGENTS_API) => {
  const scope = new cognito.ResourceServerScope({ scopeName: api.scope.split('/')[1], scopeDescription: api.scope });
  const server = userPool.addResourceServer(id, { identifier: api.identifier, scopes: [scope] });
  return cognito.OAuthScope.resourceServer(server, scope);
};
const agentsScope = apiScope('AgentsApi', AGENTS_API);
const toolsScope = apiScope('ToolsApi', TOOLS_API);
new cognito.UserPoolGroup(stack, 'UsersGroup', { userPool, groupName: USERS_GROUP });
const preTokenGeneration = new Function(stack, 'PreTokenGeneration', {
  runtime: LambdaRuntime.NODEJS_22_X,
  handler: 'index.handler',
  code: Code.fromAsset(join(__dirname, 'pre-token')),
  environment: { USERS_GROUP, SCOPES: `${AGENTS_API.scope} ${TOOLS_API.scope}` },
  logGroup: functionLogs('PreTokenGeneration'),
});
userPool.addTrigger(cognito.UserPoolOperation.PRE_TOKEN_GENERATION_CONFIG, preTokenGeneration, cognito.LambdaVersion.V2_0);
// There is no domain, so the code grant is unusable; it is there so the clients may carry the resource-server scopes.
const oAuth = (scopes: cognito.OAuthScope[]) => ({
  flows: { authorizationCodeGrant: true },
  callbackUrls: ['https://localhost/callback'],
  scopes,
});
const userClient = userPool.addClient('UserClient', {
  userPoolClientName: 'agentcore-probe-users',
  authFlows: { userPassword: true },
  oAuth: oAuth([agentsScope, toolsScope]),
  accessTokenValidity: Duration.minutes(5),
  idTokenValidity: Duration.minutes(5),
});
// GetDerivedToken doesn't check IAM, so this client's secret is what limits exchanges to the users-gateway interceptor.
const exchangeClient = userPool.addClient('ExchangeClient', {
  userPoolClientName: 'agentcore-probe-exchange',
  generateSecret: true,
  oAuth: oAuth([toolsScope]),
  accessTokenValidity: Duration.minutes(5),
  idTokenValidity: Duration.minutes(5),
});
// The L2 AuthFlow has no token-exchange flow.
(exchangeClient.node.defaultChild as cognito.CfnUserPoolClient).explicitAuthFlows = ['ALLOW_TOKEN_EXCHANGE_IMPERSONATION'];

const interceptor = (id: string, handler: string, environment: Record<string, string>) =>
  new NodejsFunction(stack, id, {
    runtime: LambdaRuntime.NODEJS_22_X,
    entry: join(__dirname, 'interceptors', 'index.mjs'),
    handler,
    environment,
    timeout: Duration.seconds(10),
    // GetDerivedToken is newer than the SDK in the Lambda runtime.
    bundling: { bundleAwsSDK: true },
    logGroup: functionLogs(id),
  });

// User-owned records behind a gateway that accepts only tools-audience tokens issued to the exchange client.
const userContextInterceptor = interceptor('UserContextInterceptor', 'userContext', { USER_HEADER });
const userToolsGateway = new agentcore.Gateway(stack, 'UserToolsGateway', {
  gatewayName: 'agentcore-probe-user-tools',
  authorizerConfiguration: agentcore.GatewayAuthorizer.usingCognito({
    userPool,
    allowedAudiences: [TOOLS_API.identifier],
    allowedClients: [exchangeClient],
    allowedScopes: [TOOLS_API.scope],
  }),
  exceptionLevel: agentcore.GatewayExceptionLevel.DEBUG,
  policyEngineConfiguration: { policyEngine, mode: agentcore.PolicyEngineMode.ENFORCE },
  interceptorConfigurations: [agentcore.LambdaInterceptor.forRequest(userContextInterceptor, { passRequestHeaders: true })],
});
const recordsFunction = new Function(stack, 'RecordsTool', {
  runtime: LambdaRuntime.NODEJS_22_X,
  handler: 'index.handler',
  code: Code.fromAsset(join(__dirname, 'records')),
  environment: { USER_HEADER },
  logGroup: functionLogs('RecordsTool'),
});
const recordsTarget = userToolsGateway.addLambdaTarget('RecordsTarget', {
  gatewayTargetName: RECORDS_TARGET,
  lambdaFunction: recordsFunction,
  toolSchema: agentcore.ToolSchema.fromInline([{
    name: 'get_my_records',
    description: "List the signed-in user's records.",
    inputSchema: {
      type: agentcore.SchemaDefinitionType.OBJECT,
      properties: { limit: { type: agentcore.SchemaDefinitionType.INTEGER, description: 'Maximum number of records' } },
    },
  }]),
});
// The L2 only takes a metadata configuration for API Gateway targets.
(recordsTarget.node.defaultChild as agentcore.CfnGatewayTarget).metadataConfiguration = { allowedRequestHeaders: [USER_HEADER] };

const pythonBundle = (outputDir: string): boolean => {
  const agentDir = join(__dirname, 'agent');
  const pip = spawnSync('python3', [
    '-m', 'pip', 'install', '--quiet', '--disable-pip-version-check', '--no-compile',
    '--platform', 'manylinux2014_aarch64', '--python-version', '3.13', '--implementation', 'cp', '--only-binary=:all:',
    '--target', outputDir, '-r', join(agentDir, 'requirements.txt'),
  ], { stdio: 'inherit' });
  if (pip.status !== 0) throw new Error('pip install for the agent bundle failed');
  copyFileSync(join(agentDir, 'main.py'), join(outputDir, 'main.py'));
  return true;
};

const runtime = new agentcore.Runtime(stack, 'Agent', {
  runtimeName: 'agentcore_probe',
  agentRuntimeArtifact: agentcore.AgentRuntimeArtifact.fromCodeAsset({
    path: join(__dirname, 'agent'),
    runtime: agentcore.AgentCoreRuntime.PYTHON_3_13,
    entrypoint: ['main.py'],
    bundling: { image: DockerImage.fromRegistry('unused'), local: { tryBundle: pythonBundle } },
  }),
  networkConfiguration: agentcore.RuntimeNetworkConfiguration.usingVpc(stack, {
    vpc,
    vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
  }),
  environmentVariables: {
    TOOLS_GATEWAY_URL: toolsGateway.gatewayUrl!,
    USER_TOOLS_GATEWAY_URL: userToolsGateway.gatewayUrl!,
    USER_TOKEN_HEADER,
    MODEL_ID,
  },
  requestHeaderConfiguration: { allowlistedHeaders: [USER_TOKEN_HEADER] },
});
runtime.addToRolePolicy(new iam.PolicyStatement({
  actions: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream'],
  resources: [
    `arn:aws:bedrock:${region}:${account}:inference-profile/${MODEL_ID}`,
    'arn:aws:bedrock:*::foundation-model/amazon.nova-lite-v1:0',
  ],
}));
toolsGateway.grantInvoke(runtime);

// Lets the e2e test act as a permitted MCP client and as a would-be direct Runtime caller.
const probeClient = new iam.Role(stack, 'ProbeClient', { assumedBy: new iam.AccountRootPrincipal() });
toolsGateway.grantInvoke(probeClient);
runtime.grantInvokeRuntime(probeClient);

// The gateway's IamEntity id is the assumed-role ARN without the session name.
const assumedRole = (role: iam.IRole) => `arn:aws:sts::${account}:assumed-role/${role.roleName}`;
const inventoryReaders = policyEngine.addPolicy('InventoryReaders', {
  policyName: 'inventory_readers',
  description: 'The agent Runtime and the probe client may read inventory; nobody may delete.',
  statement: agentcore.PolicyStatement.fromCedar(`permit(
  principal is AgentCore::IamEntity,
  action == AgentCore::Action::"${TOOL_TARGET}___get_inventory",
  resource == AgentCore::Gateway::"${toolsGateway.gatewayArn}"
) when {
  principal.id == "${assumedRole(runtime.role)}" ||
  principal.id == "${assumedRole(probeClient)}"
};`),
});
inventoryReaders.node.addDependency(toolsTarget);
toolsGateway.role.addToPrincipalPolicy(guardrailChecks);
userToolsGateway.role.addToPrincipalPolicy(guardrailChecks);

// A JWT caller is an OAuthUser whose id is the token subject; every claim is a string tag.
const recordReaders = policyEngine.addPolicy('RecordReaders', {
  policyName: 'record_readers',
  description: 'Users whose tools token carries the records.read scope may list their own records.',
  statement: agentcore.PolicyStatement.fromCedar(`permit(
  principal is AgentCore::OAuthUser,
  action == AgentCore::Action::"${RECORDS_TARGET}___get_my_records",
  resource == AgentCore::Gateway::"${userToolsGateway.gatewayArn}"
) when {
  principal.hasTag("scope") && principal.getTag("scope") like "*${TOOLS_API.scope}*"
};`),
});
recordReaders.node.addDependency(recordsTarget);

const inventoryGuardrailStatement = `forbid(
  principal,
  action == AgentCore::Action::"${TOOL_TARGET}___get_inventory",
  resource == AgentCore::Gateway::"${toolsGateway.gatewayArn}"
) when guardrails {
  BedrockGuardrails::PromptAttack(["JAILBREAK", "PROMPT_INJECTION"], [context.input.item]).maxConfidenceScore().greaterThan(decimal("0.4"))
};`;
const inventoryGuardrail = policyEngine.addPolicy('InventoryGuardrail', {
  policyName: 'inventory_guardrail',
  description: 'Logs prompt attacks in get_inventory arguments.',
  validationMode: agentcore.PolicyValidationMode.IGNORE_ALL_FINDINGS,
  statement: agentcore.PolicyStatement.fromCedar(inventoryGuardrailStatement),
});
inventoryGuardrail.node.addDependency(toolsTarget);
// Guardrail statements are only accepted in definition.policy (the L2 writes definition.cedar), and the L2 has no enforcement mode.
const inventoryGuardrailResource = inventoryGuardrail.node.defaultChild as agentcore.CfnPolicy;
inventoryGuardrailResource.definition = { policy: { statement: inventoryGuardrailStatement } };
inventoryGuardrailResource.enforcementMode = 'LOG_ONLY';

const ingressEngine = new agentcore.PolicyEngine(stack, 'IngressPolicyEngine', { policyEngineName: 'agentcore_probe_ingress' });
const ingressGateway = new agentcore.Gateway(stack, 'IngressGateway', {
  gatewayName: 'agentcore-probe-agents',
  authorizerConfiguration: agentcore.GatewayAuthorizer.usingAwsIam(),
  exceptionLevel: agentcore.GatewayExceptionLevel.DEBUG,
  policyEngineConfiguration: { policyEngine: ingressEngine, mode: agentcore.PolicyEngineMode.ENFORCE },
});
// Runtime targets need an HTTP gateway, which has no protocol type; the L2 always renders MCP.
const ingressGatewayResource = ingressGateway.node.defaultChild as agentcore.CfnGateway;
ingressGatewayResource.protocolType = undefined;
ingressGatewayResource.protocolConfiguration = undefined;
ingressGateway.role.addToPrincipalPolicy(guardrailChecks);
runtime.grantInvokeRuntime(ingressGateway.role);
ingressGateway.grantInvoke(probeClient);
// L1: the L2 GatewayTarget only models MCP target kinds (McpTargetType), not an HTTP Runtime target.
const agentTarget = new agentcore.CfnGatewayTarget(stack, 'AgentTarget', {
  gatewayIdentifier: ingressGateway.gatewayId,
  name: AGENT_TARGET,
  targetConfiguration: { http: { agentcoreRuntime: { arn: runtime.agentRuntimeArn, qualifier: 'DEFAULT' } } },
  credentialProviderConfigurations: [{ credentialProviderType: 'GATEWAY_IAM_ROLE' }],
});

// P3: an SNS event reaches the agent through a trigger Lambda that calls the ingress gateway with its own role.
const eventsTopic = new sns.Topic(stack, 'Events', { topicName: 'agentcore-probe-events' });
const triggerLogs = functionLogs('Trigger');
const trigger = new NodejsFunction(stack, 'Trigger', {
  runtime: LambdaRuntime.NODEJS_22_X,
  entry: join(__dirname, 'trigger', 'index.mjs'),
  environment: { INGRESS_GATEWAY_URL: ingressGateway.gatewayUrl!, AGENT_TARGET },
  timeout: Duration.minutes(3),
  retryAttempts: 0,
  logGroup: triggerLogs,
});
eventsTopic.addSubscription(new subscriptions.LambdaSubscription(trigger));
ingressGateway.grantInvoke(trigger);

const ingressCallers = ingressEngine.addPolicy('IngressCallers', {
  policyName: 'ingress_callers',
  description: 'The probe client and the event trigger may invoke the agent through the ingress gateway.',
  statement: agentcore.PolicyStatement.fromCedar(`permit(
  principal is AgentCore::IamEntity,
  action == AgentCore::Action::"${AGENT_TARGET}___POST:/invocations",
  resource == AgentCore::Gateway::"${ingressGateway.gatewayArn}"
) when {
  principal.id == "${assumedRole(probeClient)}" ||
  principal.id == "${assumedRole(trigger.role!)}"
};`),
});
ingressCallers.node.addDependency(agentTarget);

// Users call the agent with a user-client token. The interceptor exchanges it for a tools-audience one that the agent
// forwards to the user-tools gateway. User-client access tokens have no aud claim, so the client id stands in for it.
const exchangeSecret = new secretsmanager.Secret(stack, 'ExchangeClientSecret', {
  description: 'Client secret of the agentcore-probe-exchange user pool client.',
  secretStringValue: exchangeClient.userPoolClientSecret,
  removalPolicy: RemovalPolicy.DESTROY,
});
const tokenExchangeInterceptor = interceptor('TokenExchangeInterceptor', 'exchange', {
  EXCHANGE_CLIENT_ID: exchangeClient.userPoolClientId,
  EXCHANGE_SECRET_ARN: exchangeSecret.secretArn,
  AUDIENCE: TOOLS_API.identifier,
  SCOPE: TOOLS_API.scope,
  USER_TOKEN_HEADER,
});
exchangeSecret.grantRead(tokenExchangeInterceptor);
const usersGateway = new agentcore.Gateway(stack, 'UsersGateway', {
  gatewayName: 'agentcore-probe-users',
  authorizerConfiguration: agentcore.GatewayAuthorizer.usingCognito({
    userPool,
    allowedClients: [userClient],
    allowedScopes: [AGENTS_API.scope],
  }),
  exceptionLevel: agentcore.GatewayExceptionLevel.DEBUG,
  policyEngineConfiguration: { policyEngine: ingressEngine, mode: agentcore.PolicyEngineMode.ENFORCE },
  interceptorConfigurations: [agentcore.LambdaInterceptor.forRequest(tokenExchangeInterceptor, { passRequestHeaders: true })],
});
const usersGatewayResource = usersGateway.node.defaultChild as agentcore.CfnGateway;
usersGatewayResource.protocolType = undefined;
usersGatewayResource.protocolConfiguration = undefined;
usersGateway.role.addToPrincipalPolicy(guardrailChecks);
runtime.grantInvokeRuntime(usersGateway.role);
const userAgentTarget = new agentcore.CfnGatewayTarget(stack, 'UserAgentTarget', {
  gatewayIdentifier: usersGateway.gatewayId,
  name: AGENT_TARGET,
  targetConfiguration: { http: { agentcoreRuntime: { arn: runtime.agentRuntimeArn, qualifier: 'DEFAULT' } } },
  credentialProviderConfigurations: [{ credentialProviderType: 'GATEWAY_IAM_ROLE' }],
  metadataConfiguration: { allowedRequestHeaders: [USER_TOKEN_HEADER] },
});
const userCallers = ingressEngine.addPolicy('UserCallers', {
  policyName: 'user_callers',
  description: 'Users with the agents invoke scope may invoke the agent through the users gateway.',
  statement: agentcore.PolicyStatement.fromCedar(`permit(
  principal is AgentCore::OAuthUser,
  action == AgentCore::Action::"${AGENT_TARGET}___POST:/invocations",
  resource == AgentCore::Gateway::"${usersGateway.gatewayArn}"
) when {
  principal.hasTag("scope") && principal.getTag("scope") like "*${AGENTS_API.scope}*"
};`),
});
userCallers.node.addDependency(userAgentTarget);

// Only the two front-door gateways may invoke the Runtime, even for callers whose identity policy allows it.
// L1: the Runtime L2 has no resource policy API.
const runtimeCallers = [ingressGateway.role.roleArn, usersGateway.role.roleArn];
new agentcore.CfnResourcePolicy(stack, 'AgentResourcePolicy', {
  resourceArn: runtime.agentRuntimeArn,
  policy: stack.toJsonString({
    Version: '2012-10-17',
    Statement: [
      {
        Sid: 'AllowIngressGateway',
        Effect: 'Allow',
        Principal: { AWS: runtimeCallers },
        Action: 'bedrock-agentcore:InvokeAgentRuntime',
        Resource: runtime.agentRuntimeArn,
      },
      {
        Sid: 'DenyEveryoneElse',
        Effect: 'Deny',
        Principal: '*',
        Action: [
          'bedrock-agentcore:InvokeAgentRuntime',
          'bedrock-agentcore:InvokeAgentRuntimeForUser',
          'bedrock-agentcore:InvokeAgentRuntimeCommand',
          'bedrock-agentcore:InvokeAgentRuntimeCommandShell',
          'bedrock-agentcore:InvokeAgentRuntimeWithWebSocketStream',
          'bedrock-agentcore:InvokeAgentRuntimeWithWebSocketStreamForUser',
        ],
        Resource: runtime.agentRuntimeArn,
        Condition: { ArnNotEquals: { 'aws:PrincipalArn': runtimeCallers } },
      },
    ],
  }),
});

const gatewayLogs = { Tools: toolsGateway, Ingress: ingressGateway, Users: usersGateway, UserTools: userToolsGateway };
for (const [id, gateway] of Object.entries(gatewayLogs)) {
  const logGroup = new logs.LogGroup(stack, `${id}GatewayLogs`, {
    logGroupName: `/aws/vendedlogs/bedrock-agentcore/gateway/APPLICATION_LOGS/agentcore-probe-${id.toLowerCase()}-gateway`,
    retention: logs.RetentionDays.ONE_DAY,
    removalPolicy: RemovalPolicy.DESTROY,
  });
  agentcore.configureLoggingDelivery(gateway, gateway.gatewayArn, [
    { logType: agentcore.LogType.APPLICATION_LOGS, destination: agentcore.LoggingDestination.cloudWatchLogs(logGroup) },
  ]);
  new CfnOutput(stack, `${id}GatewayLogGroup`, { value: logGroup.logGroupName });
}

// Condition-key pilot (0a.4): the test creates and updates gateways as PilotCaller, whose identity policy carries the draft SCP.
const pilotEngine = new agentcore.PolicyEngine(stack, 'PilotPolicyEngine', { policyEngineName: 'agentcore_probe_pilot' });
const pilotGatewayArns = `arn:aws:bedrock-agentcore:${region}:${account}:gateway/${PILOT_GATEWAY_PREFIX}*`;
const pilotGatewayRole = new iam.Role(stack, 'PilotGatewayRole', {
  assumedBy: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com', {
    conditions: { StringEquals: { 'aws:SourceAccount': account }, ArnLike: { 'aws:SourceArn': pilotGatewayArns } },
  }),
});
pilotGatewayRole.addToPrincipalPolicy(new iam.PolicyStatement({
  actions: ['bedrock-agentcore:GetPolicyEngine', 'bedrock-agentcore:AuthorizeAction', 'bedrock-agentcore:PartiallyAuthorizeActions'],
  resources: [pilotEngine.policyEngineArn, pilotGatewayArns],
}));
const pilotCaller = new iam.Role(stack, 'PilotCaller', { assumedBy: new iam.AccountRootPrincipal() });
pilotCaller.addToPrincipalPolicy(new iam.PolicyStatement({
  actions: [
    'bedrock-agentcore:CreateGateway',
    'bedrock-agentcore:UpdateGateway',
    'bedrock-agentcore:GetGateway',
    'bedrock-agentcore:DeleteGateway',
  ],
  resources: ['*'],
}));
pilotCaller.addToPrincipalPolicy(new iam.PolicyStatement({
  actions: ['bedrock-agentcore:GetPolicyEngine'],
  resources: [pilotEngine.policyEngineArn],
}));
pilotCaller.addToPrincipalPolicy(new iam.PolicyStatement({ actions: ['iam:PassRole'], resources: [pilotGatewayRole.roleArn] }));
// CreateGateway creates the gateway's workload identity with the caller's credentials.
const workloadIdentities = `arn:aws:bedrock-agentcore:${region}:${account}:workload-identity-directory/default`;
pilotCaller.addToPrincipalPolicy(new iam.PolicyStatement({
  actions: [
    'bedrock-agentcore:CreateWorkloadIdentity',
    'bedrock-agentcore:GetWorkloadIdentity',
    'bedrock-agentcore:UpdateWorkloadIdentity',
    'bedrock-agentcore:DeleteWorkloadIdentity',
  ],
  resources: [workloadIdentities, `${workloadIdentities}/workload-identity/${PILOT_GATEWAY_PREFIX}*`],
}));
for (const statement of [...gatewayGuardrailStatements(['ENFORCE'], [discoveryUrl]), ...runtimeNetworkStatements()]) {
  pilotCaller.addToPrincipalPolicy(iam.PolicyStatement.fromJson(statement));
}

const subnet = vpc.isolatedSubnets[0].node.defaultChild as ec2.CfnSubnet;
const outputs: Record<string, string> = {
  ToolsGatewayUrl: toolsGateway.gatewayUrl!,
  ToolsGatewayArn: toolsGateway.gatewayArn,
  IngressGatewayId: ingressGateway.gatewayId,
  IngressGatewayArn: ingressGateway.gatewayArn,
  IngressGatewayUrl: ingressGateway.gatewayUrl!,
  AgentTargetName: AGENT_TARGET,
  RuntimeArn: runtime.agentRuntimeArn,
  RuntimeId: runtime.agentRuntimeId,
  RuntimeRoleArn: runtime.role.roleArn,
  ToolFunctionName: toolFunction.functionName,
  EventsTopicArn: eventsTopic.topicArn,
  TriggerFunctionName: trigger.functionName,
  TriggerLogGroup: triggerLogs.logGroupName,
  ToolTargetName: TOOL_TARGET,
  ProbeClientRoleArn: probeClient.roleArn,
  SubnetAzId: subnet.attrAvailabilityZoneId,
  ModelId: MODEL_ID,
  ToolsPolicyEngineId: policyEngine.policyEngineId,
  InventoryGuardrailPolicyId: inventoryGuardrail.policyId,
  IngressPolicyEngineId: ingressEngine.policyEngineId,
  PilotCallerRoleArn: pilotCaller.roleArn,
  PilotGatewayRoleArn: pilotGatewayRole.roleArn,
  PilotPolicyEngineArn: pilotEngine.policyEngineArn,
  UsersGatewayUrl: usersGateway.gatewayUrl!,
  UserToolsGatewayUrl: userToolsGateway.gatewayUrl!,
  RecordsTargetName: RECORDS_TARGET,
  UserPoolId: userPool.userPoolId,
  UserPoolDiscoveryUrl: discoveryUrl,
  UserClientId: userClient.userPoolClientId,
  ExchangeClientId: exchangeClient.userPoolClientId,
};
for (const [id, value] of Object.entries(outputs)) new CfnOutput(stack, id, { value });
