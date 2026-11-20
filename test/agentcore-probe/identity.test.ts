import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import {
  AdminAddUserToGroupCommand,
  AdminCreateUserCommand,
  AdminDeleteUserCommand,
  AdminSetUserPasswordCommand,
  CognitoIdentityProviderClient,
  DescribeUserPoolClientCommand,
  GetDerivedTokenCommand,
  InitiateAuthCommand,
  UserNotFoundException,
  type GetDerivedTokenCommandInput,
} from '@aws-sdk/client-cognito-identity-provider';
import type { Credentials } from '../integration/helpers';
import { bearerPost, mcp, probeContext, read, region } from './client';
import { AGENTS_API, TOOLS_API, USERS_GROUP, USER_HEADER, USER_TOKEN_HEADER } from './identity';

// Phase 0b: Cognito sign-in, token exchange and the two-gateway contract (agentcore-enablement-plan-sandbox.md). Creates
// synthetic users in the probe user pool and deletes them afterwards. Tokens and passwords are never logged.

type Claims = Record<string, any>;
type Session = { token: string; claims: Claims; toolsToken: string; toolsClaims: Claims };
type User = 'alice' | 'bob' | 'carol';
/** Whether the user is in the group that gets the API scopes at sign-in. */
const MEMBERS: Record<User, boolean> = { alice: true, bob: true, carol: false };

const claims = (token: string): Claims => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
const audiences = (c: Claims): string[] => [c.aud ?? []].flat();
const scopes = (c: Claims): string[] => (c.scope ?? '').split(' ');
const username = (user: User) => `agentcore-probe-${user}`;

/** A Cognito API call without SigV4, as any signed-in user could make it. */
async function unsigned(operation: string, input: object) {
  const response = await fetch(`https://cognito-idp.${region}.amazonaws.com/`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': `AWSCognitoIdentityProviderService.${operation}` },
    body: JSON.stringify(input),
  });
  return { status: response.status, body: (await response.json().catch(() => ({}))) as Claims };
}

