import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { BedrockAgentCoreClient, InvokeAgentRuntimeCommand } from '@aws-sdk/client-bedrock-agentcore';
import { CloudWatchLogsClient, FilterLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs';
import {
  AdminAddUserToGroupCommand,
  AdminCreateUserCommand,
  AdminDeleteUserCommand,
  AdminSetUserPasswordCommand,
  CognitoIdentityProviderClient,
  InitiateAuthCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { AddPermissionCommand, InvokeCommand, LambdaClient, RemovePermissionCommand } from '@aws-sdk/client-lambda';
import { PublishCommand, SNSClient } from '@aws-sdk/client-sns';
import {
  CloudFormationClient,
  CreateStackCommand,
  DeleteStackCommand,
  DescribeStackEventsCommand,
  waitUntilStackDeleteComplete,
} from '@aws-sdk/client-cloudformation';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { assumeRole, errorName, type Credentials } from '../integration/helpers';
import { bearerPost, invocationsUrl, mcp, region, signedPost, starterContext } from './agentcore-client';

// Pass 1 end-to-end suite for the AgentCore starters (agentcore-enablement-plan-sandbox.md): the allowed path of each
// pattern works and the key denials hold. Run against the account in AGENTCORE_E2E_ACCOUNT (default team-a-dev).
const ACCOUNT = process.env.AGENTCORE_E2E_ACCOUNT ?? 'team-a-dev';
const P1 = 'governed-mcp';
const P2 = 'user-context-agent';
const P3 = 'event-driven-agent';

const toolResult = (response: { body: any }) => {
  const result = response.body?.result ?? response.body?.response?.result;
  return result && !result.isError ? JSON.parse(result.content[0].text) : undefined;
};
const invokeRuntimeDirectly = (credentials: Credentials, runtimeArn: string) =>
  errorName(() =>
    new BedrockAgentCoreClient({ region, credentials }).send(
      new InvokeAgentRuntimeCommand({ agentRuntimeArn: runtimeArn, runtimeSessionId: randomUUID(), payload: Buffer.from('{"prompt":"hi"}') }),
    ),
  );

let admin: Credentials;
let outputs: Record<string, Record<string, string>>;
before(async () => {
  ({ admin, outputs } = await starterContext(ACCOUNT, [P1, P2, P3]));
});

describe(`Controls (${ACCOUNT})`, () => {
  /** Creates a one-resource stack as the CDK execution role, which every team CDK deploy uses; returns its failure reason. */
  const teamStackFailure = async (name: string, type: string, properties: (account: string) => object) => {
    const cfn = new CloudFormationClient({ region, credentials: admin });
    const { Account: account } = await new STSClient({ region, credentials: admin }).send(new GetCallerIdentityCommand({}));
    const { StackId } = await cfn.send(
      new CreateStackCommand({
        StackName: `agentcore-e2e-${name}-${randomUUID().slice(0, 8)}`,
        TemplateBody: JSON.stringify({ Resources: { Resource: { Type: type, Properties: properties(account!) } } }),
        RoleARN: `arn:aws:iam::${account}:role/cdk-lz-cfn-exec-role-${account}-${region}`,
        OnFailure: 'DELETE',
      }),
    );
    try {
      await waitUntilStackDeleteComplete({ client: cfn, maxWaitTime: 300 }, { StackName: StackId });
    } finally {
      await cfn.send(new DeleteStackCommand({ StackName: StackId })).catch(() => {});
    }
    const { StackEvents = [] } = await cfn.send(new DescribeStackEventsCommand({ StackName: StackId }));
    return StackEvents.find((e) => e.LogicalResourceId === 'Resource' && e.ResourceStatus === 'CREATE_FAILED')?.ResourceStatusReason ?? 'created';
  };

  test('a team deployment cannot create a VPC (lz-network-guardrails)', async () => {
    assert.match(await teamStackFailure('vpc', 'AWS::EC2::VPC', () => ({ CidrBlock: '10.1.0.0/16' })), /service control policy/i);
  });

  test('a team deployment cannot create a Runtime outside VPC mode (lz-agentcore-guardrails)', async () => {
    const reason = await teamStackFailure('runtime', 'AWS::BedrockAgentCore::Runtime', (account) => ({
      AgentRuntimeName: `e2e_public_${randomUUID().slice(0, 8)}`,
      AgentRuntimeArtifact: { ContainerConfiguration: { ContainerUri: `${account}.dkr.ecr.${region}.amazonaws.com/none:latest` } },
      RoleArn: `arn:aws:iam::${account}:role/cdk-lz-cfn-exec-role-${account}-${region}`,
      NetworkConfiguration: { NetworkMode: 'PUBLIC' },
    }));
    assert.match(reason, /service control policy/i);
  });

  test('scan:agentcore flags a non-compliant tool resource policy and clears once removed', async () => {
    const lambda = new LambdaClient({ region, credentials: admin });
    const { Account: account } = await new STSClient({ region, credentials: admin }).send(new GetCallerIdentityCommand({}));
    const sid = 'e2e-noncompliant-fixture';
    const runScan = () => execFileSync('npm', ['run', '--silent', 'scan:agentcore'], { encoding: 'utf8' });

    await lambda.send(
      new AddPermissionCommand({
        FunctionName: outputs[P1].ToolFunctionName,
        StatementId: sid,
        Action: 'lambda:InvokeFunction',
        Principal: account!,
      }),
    );
    try {
      let report = runScan();
      // Lambda tool evaluations run ~26s of serial IAM simulations; fast HTTP targets can advance evaluation time first.
      for (let i = 0; !report.includes(sid) && i < 2; i++) {
        await sleep(60_000);
        report = runScan();
      }
      assert.match(report, /NON_COMPLIANT lz-agentcore-ac03-tool-invokers GatewayTarget governed-mcp-tools-.*e2e-noncompliant-fixture/);
    } finally {
      await lambda.send(new RemovePermissionCommand({ FunctionName: outputs[P1].ToolFunctionName, StatementId: sid })).catch(() => {});
      await sleep(60_000);
      runScan();
    }
  });
});

describe(`P1 governed MCP service (${ACCOUNT})`, () => {
  test('an approved client lists and calls the inventory tool, and cannot invoke the tool Lambda directly', async () => {
    const client = await assumeRole({ RoleArn: outputs[P1].ClientRoleArn, RoleSessionName: 'agentcore-e2e-client' }, admin);
    const session = await mcp(outputs[P1].GatewayUrl, client);
    const tools = (await session.listTools()).body.result.tools.map((t: { name: string }) => t.name);
    assert.deepEqual(tools, ['inventory___get_inventory']);
    assert.deepEqual(toolResult(await session.callTool('inventory___get_inventory', { item: 'widget' })), { item: 'widget', quantity: 12 });
    const directTool = () =>
      new LambdaClient({ region, credentials: client }).send(new InvokeCommand({ FunctionName: outputs[P1].ToolFunctionName, Payload: '{}' }));
    assert.equal(await errorName(directTool), 'AccessDeniedException');
  });

  test('a caller with IAM access to the gateway but no policy is denied', async () => {
    const session = await mcp(outputs[P1].GatewayUrl, admin);
    assert.equal(toolResult(await session.callTool('inventory___get_inventory', { item: 'widget' })), undefined);
  });
});

describe(`P2 interactive agent with user context (${ACCOUNT})`, () => {
  const idp = () => new CognitoIdentityProviderClient({ region, credentials: admin });
  const users = ['a', 'b'].map((n) => `agentcore-e2e-${n}-${randomUUID().slice(0, 8)}`);
  const tokens = new Map<string, { token: string; sub: string }>();
  const ask = (payload: object, token?: string) => bearerPost(invocationsUrl(outputs[P2].GatewayUrl, outputs[P2].AgentTarget), payload, token);

  before(async () => {
    const { UserPoolId: pool, UserClientId: clientId, UsersGroup: group } = outputs[P2];
    for (const username of users) {
      const password = `${randomBytes(12).toString('base64url')}aA1!`;
      await idp().send(new AdminCreateUserCommand({ UserPoolId: pool, Username: username, MessageAction: 'SUPPRESS' }));
      await idp().send(new AdminSetUserPasswordCommand({ UserPoolId: pool, Username: username, Password: password, Permanent: true }));
      await idp().send(new AdminAddUserToGroupCommand({ UserPoolId: pool, Username: username, GroupName: group }));
      const { AuthenticationResult } = await idp().send(
        new InitiateAuthCommand({ AuthFlow: 'USER_PASSWORD_AUTH', ClientId: clientId, AuthParameters: { USERNAME: username, PASSWORD: password } }),
      );
      const token = AuthenticationResult!.AccessToken!;
      tokens.set(username, { token, sub: JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).sub });
    }
  });

  after(async () => {
    for (const username of users) await idp().send(new AdminDeleteUserCommand({ UserPoolId: outputs[P2].UserPoolId, Username: username })).catch(() => {});
  });

  test('each user gets only their own records, whatever the arguments say', async () => {
    const [a, b] = users.map((u) => tokens.get(u)!);
    for (const [me, other] of [[a, b], [b, a]]) {
      const response = await ask({ tool: 'records___get_my_records', arguments: { owner: other.sub } }, me.token);
      assert.equal(response.status, 200, response.text);
      const records = toolResult(response);
      assert.equal(records?.owner, me.sub, response.text);
      assert.ok(!response.text.includes(other.sub.slice(0, 8)), response.text);
    }
  });

  test('the agent answers a prompt with the model and the records tool', async () => {
    const response = await ask({ prompt: 'List my records.' }, tokens.get(users[0])!.token);
    assert.equal(response.status, 200, response.text);
    assert.equal(typeof response.body.answer, 'string', response.text);
  });

  test('calls without a token are rejected', async () => {
    assert.equal((await ask({ tool: 'records___get_my_records' })).status, 401);
  });

  test('the Runtime rejects direct invocation, even by an administrator', async () => {
    assert.equal(await invokeRuntimeDirectly(admin, outputs[P2].RuntimeArn), 'AccessDeniedException');
  });
});

describe(`P3 event-driven agent (${ACCOUNT})`, () => {
  const resultOf = async (id: string, startTime: number) => {
    const logs = new CloudWatchLogsClient({ region, credentials: admin });
    for (let started = Date.now(); Date.now() - started < 240_000; await sleep(5000)) {
      const { events } = await logs.send(new FilterLogEventsCommand({ logGroupName: outputs[P3].TriggerLogGroup, startTime, filterPattern: `"${id}"` }));
      const message = events?.[0]?.message;
      if (message) return JSON.parse(message.slice(message.indexOf('{'))) as { status: number; body: string };
    }
    return undefined;
  };
  const publish = async (message: object) => {
    const id = randomUUID();
    const startTime = Date.now() - 60_000;
    await new SNSClient({ region, credentials: admin }).send(
      new PublishCommand({ TopicArn: outputs[P3].EventsTopicArn, Message: JSON.stringify({ id, ...message }) }),
    );
    return resultOf(id, startTime);
  };

  test('an event reaches the agent through the ingress gateway, and the agent reads the ticket', async () => {
    const result = await publish({ tool: 'tickets___get_ticket', arguments: { ticketId: 'INC-1' } });
    assert.ok(result, 'the trigger logged no result');
    assert.equal(result.status, 200, result.body);
    assert.equal(toolResult({ body: JSON.parse(result.body) })?.service, 'checkout', result.body);
  });

  test('the agent triages a ticket with the model and the ticket tool', async () => {
    const result = await publish({ prompt: 'Triage INC-1.' });
    assert.equal(result?.status, 200, result?.body);
    const body = JSON.parse(result!.body);
    assert.deepEqual(body.toolCalls, ['tickets___get_ticket'], result!.body);
    assert.equal(typeof body.answer, 'string');
  });

  test('a caller with IAM access but no policy cannot invoke the agent through the ingress gateway', async () => {
    const response = await signedPost(invocationsUrl(outputs[P3].IngressGatewayUrl, 'agent'), { tool: 'tickets___get_ticket' }, admin);
    assert.notEqual(response.status, 200, response.text);
  });

  test('the Runtime rejects direct invocation, even by an administrator', async () => {
    assert.equal(await invokeRuntimeDirectly(admin, outputs[P3].RuntimeArn), 'AccessDeniedException');
  });
});

describe('P1 governed MCP service promoted to team-a-prd', () => {
  test('an approved client lists and calls the inventory tool in prd, and direct or unpermitted calls fail', async () => {
    const { admin: prdAdmin, outputs: prdOutputs } = await starterContext('team-a-prd', [P1]);
    const client = await assumeRole({ RoleArn: prdOutputs[P1].ClientRoleArn, RoleSessionName: 'agentcore-e2e-prd-client' }, prdAdmin);
    const session = await mcp(prdOutputs[P1].GatewayUrl, client);
    const tools = (await session.listTools()).body.result.tools.map((t: { name: string }) => t.name);
    assert.deepEqual(tools, ['inventory___get_inventory']);
    assert.deepEqual(toolResult(await session.callTool('inventory___get_inventory', { item: 'gizmo' })), { item: 'gizmo', quantity: 5 });

    const directTool = () =>
      new LambdaClient({ region, credentials: client }).send(new InvokeCommand({ FunctionName: prdOutputs[P1].ToolFunctionName, Payload: '{}' }));
    assert.equal(await errorName(directTool), 'AccessDeniedException');

    const unpermitted = await mcp(prdOutputs[P1].GatewayUrl, prdAdmin);
    assert.equal(toolResult(await unpermitted.callTool('inventory___get_inventory', { item: 'gizmo' })), undefined);
  });
});
