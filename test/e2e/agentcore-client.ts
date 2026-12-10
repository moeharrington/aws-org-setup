import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { OrganizationsClient, paginateListAccounts } from '@aws-sdk/client-organizations';
import { Hash } from '@smithy/hash-node';
import { SignatureV4 } from '@smithy/signature-v4';
import { landingZoneConfig as config } from '../../config/landing-zone';
import { ORGANIZATION_ACCESS_ROLE_NAME } from '../../lib/accounts-stack';
import { assumeRole, type Credentials } from '../integration/helpers';

export const region = config.homeRegion;

export type Response = { status: number; contentType: string; body: any; text: string; sessionId: string | null };

/** Admin credentials in the account and the outputs of each named stack. */
export async function starterContext(accountName: string, stackNames: string[]) {
  const ids = new Map<string, string>();
  for await (const page of paginateListAccounts({ client: new OrganizationsClient({ region }) }, {})) {
    for (const account of page.Accounts ?? []) ids.set(account.Name!, account.Id!);
  }
  const admin = await assumeRole({
    RoleArn: `arn:aws:iam::${ids.get(accountName)}:role/${ORGANIZATION_ACCESS_ROLE_NAME}`,
    RoleSessionName: 'agentcore-e2e-admin',
  });
  const cfn = new CloudFormationClient({ region, credentials: admin });
  const outputs: Record<string, Record<string, string>> = {};
  for (const stackName of stackNames) {
    const { Stacks } = await cfn.send(new DescribeStacksCommand({ StackName: stackName })).catch((e: Error) => {
      throw new Error(`Deploy starters/agentcore/${stackName} to ${accountName} first: ${e.message}`);
    });
    outputs[stackName] = Object.fromEntries((Stacks![0].Outputs ?? []).map((o) => [o.OutputKey!, o.OutputValue!]));
  }
  return { admin, outputs };
}

export const invocationsUrl = (gatewayUrl: string, target: string) => `${gatewayUrl.replace(/\/$/, '')}/${target}/invocations`;

export async function signedPost(
  url: string,
  body: unknown,
  credentials: Credentials,
  extraHeaders: Record<string, string> = {},
  service = 'bedrock-agentcore',
) {
  const { hostname, pathname, protocol } = new URL(url);
  const signer = new SignatureV4({ service, region, credentials, sha256: Hash.bind(null, 'sha256') });
  const signed = await signer.sign({
    method: 'POST',
    protocol,
    hostname,
    path: pathname,
    headers: { host: hostname, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...extraHeaders },
    body: JSON.stringify(body),
  });
  const { host: _host, ...headers } = signed.headers;
  return read(await retryReset(() => fetch(url, { method: 'POST', headers, body: signed.body })));
}

export async function bearerPost(url: string, body: unknown, token?: string, extraHeaders: Record<string, string> = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...extraHeaders };
  if (token) headers.authorization = `Bearer ${token}`;
  return read(await retryReset(() => fetch(url, { method: 'POST', headers, body: JSON.stringify(body) })));
}

// The gateway closes idle keep-alive connections; a request on a reused one fails with ECONNRESET before it is sent.
const retryReset = (send: () => Promise<globalThis.Response>) =>
  send().catch((e: Error & { cause?: { code?: string } }) => (e.cause?.code === 'ECONNRESET' ? send() : Promise.reject(e)));

async function read(response: globalThis.Response): Promise<Response> {
  const contentType = response.headers.get('content-type') ?? '';
  const text = await response.text();
  let body: any = text;
  if (contentType.includes('text/event-stream')) {
    const events = text.split('\n').filter((line) => line.startsWith('data:')).map((line) => JSON.parse(line.slice(5)));
    body = events.length === 1 ? events[0] : events;
  } else {
    try {
      body = JSON.parse(text);
    } catch {
      // not JSON
    }
  }
  return { status: response.status, contentType, body, text, sessionId: response.headers.get('mcp-session-id') };
}

/** Minimal MCP-over-HTTP client signed with SigV4. */
export async function mcp(url: string, credentials: Credentials) {
  let id = 0;
  let sessionId: string | null = null;
  const call = async (method: string, params: object) => {
    const response = await signedPost(url, { jsonrpc: '2.0', id: ++id, method, params }, credentials, sessionId ? { 'mcp-session-id': sessionId } : {});
    sessionId = response.sessionId ?? sessionId;
    return response;
  };
  await call('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'agentcore-e2e', version: '1' } });
  return {
    call,
    listTools: () => call('tools/list', {}),
    callTool: (name: string, args: object) => call('tools/call', { name, arguments: args }),
  };
}

/** Minimal MCP-over-HTTP client authenticated with a Cognito Bearer JWT. */
export async function bearerMcp(url: string, token?: string, extraHeaders: Record<string, string> = {}, protocolVersion = '2025-03-26') {
  let id = 0;
  let sessionId: string | null = null;
  const call = async (method: string, params: object, headers: Record<string, string> = {}) => {
    const response = await bearerPost(
      url,
      { jsonrpc: '2.0', id: ++id, method, params },
      token,
      { ...(sessionId ? { 'mcp-session-id': sessionId } : {}), ...extraHeaders, ...headers },
    );
    sessionId = response.sessionId ?? sessionId;
    return response;
  };
  const init = await call('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'agentcore-e2e', version: '1' } });
  return {
    init,
    call,
    listTools: () => call('tools/list', {}),
    callTool: (name: string, args: object, headers: Record<string, string> = {}) => call('tools/call', { name, arguments: args }, headers),
  };
}