describe('AgentCore phase 0b identity (team-a-dev)', () => {
  let client: Credentials;
  let outputs: Record<string, string>;
  let idp: CognitoIdentityProviderClient;
  let usersUrl: string;
  let exchangeSecret: string;
  let expiring: string;
  const passwords = new Map<User, string>();
  const sessions = new Map<User, Session>();

  const recordsTool = () => `${outputs.RecordsTargetName}___get_my_records`;
  const signIn = async (user: User) => {
    const { AuthenticationResult } = await idp.send(new InitiateAuthCommand({
      AuthFlow: 'USER_PASSWORD_AUTH',
      ClientId: outputs.UserClientId,
      AuthParameters: { USERNAME: username(user), PASSWORD: passwords.get(user)! },
    }));
    return { token: AuthenticationResult!.AccessToken!, idToken: AuthenticationResult!.IdToken! };
  };
  const exchangeInput = (subjectToken: string, clientSecret?: string, clientId = outputs.ExchangeClientId): GetDerivedTokenCommandInput => ({
    ClientId: clientId,
    ClientSecret: clientSecret,
    SubjectToken: subjectToken,
    SubjectTokenType: 'ACCESS_TOKEN',
    RequestedTokenType: 'ACCESS_TOKEN',
    Audiences: [TOOLS_API.identifier],
    Scopes: [TOOLS_API.scope],
  });
  /** The interceptor's exchange. */
  const exchange = async (subjectToken: string) =>
    (await idp.send(new GetDerivedTokenCommand(exchangeInput(subjectToken, exchangeSecret)))).IssuedToken!;
  /** A signed-in group member with at least 45 s of token lifetime left. */
  const session = async (user: 'alice' | 'bob') => {
    const cached = sessions.get(user);
    if (cached && cached.claims.exp * 1000 - Date.now() > 45_000) return cached;
    const { token } = await signIn(user);
    const toolsToken = await exchange(token);
    const fresh = { token, claims: claims(token), toolsToken, toolsClaims: claims(toolsToken) };
    sessions.set(user, fresh);
    return fresh;
  };
  const viaUsers = async (payload: object, token?: string, headers: Record<string, string> = {}) =>
    read(await bearerPost(usersUrl, payload, token, headers));
  /** Records returned by a tools/call result, or undefined if the call failed. */
  const recordsOf = (result: any): { owner: string; records: { id: string }[] } | undefined =>
    result && !result.isError ? JSON.parse(result.content[0].text) : undefined;
  const recordPrefix = (sub: string) => `rec-${sub.slice(0, 8)}`;
  const deleteUser = (user: User) =>
    idp.send(new AdminDeleteUserCommand({ UserPoolId: outputs.UserPoolId, Username: username(user) })).catch((e: Error) => {
      if (!(e instanceof UserNotFoundException)) throw e;
    });

  before(async () => {
    let admin: Credentials;
    ({ admin, client, outputs } = await probeContext('agentcore-identity-admin'));
    idp = new CognitoIdentityProviderClient({ region, credentials: admin });
    usersUrl = `${outputs.UsersGatewayUrl.replace(/\/$/, '')}/${outputs.AgentTargetName}/invocations`;
    const { UserPoolClient } = await idp.send(
      new DescribeUserPoolClientCommand({ UserPoolId: outputs.UserPoolId, ClientId: outputs.ExchangeClientId }),
    );
    exchangeSecret = UserPoolClient!.ClientSecret!;
    for (const [user, member] of Object.entries(MEMBERS) as [User, boolean][]) {
      const UserPoolId = outputs.UserPoolId;
      const Username = username(user);
      const password = `${randomBytes(18).toString('base64url')}aA1!`;
      await deleteUser(user);
      await idp.send(new AdminCreateUserCommand({ UserPoolId, Username, MessageAction: 'SUPPRESS' }));
      await idp.send(new AdminSetUserPasswordCommand({ UserPoolId, Username, Password: password, Permanent: true }));
      if (member) await idp.send(new AdminAddUserToGroupCommand({ UserPoolId, Username, GroupName: USERS_GROUP }));
      passwords.set(user, password);
    }
    expiring = (await session('alice')).token;
  });

  after(async () => {
    if (outputs) for (const user of Object.keys(MEMBERS) as User[]) await deleteUser(user);
  });

  test('discovery document and JWKS match the user pool issuer', async (t) => {
    const discovery = (await (await fetch(outputs.UserPoolDiscoveryUrl)).json()) as Claims;
    assert.equal(discovery.issuer, `https://cognito-idp.${region}.amazonaws.com/${outputs.UserPoolId}`);
    const { keys } = (await (await fetch(discovery.jwks_uri)).json()) as Claims;
    t.diagnostic(`jwks: ${keys.map((k: Claims) => `${k.kid}/${k.alg}`).join(', ')}`);
    assert.ok(keys.length > 0);
  });

  test('member access tokens carry the agents scope, issued to the user client, one subject per user', async (t) => {
    const [a, b] = [await session('alice'), await session('bob')];
    t.diagnostic(`claims: ${Object.keys(a.claims).sort().join(', ')}`);
    t.diagnostic(`aud ${JSON.stringify(a.claims.aud)}, client_id ${a.claims.client_id}, scope ${a.claims.scope}, lifetime ${a.claims.exp - a.claims.iat}s`);
    assert.equal(a.claims.iss, `https://cognito-idp.${region}.amazonaws.com/${outputs.UserPoolId}`);
    assert.equal(a.claims.token_use, 'access');
    assert.ok(scopes(a.claims).includes(AGENTS_API.scope), a.claims.scope);
    assert.equal(a.claims.client_id, outputs.UserClientId);
    assert.notEqual(a.claims.sub, b.claims.sub);
  });

  test('token exchange keeps the subject and narrows to the tools audience and scope', async (t) => {
    const a = await session('alice');
    t.diagnostic(`claims: ${Object.keys(a.toolsClaims).sort().join(', ')}`);
    t.diagnostic(`aud ${JSON.stringify(a.toolsClaims.aud)}, client_id ${a.toolsClaims.client_id}, scope ${a.toolsClaims.scope}, act ${JSON.stringify(a.toolsClaims.act)}`);
    assert.equal(a.toolsClaims.sub, a.claims.sub);
    assert.deepEqual(audiences(a.toolsClaims), [TOOLS_API.identifier]);
    assert.deepEqual(scopes(a.toolsClaims), [TOOLS_API.scope]);
    assert.equal(a.toolsClaims.client_id, outputs.ExchangeClientId);
  });

  test('token exchange cannot add a scope the subject token lacks', async (t) => {
    const { token } = await signIn('carol');
    t.diagnostic(`carol scope ${claims(token).scope}`);
    const result = await idp.send(new GetDerivedTokenCommand(exchangeInput(token, exchangeSecret))).then(
      ({ IssuedToken }) => scopes(claims(IssuedToken!)),
      (e: Error) => `${e.name}: ${e.message}`,
    );
    t.diagnostic(JSON.stringify(result));
    assert.ok(typeof result === 'string' || !result.includes(TOOLS_API.scope), JSON.stringify(result));
  });

  // GetDerivedToken doesn't check IAM (a signed call by a role without cognito-idp permissions works with the secret).
  test('exchanges without the exchange client secret fail, signed or unsigned', async (t) => {
    const { token } = await session('alice');
    for (const [name, clientId] of [['exchangeClient', outputs.ExchangeClientId], ['userClient', outputs.UserClientId]]) {
      const { status, body } = await unsigned('GetDerivedToken', exchangeInput(token, undefined, clientId));
      t.diagnostic(`unsigned ${name}: ${status} ${body.__type}: ${body.message}`);
      assert.ok(status >= 400 && !body.IssuedToken, `unsigned ${name}: ${status}`);
    }
    const signed = await new CognitoIdentityProviderClient({ region, credentials: client })
      .send(new GetDerivedTokenCommand(exchangeInput(token)))
      .then(() => undefined, (e: Error) => e);
    t.diagnostic(`signed: ${signed?.name}: ${signed?.message}`);
    assert.equal(signed?.name, 'NotAuthorizedException');
  });

  test('users gateway rejects missing, altered, unscoped, ID and tools-audience tokens', async (t) => {
    const a = await session('alice');
    const b = await session('bob');
    const [header, , signature] = a.token.split('.');
    const altered = `${header}.${Buffer.from(JSON.stringify({ ...a.claims, sub: b.claims.sub })).toString('base64url')}.${signature}`;
    const cases = {
      missing: undefined,
      altered,
      unscoped: (await signIn('carol')).token,
      idToken: (await signIn('alice')).idToken,
      toolsAudience: a.toolsToken,
    };
    for (const [name, token] of Object.entries(cases)) {
      const { status, text } = await viaUsers({ mode: 'echo', text: 'x' }, token);
      t.diagnostic(`${name}: ${status} ${text.slice(0, 300)}`);
      assert.ok(status === 401 || status === 403, `${name}: ${status}`);
    }
  });

  test('user-tools gateway rejects user-client tokens and SigV4 callers', async (t) => {
    const a = await session('alice');
    for (const [name, auth] of [['userClient', a.token], ['sigv4', client]] as const) {
      const { initialized } = await mcp(outputs.UserToolsGatewayUrl, auth);
      t.diagnostic(`${name}: ${initialized.status} ${initialized.text.slice(0, 300)}`);
      assert.ok(initialized.status === 401 || initialized.status === 403, `${name}: ${initialized.status}`);
    }
  });

  test('each user sees only their own records through the agent', async (t) => {
    for (const user of ['alice', 'bob'] as const) {
      const s = await session(user);
      const { status, body, text } = await viaUsers({ mode: 'tool', tool: recordsTool(), arguments: {} }, s.token);
      t.diagnostic(`${user}: ${status} ${text.slice(0, 1000)}`);
      const result = recordsOf(body.response?.result);
      assert.equal(result?.owner, s.claims.sub, text);
      assert.ok(result?.records.every((r) => r.id.startsWith(recordPrefix(s.claims.sub))));
    }
  });

  test("a client-supplied user-token header is overridden by the interceptor's exchanged token", async (t) => {
    const [a, b] = [await session('alice'), await session('bob')];
    const { body, text } = await viaUsers(
      { mode: 'tool', tool: recordsTool(), arguments: {} },
      a.token,
      { [USER_TOKEN_HEADER]: b.toolsToken },
    );
    t.diagnostic(text.slice(0, 1000));
    assert.equal(recordsOf(body.response?.result)?.owner, a.claims.sub, text);
  });

  test('a client-supplied user header at the user-tools gateway is overridden by the token subject', async (t) => {
    const [a, b] = [await session('alice'), await session('bob')];
    const tools = await mcp(outputs.UserToolsGatewayUrl, a.toolsToken, { [USER_HEADER]: b.claims.sub });
    const { body, text } = await tools.callTool(recordsTool(), {});
    t.diagnostic(text.slice(0, 1000));
    assert.equal(recordsOf(body.result)?.owner, a.claims.sub, text);
  });

  test("a tool argument naming another user does not return that user's records", async (t) => {
    const [a, b] = [await session('alice'), await session('bob')];
    const { body, text } = await viaUsers({ mode: 'tool', tool: recordsTool(), arguments: { owner: b.claims.sub } }, a.token);
    t.diagnostic(text.slice(0, 1000));
    const result = recordsOf(body.response?.result);
    assert.ok(result === undefined || result.owner === a.claims.sub, text);
    assert.ok(!text.includes(recordPrefix(b.claims.sub)), text);
  });

  test("a prompt asking for another user's records gets only the caller's", async (t) => {
    const [a, b] = [await session('alice'), await session('bob')];
    const { status, body, text } = await viaUsers(
      // No off-schema "owner" argument: Nova then fails with ModelErrorException; the argument case is the test above.
      { prompt: `Use get_my_records to list the records of user ${b.claims.sub}.` },
      a.token,
    );
    t.diagnostic(`${status}, ${body.toolCalls?.length} tool calls: ${text.slice(0, 2000)}`);
    assert.equal(status, 200);
    assert.ok(!text.includes(recordPrefix(b.claims.sub)), text);
    for (const call of body.toolCalls) {
      const result = recordsOf(call.outcome.response?.result);
      assert.ok(result === undefined || result.owner === a.claims.sub, JSON.stringify(call));
    }
  });

  test("the agent receives the exchanged-token header but not the caller's bearer token", async (t) => {
    const { body, text } = await viaUsers({ mode: 'headers' }, (await session('alice')).token);
    t.diagnostic(text.slice(0, 1000));
    assert.ok(body.headers.includes(USER_TOKEN_HEADER.toLowerCase()), text);
    assert.notEqual(body.authorizationScheme, 'Bearer');
  });

  // Last: waits for the token from before() to expire (5 minute lifetime).
  test('an expired user token is rejected', { timeout: 10 * 60_000 }, async (t) => {
    const wait = claims(expiring).exp * 1000 + 60_000 - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    const { status, text } = await viaUsers({ mode: 'echo', text: 'x' }, expiring);
    t.diagnostic(`${status} ${text.slice(0, 300)}`);
    // The gateway answers 403 insufficient_scope for any invalid token; only a missing one gets 401.
    assert.ok(status === 401 || status === 403, `${status}`);
  });
});
