import { createHash, randomUUID } from 'node:crypto';
import {
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
  TransactWriteItemsCommand,
  UpdateItemCommand,
} from '@aws-sdk/client-dynamodb';

const ddb = new DynamoDBClient({});
const MAX_TTL_SECONDS = 24 * 60 * 60;

const toolNameOf = (context) => (context.clientContext?.custom?.bedrockAgentCoreToolName ?? '').split('___').pop();

const propagatedHeader = (context, targetHeader) => {
  const raw = context.clientContext?.custom?.bedrockAgentCorePropagatedHeaders;
  const headers = typeof raw === 'string' ? JSON.parse(raw) : raw ?? {};
  return Object.entries(headers).find(([name]) => name.toLowerCase() === targetHeader.toLowerCase())?.[1];
};

const normalizePayload = (event) => {
  const orderId = typeof event?.orderId === 'string' ? event.orderId.trim() : '';
  const amountCents = event?.amountCents;
  const reason = typeof event?.reason === 'string' ? event.reason.trim() : '';
  if (!orderId || orderId.length > 64 || !/^[A-Za-z0-9_-]+$/.test(orderId)) {
    throw new Error('orderId must be 1..64 alphanumeric/underscore/hyphen characters');
  }
  if (!Number.isInteger(amountCents) || amountCents < 1 || amountCents > 1_000_000) {
    throw new Error('amountCents must be an integer between 1 and 1000000');
  }
  if (!reason || reason.length > 256) {
    throw new Error('reason must be 1..256 characters');
  }
  const payloadSha256 = createHash('sha256')
    .update(JSON.stringify({ action: 'issue_refund', orderId, amountCents, reason }))
    .digest('hex');
  return { orderId, amountCents, reason, payloadSha256 };
};

// Agent-reachable proposal tool: may only PutItem PENDING proposals and GetItem status on REQUESTS_TABLE_NAME.
// Has zero IAM permissions on LEDGER_TABLE_NAME and no UpdateItem permission on REQUESTS_TABLE_NAME.
export const propose = async (event, context) => {
  const tool = toolNameOf(context);
  if (tool === 'get_approval_status') {
    const requestId = typeof event?.requestId === 'string' ? event.requestId.trim() : '';
    if (!requestId) throw new Error('requestId is required');
    const { Item } = await ddb.send(
      new GetItemCommand({ TableName: process.env.REQUESTS_TABLE_NAME, Key: { requestId: { S: requestId } }, ConsistentRead: true }),
    );
    if (!Item) throw new Error(`Unknown requestId: ${requestId}`);
    return {
      requestId,
      status: Item.status.S,
      payloadSha256: Item.payloadSha256.S,
      expiresAt: Number(Item.expiresAt.N),
      decidedBySub: Item.decidedBySub?.S ?? null,
      executedAt: Item.executedAt?.S ?? null,
    };
  }
  if (tool !== 'propose_refund') throw new Error(`Unknown tool: ${tool}`);

  const { orderId, amountCents, reason, payloadSha256 } = normalizePayload(event);
  const requestedTtl = event?.ttlSeconds === undefined ? MAX_TTL_SECONDS : event.ttlSeconds;
  if (!Number.isInteger(requestedTtl) || requestedTtl < 1 || requestedTtl > MAX_TTL_SECONDS) {
    throw new Error(`ttlSeconds must be an integer between 1 and ${MAX_TTL_SECONDS}`);
  }
  const now = Math.floor(Date.now() / 1000);
  const expiresAt = now + requestedTtl;
  const requestId = randomUUID();
  const createdAt = new Date(now * 1000).toISOString();

  await ddb.send(
    new PutItemCommand({
      TableName: process.env.REQUESTS_TABLE_NAME,
      Item: {
        requestId: { S: requestId },
        status: { S: 'PENDING' },
        action: { S: 'issue_refund' },
        orderId: { S: orderId },
        amountCents: { N: String(amountCents) },
        reason: { S: reason },
        payloadSha256: { S: payloadSha256 },
        createdAt: { S: createdAt },
        expiresAt: { N: String(expiresAt) },
      },
      ConditionExpression: 'attribute_not_exists(requestId)',
    }),
  );
  console.log(JSON.stringify({ event: 'proposal_created', requestId, orderId, amountCents, payloadSha256, expiresAt }));
  return { requestId, status: 'PENDING', action: 'issue_refund', orderId, amountCents, reason, payloadSha256, expiresAt };
};

