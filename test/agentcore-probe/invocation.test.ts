import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { CloudWatchLogsClient, paginateFilterLogEvents } from '@aws-sdk/client-cloudwatch-logs';
import { GetPolicyCommand, InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { PublishCommand, SNSClient } from '@aws-sdk/client-sns';
import { errorName, type Credentials } from '../integration/helpers';
import { probeContext, region } from './client';

// Phase 0 item 5: the P3 invocation chain and the tool Lambda's invoke grants, on the probe stack.

const CHAIN_TIMEOUT = 240_000;

async function until<T>(probe: () => Promise<T>, done: (value: T) => boolean, timeout: number) {
  const started = Date.now();
  for (;;) {
    const value = await probe();
    if (done(value) || Date.now() - started > timeout) return { value, ms: Date.now() - started };
    await sleep(3000);
  }
}

describe('AgentCore P3 invocation chain (team-a-dev)', () => {
  let admin: Credentials;
  let client: Credentials;
  let outputs: Record<string, string>;

  const tool = (name: string) => `${outputs.ToolTargetName}___${name}`;
  const invokeAs = (credentials: Credentials, functionName: string) =>
    errorName(() => new LambdaClient({ region, credentials }).send(new InvokeCommand({ FunctionName: functionName, Payload: '{}' })));

  before(async () => {
    ({ admin, client, outputs } = await probeContext('agentcore-invocation-admin'));
  });

  test('only the topic may invoke the trigger Lambda through its resource policy', async () => {
    const { Policy } = await new LambdaClient({ region, credentials: admin }).send(new GetPolicyCommand({ FunctionName: outputs.TriggerFunctionName }));
    const statements = JSON.parse(Policy!).Statement;
    assert.equal(statements.length, 1, Policy);
    assert.deepEqual(statements[0].Principal, { Service: 'sns.amazonaws.com' });
    assert.deepEqual(statements[0].Condition, { ArnLike: { 'AWS:SourceArn': outputs.EventsTopicArn } });
  });

  test('SNS -> trigger Lambda -> ingress gateway -> Runtime -> tools gateway -> Lambda', async (t) => {
    const id = randomUUID();
    const startTime = Date.now() - 60_000;
    await new SNSClient({ region, credentials: admin }).send(
      new PublishCommand({
        TopicArn: outputs.EventsTopicArn,
        Message: JSON.stringify({ id, mode: 'tool', tool: tool('get_inventory'), arguments: { item: 'widget' } }),
      }),
    );
    const logs = new CloudWatchLogsClient({ region, credentials: admin });
    const find = async (): Promise<{ status: number; body: string } | undefined> => {
      for await (const page of paginateFilterLogEvents({ client: logs }, { logGroupName: outputs.TriggerLogGroup, startTime, filterPattern: `"${id}"` })) {
        const message = page.events?.[0]?.message;
        if (message) return JSON.parse(message.slice(message.indexOf('{')));
      }
      return undefined;
    };
    const { value: result, ms } = await until(find, Boolean, CHAIN_TIMEOUT);
    t.diagnostic(`result after ${ms}ms: ${JSON.stringify(result)?.slice(0, 2000)}`);
    assert.ok(result, 'the trigger logged no result');
    assert.equal(result.status, 200, result.body);
    assert.deepEqual(JSON.parse(JSON.parse(result.body).response.result.content[0].text), { item: 'widget', quantity: 12 });
  });

  test('the tool Lambda has no resource policy, so a caller without an identity grant cannot invoke it', async () => {
    const getPolicy = () => new LambdaClient({ region, credentials: admin }).send(new GetPolicyCommand({ FunctionName: outputs.ToolFunctionName }));
    assert.equal(await errorName(getPolicy), 'ResourceNotFoundException');
    assert.equal(await invokeAs(client, outputs.ToolFunctionName), 'AccessDeniedException');
    assert.equal(await invokeAs(client, outputs.TriggerFunctionName), 'AccessDeniedException');
  });
});
