import { spawnSync } from 'node:child_process';
import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { App, CfnOutput, DockerImage, RemovalPolicy, Stack } from 'aws-cdk-lib';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Code, Function, Runtime as LambdaRuntime } from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import { PILOT_GATEWAY_PREFIX, gatewayGuardrailStatements } from './gateway-guardrails';

// Phase 0a AgentCore feasibility probe for team-a-dev (see agentcore-enablement-plan-sandbox.md).
const MODEL_ID = 'us.amazon.nova-lite-v1:0';
const TOOL_TARGET = 'inventory';
const AGENT_TARGET = 'agent';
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

const toolFunction = new Function(stack, 'Tool', {
  runtime: LambdaRuntime.NODEJS_22_X,
  handler: 'index.handler',
  code: Code.fromAsset(join(__dirname, 'handler')),
  logGroup: new logs.LogGroup(stack, 'ToolLogs', { retention: logs.RetentionDays.ONE_DAY, removalPolicy: RemovalPolicy.DESTROY }),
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
  environmentVariables: { TOOLS_GATEWAY_URL: toolsGateway.gatewayUrl!, MODEL_ID },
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
const ingressCallers = ingressEngine.addPolicy('IngressCallers', {
  policyName: 'ingress_callers',
  description: 'The probe client may invoke the agent through the ingress gateway.',
  statement: agentcore.PolicyStatement.fromCedar(`permit(
  principal is AgentCore::IamEntity,
  action == AgentCore::Action::"${AGENT_TARGET}___POST:/invocations",
  resource == AgentCore::Gateway::"${ingressGateway.gatewayArn}"
) when {
  principal.id == "${assumedRole(probeClient)}"
};`),
});
ingressCallers.node.addDependency(agentTarget);

// Only the ingress gateway may invoke the Runtime, even for callers whose identity policy allows it.
// L1: the Runtime L2 has no resource policy API.
new agentcore.CfnResourcePolicy(stack, 'AgentResourcePolicy', {
  resourceArn: runtime.agentRuntimeArn,
  policy: stack.toJsonString({
    Version: '2012-10-17',
    Statement: [
      {
        Sid: 'AllowIngressGateway',
        Effect: 'Allow',
        Principal: { AWS: ingressGateway.role.roleArn },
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
        Condition: { ArnNotEquals: { 'aws:PrincipalArn': ingressGateway.role.roleArn } },
      },
    ],
  }),
});

const gatewayLogs = { Tools: toolsGateway, Ingress: ingressGateway };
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
for (const statement of gatewayGuardrailStatements(['ENFORCE'])) {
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
};
for (const [id, value] of Object.entries(outputs)) new CfnOutput(stack, id, { value });
