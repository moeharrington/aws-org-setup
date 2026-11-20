import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { OrganizationsClient, paginateListAccounts } from '@aws-sdk/client-organizations';
import { Hash } from '@smithy/hash-node';
import { SignatureV4 } from '@smithy/signature-v4';
import { landingZoneConfig as config } from '../../config/landing-zone';
import { ORGANIZATION_ACCESS_ROLE_NAME } from '../../lib/accounts-stack';
import { assumeRole, type Credentials } from '../integration/helpers';

export const region = config.homeRegion;
const STACK_NAME = 'agentcore-probe';

export type Response = { status: number; contentType: string; body: any; text: string };

/** Admin credentials in team-a-dev and the probe stack outputs. */
export async function probeContext(sessionName: string) {
  const ids = new Map<string, string>();
  for await (const page of paginateListAccounts({ client: new OrganizationsClient({ region }) }, {})) {
    for (const account of page.Accounts ?? []) ids.set(account.Name!, account.Id!);
  }
  const admin = await assumeRole({
    RoleArn: `arn:aws:iam::${ids.get('team-a-dev')}:role/${ORGANIZATION_ACCESS_ROLE_NAME}`,
    RoleSessionName: sessionName,
  });
  const { Stacks } = await new CloudFormationClient({ region, credentials: admin })
    .send(new DescribeStacksCommand({ StackName: STACK_NAME }))
    .catch((e: Error) => {
      throw new Error(`Deploy test/agentcore-probe to team-a-dev first (see AGENTS.md): ${e.message}`);
    });
  const outputs = Object.fromEntries((Stacks![0].Outputs ?? []).map((o) => [o.OutputKey!, o.OutputValue!]));
  const client = await assumeRole({ RoleArn: outputs.ProbeClientRoleArn, RoleSessionName: 'agentcore-probe-client' }, admin);
  const ingressUrl = `${outputs.IngressGatewayUrl.replace(/\/$/, '')}/${outputs.AgentTargetName}/invocations`;
  return { admin, client, outputs, ingressUrl };
}

export async function signedPost(url: string, body: unknown, credentials: Credentials, extraHeaders: Record<string, string> = {}) {
  const { hostname, pathname, protocol } = new URL(url);
  const signer = new SignatureV4({ service: 'bedrock-agentcore', region, credentials, sha256: Hash.bind(null, 'sha256') });
  const signed = await signer.sign({
    method: 'POST',
    protocol,
    hostname,
    path: pathname,
    headers: { host: hostname, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...extraHeaders },
    body: JSON.stringify(body),
  });
  const { host: _host, ...headers } = signed.headers;
  return retryReset(() => fetch(url, { method: 'POST', headers, body: signed.body }));
}

export function bearerPost(url: string, body: unknown, token: string | undefined, extraHeaders: Record<string, string> = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...extraHeaders };
  if (token) headers.authorization = `Bearer ${token}`;
  return retryReset(() => fetch(url, { method: 'POST', headers, body: JSON.stringify(body) }));
}

// The gateway closes idle keep-alive connections; a request on a reused one fails with ECONNRESET before it is sent.
const retryReset = (send: () => Promise<globalThis.Response>) =>
  send().catch((e: Error & { cause?: { code?: string } }) => (e.cause?.code === 'ECONNRESET' ? send() : Promise.reject(e)));

export function parse(contentType: string, text: string) {
  if (contentType.includes('text/event-stream')) {
    const events = text.split('\n').filter((line) => line.startsWith('data:')).map((line) => JSON.parse(line.slice(5)));
    return events.length === 1 ? events[0] : events;
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export async function read(response: globalThis.Response): Promise<Response> {
  const contentType = response.headers.get('content-type') ?? '';
  const text = await response.text();
  return { status: response.status, contentType, body: parse(contentType, text), text };
}

/** Minimal MCP-over-HTTP client authenticating with SigV4 credentials or a bearer token. */
export async function mcp(url: string, auth: Credentials | string, extraHeaders: Record<string, string> = {}) {
  let sessionId: string | undefined;
  let id = 0;
  const post = async (message: object) => {
    const headers = { ...extraHeaders, ...(sessionId ? { 'mcp-session-id': sessionId } : {}) };
    const response = await (typeof auth === 'string' ? bearerPost(url, message, auth, headers) : signedPost(url, message, auth, headers));
    sessionId = response.headers.get('mcp-session-id') ?? sessionId;
    return read(response);
  };
  const call = (method: string, params: object) => post({ jsonrpc: '2.0', id: ++id, method, params });
  const initialized = await call('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'agentcore-probe-test', version: '1' },
  });
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  return {
    initialized,
    listTools: () => call('tools/list', {}),
    callTool: (name: string, args: object) => call('tools/call', { name, arguments: args }),
  };
}
