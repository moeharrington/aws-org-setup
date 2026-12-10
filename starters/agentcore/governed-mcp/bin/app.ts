import { join } from 'node:path';
import { App, CfnOutput, RemovalPolicy, Stack } from 'aws-cdk-lib';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Architecture, Code, Function, Runtime } from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import { AgentCoreGatewayBaseline } from '@lz/agentcore-constructs';

// P1 governed MCP service: an IAM-authenticated MCP gateway that publishes a read-only inventory tool to approved
// clients. The pipeline runs `npx cdk deploy --all` per stage with LZ_TARGET_ACCOUNT and LZ_REGION set.
const app = new App();
const stack = new Stack(app, 'GovernedMcp', {
  stackName: 'governed-mcp',
  env: { account: process.env.LZ_TARGET_ACCOUNT, region: process.env.LZ_REGION },
});

const tool = new Function(stack, 'InventoryTool', {
  runtime: Runtime.NODEJS_22_X,
  architecture: Architecture.ARM_64,
  handler: 'index.handler',
  code: Code.fromAsset(join(__dirname, '..', 'tool')),
  logGroup: new logs.LogGroup(stack, 'InventoryToolLogs', { retention: logs.RetentionDays.ONE_WEEK, removalPolicy: RemovalPolicy.DESTROY }),
});

const gateway = new AgentCoreGatewayBaseline(stack, 'Tools', { gatewayName: 'governed-mcp-tools', protocol: 'mcp' });
gateway.addLambdaTool('inventory', {
  fn: tool,
  tools: [{
    name: 'get_inventory',
    description: 'Get the stock quantity of an item.',
    inputSchema: {
      type: agentcore.SchemaDefinitionType.OBJECT,
      properties: { item: { type: agentcore.SchemaDefinitionType.STRING, description: 'Item name' } },
      required: ['item'],
    },
  }],
});

// Approved MCP clients assume this role; callers that aren't permitted below are denied even with IAM access.
const client = new iam.Role(stack, 'Client', { assumedBy: new iam.AccountRootPrincipal() });
gateway.grantInvoke(client);
gateway.permitRoles('inventory-readers', 'inventory', ['get_inventory'], [client]);
gateway.forbidPromptAttacks('inventory-guardrail', 'inventory', ['get_inventory'], ['context.input.item']);

new CfnOutput(stack, 'GatewayUrl', { value: gateway.gatewayUrl! });
new CfnOutput(stack, 'ClientRoleArn', { value: client.roleArn });
new CfnOutput(stack, 'ToolFunctionName', { value: tool.functionName });
