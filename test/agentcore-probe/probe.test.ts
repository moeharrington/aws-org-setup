import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, describe, test } from 'node:test';
import { BedrockAgentCoreClient, InvokeAgentRuntimeCommand } from '@aws-sdk/client-bedrock-agentcore';
import { CloudWatchLogsClient, FilterLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { GetServiceQuotaCommand, ServiceQuotasClient } from '@aws-sdk/client-service-quotas';
import { ORGANIZATION_ACCESS_ROLE_NAME } from '../../lib/accounts-stack';
import { errorName, type Credentials } from '../integration/helpers';
import { mcp, parse, probeContext, read, region, signedPost } from './client';

// Phase 0a AgentCore probe (agentcore-enablement-plan-sandbox.md). Runs against the agentcore-probe stack in team-a-dev,
// deployed from test/agentcore-probe as described in AGENTS.md.

const SUPPORTED_AZ_IDS = ['use1-az1', 'use1-az2', 'use1-az4', 'use1-az6'];
const MODEL_QUOTA = { ServiceCode: 'bedrock', QuotaCode: 'L-7C42E72A' };

describe('AgentCore phase 0a probe (team-a-dev)', () => {
  let admin: Credentials;
  let client: Credentials;
  let outputs: Record<string, string>;
  let ingressUrl: string;

  const tool = (name: string) => `${outputs.ToolTargetName}___${name}`;
  const ingress = (payload: object, credentials = client) => signedPost(ingressUrl, payload, credentials);

  before(async () => {
    ({ admin, client, outputs, ingressUrl } = await probeContext('agentcore-probe-admin'));
  });

  test('the Runtime subnet is in an AZ that supports Runtime VPC mode', () => {
    assert.ok(SUPPORTED_AZ_IDS.includes(outputs.SubnetAzId), outputs.SubnetAzId);
  });

  test('tools/list for the probe client shows the tools Cedar permits', async (t) => {
    const { status, body } = await (await mcp(outputs.ToolsGatewayUrl, client)).listTools();
    t.diagnostic(JSON.stringify(body));
    assert.equal(status, 200);
    const names = body.result.tools.map((x: { name: string }) => x.name);
    assert.ok(names.includes(tool('get_inventory')), names.join());
    assert.ok(!names.includes(tool('delete_item')), names.join());
  });

  test('the probe client may call get_inventory', async (t) => {
    const { body } = await (await mcp(outputs.ToolsGatewayUrl, client)).callTool(tool('get_inventory'), { item: 'widget' });
    t.diagnostic(JSON.stringify(body));
    assert.ok(!body.result.isError, JSON.stringify(body));
    assert.deepEqual(JSON.parse(body.result.content[0].text), { item: 'widget', quantity: 12 });
  });

  test('Cedar denies delete_item although IAM allows InvokeGateway', async (t) => {
    const { body } = await (await mcp(outputs.ToolsGatewayUrl, client)).callTool(tool('delete_item'), { item: 'widget' });
    t.diagnostic(JSON.stringify(body));
    assert.ok(body.error || body.result?.isError, JSON.stringify(body));
  });

  test('arguments that do not match the tool schema are rejected', async (t) => {
    const { body } = await (await mcp(outputs.ToolsGatewayUrl, client)).callTool(tool('get_inventory'), { item: 5 });
    t.diagnostic(JSON.stringify(body));
    assert.ok(body.error || body.result?.isError, JSON.stringify(body));
  });

  test('Cedar denies a principal it does not name, even an account administrator', async (t) => {
    const { body } = await (await mcp(outputs.ToolsGatewayUrl, admin)).callTool(tool('get_inventory'), { item: 'widget' });
    t.diagnostic(JSON.stringify(body));
    assert.ok(body.error || body.result?.isError, JSON.stringify(body));
  });

  test('unsigned requests are rejected', async () => {
    const response = await fetch(outputs.ToolsGatewayUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    assert.equal(response.status, 401);
  });

  test('the Runtime resource policy denies direct invocation despite an identity grant', async () => {
    const agentcore = new BedrockAgentCoreClient({ region, credentials: client });
    const name = await errorName(() =>
      agentcore.send(
        new InvokeAgentRuntimeCommand({
          agentRuntimeArn: outputs.RuntimeArn,
          runtimeSessionId: randomUUID() + randomUUID(),
          payload: new TextEncoder().encode(JSON.stringify({ mode: 'list' })),
        }),
      ),
    );
    assert.equal(name, 'AccessDeniedException');
  });

  test('GAP: a principal with lambda:InvokeFunction can call the tool Lambda directly, bypassing Cedar', async () => {
    const lambda = new LambdaClient({ region, credentials: admin });
    const clientContext = { custom: { bedrockAgentCoreToolName: tool('delete_item') } };
    const { FunctionError, Payload } = await lambda.send(
      new InvokeCommand({
        FunctionName: outputs.ToolFunctionName,
        ClientContext: Buffer.from(JSON.stringify(clientContext)).toString('base64'),
        Payload: JSON.stringify({ item: 'widget' }),
      }),
    );
    assert.equal(FunctionError, undefined);
    assert.deepEqual(JSON.parse(new TextDecoder().decode(Payload)), { deleted: 'widget' });
  });

  test('ingress gateway -> Runtime (VPC) -> tools gateway -> Lambda, with Cedar applied to the Runtime role', async (t) => {
    const listed = await read(await ingress({ mode: 'list' }));
    t.diagnostic(`list: ${listed.status} ${listed.text.slice(0, 2000)}`);
    assert.equal(listed.status, 200);

    const allowed = await read(await ingress({ mode: 'tool', tool: tool('get_inventory'), arguments: { item: 'widget' } }));
    t.diagnostic(`get_inventory: ${allowed.text.slice(0, 2000)}`);
    assert.deepEqual(JSON.parse(allowed.body.response.result.content[0].text), { item: 'widget', quantity: 12 });

    const denied = await read(await ingress({ mode: 'tool', tool: tool('delete_item'), arguments: { item: 'widget' } }));
    t.diagnostic(`delete_item: ${denied.text.slice(0, 2000)}`);
    assert.ok(denied.body.response.error || denied.body.response.result?.isError, denied.text);
  });

  test('streamed Runtime responses through the ingress gateway', async (t) => {
    const started = Date.now();
    const response = await ingress({ mode: 'stream', count: 4 });
    const arrivals: number[] = [];
    let text = '';
    for await (const chunk of response.body!) {
      arrivals.push(Date.now() - started);
      text += new TextDecoder().decode(chunk);
    }
    t.diagnostic(`status ${response.status}, ${response.headers.get('content-type')}, arrivals ${arrivals.join(',')}ms`);
    t.diagnostic(text.slice(0, 1000));
    assert.equal(response.status, 200);
    assert.equal(parse(response.headers.get('content-type') ?? '', text).length, 4);
    assert.ok(arrivals.at(-1)! - arrivals[0] >= 2500, `chunks were buffered: ${arrivals.join(',')}ms`);
  });

  test('the Runtime has no internet egress from the isolated subnet', async () => {
    const { body } = await read(await ingress({ mode: 'egress' }));
    assert.equal(body.internet, false, JSON.stringify(body));
  });

  test('gateway logs record Cedar decisions with the calling principal', async (t) => {
    const logs = new CloudWatchLogsClient({ region, credentials: admin });
    const { events } = await logs.send(
      new FilterLogEventsCommand({
        logGroupName: outputs.ToolsGatewayLogGroup,
        startTime: Date.now() - 30 * 60_000,
        filterPattern: '"Policy evaluation denied request"',
      }),
    );
    const decisions = (events ?? []).map((e) => JSON.parse(e.message!).body.policy);
    t.diagnostic(JSON.stringify(decisions[0]));
    assert.ok(
      decisions.some((p) => p.decision === 'DENY' && p.principal.entityId.endsWith(`/${ORGANIZATION_ACCESS_ROLE_NAME}`)),
      JSON.stringify(decisions),
    );
    const { events: ingressEvents } = await logs.send(
      new FilterLogEventsCommand({ logGroupName: outputs.IngressGatewayLogGroup, startTime: Date.now() - 30 * 60_000, limit: 1 }),
    );
    assert.ok(ingressEvents?.length, 'no ingress gateway log events');
  });

  test('model happy path through the ingress gateway', async (t) => {
    const quotas = new ServiceQuotasClient({ region, credentials: admin });
    const { Quota } = await quotas.send(new GetServiceQuotaCommand(MODEL_QUOTA));
    if (!Quota?.Value) return t.skip(`${Quota?.QuotaName} is ${Quota?.Value}; quota increase pending`);
    const { status, body, text } = await read(await ingress({ prompt: 'How many units of the item "widget" are in stock? Use the tools.' }));
    t.diagnostic(text.slice(0, 2000));
    assert.equal(status, 200);
    assert.ok(body.toolCalls.some((c: { name: string }) => c.name === tool('get_inventory')), text);
    assert.match(body.answer, /12/);
  });
});
