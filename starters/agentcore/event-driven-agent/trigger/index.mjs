import { DynamoDBClient, PutItemCommand, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { Hash } from '@smithy/hash-node';
import { SignatureV4 } from '@smithy/signature-v4';

const ddb = new DynamoDBClient({});
const table = process.env.STATUS_TABLE_NAME;
const ttl = () => String(Math.floor(Date.now() / 1000) + 7 * 86400);
const url = new URL(`${process.env.INGRESS_GATEWAY_URL.replace(/\/$/, '')}/${process.env.AGENT_TARGET}/invocations`);
const signer = new SignatureV4({
  service: 'bedrock-agentcore',
  region: process.env.AWS_REGION,
  credentials: async () => ({
    accessKeyId: process.env.AWS_ACCESS_KEY_ID,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY,
    sessionToken: process.env.AWS_SESSION_TOKEN,
  }),
  sha256: Hash.bind(null, 'sha256'),
});

const validPayload = (payload) => {
  if (!payload || typeof payload !== 'object') return false;
  if ('prompt' in payload) return typeof payload.prompt === 'string' && payload.prompt.length > 0 && payload.prompt.length <= 2000;
  if ('tool' in payload) return typeof payload.tool === 'string' && /^[a-z0-9_-]+___[a-z0-9_-]+$/i.test(payload.tool);
  return false;
};

// Validates, deduplicates, invokes the ingress gateway under the function role, and records status in DynamoDB.
export const handler = async (event) => {
  for (const record of event.Records) {
    let parsed;
    try {
      parsed = JSON.parse(record.Sns.Message);
    } catch {
      parsed = null;
    }
    const id = typeof parsed?.id === 'string' && parsed.id.length <= 128 ? parsed.id : record.Sns.MessageId;
    const { id: _id, simulateTransientFailure, ...payload } = parsed ?? {};

    if (!validPayload(payload)) {
      await ddb.send(
        new PutItemCommand({
          TableName: table,
          Item: {
            id: { S: id },
            status: { S: 'REJECTED' },
            reason: { S: 'invalid event schema' },
            updatedAt: { S: new Date().toISOString() },
            expiresAt: { N: ttl() },
          },
        }),
      );
      console.log(JSON.stringify({ id, status: 400, outcome: 'REJECTED', body: '{"error":"invalid event schema"}' }));
      continue;
    }

    try {
      await ddb.send(
        new PutItemCommand({
          TableName: table,
          Item: {
            id: { S: id },
            status: { S: 'IN_PROGRESS' },
            updatedAt: { S: new Date().toISOString() },
            expiresAt: { N: ttl() },
          },
          // Replay or retry may reclaim FAILED records; IN_PROGRESS and SUCCEEDED never re-execute.
          ConditionExpression: 'attribute_not_exists(id) OR #s = :failed',
          ExpressionAttributeNames: { '#s': 'status' },
          ExpressionAttributeValues: { ':failed': { S: 'FAILED' } },
        }),
      );
    } catch (error) {
      if (error.name === 'ConditionalCheckFailedException') {
        console.log(JSON.stringify({ id, status: 200, outcome: 'DUPLICATE_SKIPPED', body: '{"duplicate":true}' }));
        continue;
      }
      throw error;
    }

    const fail = async (reason) => {
      await ddb.send(
        new UpdateItemCommand({
          TableName: table,
          Key: { id: { S: id } },
          UpdateExpression: 'SET #s = :s, reason = :r, updatedAt = :u',
          ExpressionAttributeNames: { '#s': 'status' },
          ExpressionAttributeValues: { ':s': { S: 'FAILED' }, ':r': { S: String(reason).slice(0, 512) }, ':u': { S: new Date().toISOString() } },
        }),
      );
    };

    if (simulateTransientFailure) {
      await fail('simulated transient failure');
      throw new Error(`Simulated transient failure for ${id}`);
    }

    const body = JSON.stringify(payload);
    const signed = await signer.sign({
      method: 'POST',
      protocol: url.protocol,
      hostname: url.hostname,
      path: url.pathname,
      headers: { host: url.hostname, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body,
    });
    const { host: _host, ...headers } = signed.headers;
    const response = await fetch(url, { method: 'POST', headers, body });
    const text = await response.text();
    if (response.status >= 500) {
      await fail(`upstream ${response.status}`);
      throw new Error(`Upstream gateway ${response.status} for ${id}`);
    }
    await ddb.send(
      new UpdateItemCommand({
        TableName: table,
        Key: { id: { S: id } },
        UpdateExpression: 'SET #s = :s, httpStatus = :h, #r = :r, updatedAt = :u',
        ExpressionAttributeNames: { '#s': 'status', '#r': 'result' },
        ExpressionAttributeValues: {
          ':s': { S: response.status === 200 ? 'SUCCEEDED' : 'REJECTED' },
          ':h': { N: String(response.status) },
          ':r': { S: text },
          ':u': { S: new Date().toISOString() },
        },
      }),
    );
    console.log(JSON.stringify({ id, status: response.status, body: text }));
  }
};