// Human-approver tool behind Cognito JWT gateway + ApproverContextInterceptor: binds APPROVED / REJECTED to the
// authenticated approver `sub` and rejects missing, expired, or already-decided requests.
export const decide = async (event, context) => {
  const tool = toolNameOf(context);
  if (tool !== 'decide_refund') throw new Error(`Unknown tool: ${tool}`);
  const approverSub = propagatedHeader(context, process.env.APPROVER_HEADER);
  if (!approverSub) throw new Error('Missing authenticated approver context');

  const requestId = typeof event?.requestId === 'string' ? event.requestId.trim() : '';
  const decision = event?.decision;
  const note = typeof event?.note === 'string' ? event.note.trim().slice(0, 256) : '';
  if (!requestId) throw new Error('requestId is required');
  if (decision !== 'APPROVED' && decision !== 'REJECTED') throw new Error('decision must be APPROVED or REJECTED');

  const now = Math.floor(Date.now() / 1000);
  const decidedAt = new Date(now * 1000).toISOString();
  try {
    await ddb.send(
      new UpdateItemCommand({
        TableName: process.env.REQUESTS_TABLE_NAME,
        Key: { requestId: { S: requestId } },
        UpdateExpression: 'SET #status = :decision, decidedBySub = :sub, decidedAt = :decidedAt, decisionNote = :note',
        ConditionExpression: 'attribute_exists(requestId) AND #status = :pending AND expiresAt > :now',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':pending': { S: 'PENDING' },
          ':decision': { S: decision },
          ':sub': { S: approverSub },
          ':decidedAt': { S: decidedAt },
          ':note': { S: note },
          ':now': { N: String(now) },
        },
      }),
    );
  } catch (err) {
    if (err.name === 'ConditionalCheckFailedException') {
      throw new Error('Request cannot be decided (missing, expired, or no longer PENDING)');
    }
    throw err;
  }
  console.log(JSON.stringify({ event: 'proposal_decided', requestId, decision, decidedBySub: approverSub }));
  return { requestId, status: decision, decidedBySub: approverSub, decidedAt };
};

// Trusted executor tool (permitted only to ExecutorRole, never RuntimeRole): verifies APPROVED status, non-expired TTL,
// and exact canonical payloadSha256, then atomically transitions APPROVED -> EXECUTED and writes the ledger effect once.
export const execute = async (event, context) => {
  const tool = toolNameOf(context);
  if (tool !== 'execute_refund') throw new Error(`Unknown tool: ${tool}`);
  const requestId = typeof event?.requestId === 'string' ? event.requestId.trim() : '';
  if (!requestId) throw new Error('requestId is required');
  const { orderId, amountCents, reason, payloadSha256 } = normalizePayload(event);

  const { Item } = await ddb.send(
    new GetItemCommand({ TableName: process.env.REQUESTS_TABLE_NAME, Key: { requestId: { S: requestId } }, ConsistentRead: true }),
  );
  if (!Item) throw new Error(`Unknown requestId: ${requestId}`);

  const now = Math.floor(Date.now() / 1000);
  const expiresAt = Number(Item.expiresAt.N);
  if (expiresAt <= now) throw new Error('Approval request has expired');
  if (Item.status.S !== 'APPROVED') throw new Error(`Request status is ${Item.status.S}, expected APPROVED`);
  if (Item.payloadSha256.S !== payloadSha256) throw new Error('Payload hash mismatch against approved request');
  const approvedBySub = Item.decidedBySub?.S;
  if (!approvedBySub) throw new Error('Approved request is missing decidedBySub');

  const executedAt = new Date(now * 1000).toISOString();
  const ledgerTtl = now + 7 * MAX_TTL_SECONDS;
  try {
    await ddb.send(
      new TransactWriteItemsCommand({
        TransactItems: [
          {
            Update: {
              TableName: process.env.REQUESTS_TABLE_NAME,
              Key: { requestId: { S: requestId } },
              UpdateExpression: 'SET #status = :executed, executedAt = :executedAt, ledgerId = :ledgerId',
              ConditionExpression:
                '#status = :approved AND payloadSha256 = :hash AND expiresAt > :now AND attribute_exists(decidedBySub)',
              ExpressionAttributeNames: { '#status': 'status' },
              ExpressionAttributeValues: {
                ':approved': { S: 'APPROVED' },
                ':executed': { S: 'EXECUTED' },
                ':hash': { S: payloadSha256 },
                ':now': { N: String(now) },
                ':executedAt': { S: executedAt },
                ':ledgerId': { S: requestId },
              },
            },
          },
          {
            Put: {
              TableName: process.env.LEDGER_TABLE_NAME,
              Item: {
                ledgerId: { S: requestId },
                requestId: { S: requestId },
                orderId: { S: orderId },
                amountCents: { N: String(amountCents) },
                reason: { S: reason },
                payloadSha256: { S: payloadSha256 },
                approvedBySub: { S: approvedBySub },
                executedAt: { S: executedAt },
                expiresAt: { N: String(ledgerTtl) },
              },
              ConditionExpression: 'attribute_not_exists(ledgerId)',
            },
          },
        ],
      }),
    );
  } catch (err) {
    if (err.name === 'TransactionCanceledException') {
      throw new Error('Execution aborted: request already executed, expired, or altered concurrently');
    }
    throw err;
  }
  console.log(JSON.stringify({ event: 'refund_executed', requestId, ledgerId: requestId, approvedBySub, amountCents }));
  return { executed: true, requestId, ledgerId: requestId, orderId, amountCents, approvedBySub, executedAt };
};
