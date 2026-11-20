import { CognitoIdentityProviderClient, GetDerivedTokenCommand } from '@aws-sdk/client-cognito-identity-provider';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';

const cognito = new CognitoIdentityProviderClient({});
const secrets = new SecretsManagerClient({});
let exchangeSecret;

const bearerToken = (headers = {}) => {
  const value = Object.entries(headers).find(([name]) => name.toLowerCase() === 'authorization')?.[1] ?? '';
  return /^Bearer\s+(\S+)$/i.exec(value)?.[1];
};
const MCP_LISTING = new Set(['initialize', 'notifications/initialized', 'tools/list']);

// Users gateway (HTTP target, REQUEST). The gateway has already validated the caller's users-gateway token. Exchange it
// for a tools-audience token for the same user and pass that to the Runtime in a header that overrides any client value.
export const exchange = async (event) => {
  // Policy creation lists the dynamic Runtime target's tools through this gateway over MCP; nothing else may use MCP.
  if (event.mcp) {
    const { body } = event.mcp.gatewayRequest;
    console.log(JSON.stringify({ mcpMethod: body?.method }));
    if (MCP_LISTING.has(body?.method)) return { interceptorOutputVersion: '1.0', mcp: { transformedGatewayRequest: { body } } };
    return {
      interceptorOutputVersion: '1.0',
      mcp: {
        transformedGatewayResponse: {
          statusCode: 403,
          body: { jsonrpc: '2.0', id: body?.id ?? null, error: { code: -32001, message: 'only listing is allowed over MCP' } },
        },
      },
    };
  }
  const request = event.http.gatewayRequest;
  const deny = (statusCode, error) => ({
    interceptorOutputVersion: '1.0',
    http: {
      transformedGatewayResponse: {
        statusCode,
        contentType: 'application/json',
        body: Buffer.from(JSON.stringify({ error })).toString('base64'),
      },
    },
  });
  const subjectToken = bearerToken(request.headers);
  if (!subjectToken) return deny(401, 'missing bearer token');

  let issued;
  try {
    exchangeSecret ??= (await secrets.send(new GetSecretValueCommand({ SecretId: process.env.EXCHANGE_SECRET_ARN }))).SecretString;
    ({ IssuedToken: issued } = await cognito.send(new GetDerivedTokenCommand({
      ClientId: process.env.EXCHANGE_CLIENT_ID,
      ClientSecret: exchangeSecret,
      SubjectToken: subjectToken,
      SubjectTokenType: 'ACCESS_TOKEN',
      RequestedTokenType: 'ACCESS_TOKEN',
      Audiences: [process.env.AUDIENCE],
      Scopes: [process.env.SCOPE],
    })));
  } catch (error) {
    console.log(JSON.stringify({ exchangeError: error.name, message: error.message }));
    return deny(403, 'token exchange failed');
  }
  return {
    interceptorOutputVersion: '1.0',
    http: { transformedGatewayRequest: { headers: { [process.env.USER_TOKEN_HEADER]: issued }, body: request.body } },
  };
};

// User-tools gateway (MCP target, REQUEST). The gateway has already validated the tools-audience token. Pass its subject
// to the tool in a header that overrides any client value.
export const userContext = async (event) => {
  const request = event.mcp.gatewayRequest;
  const token = bearerToken(request.headers);
  const sub = token && JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).sub;
  if (!sub) {
    return {
      interceptorOutputVersion: '1.0',
      mcp: {
        transformedGatewayResponse: {
          statusCode: 401,
          body: { jsonrpc: '2.0', id: request.body?.id ?? null, error: { code: -32001, message: 'no user subject' } },
        },
      },
    };
  }
  return {
    interceptorOutputVersion: '1.0',
    mcp: { transformedGatewayRequest: { headers: { [process.env.USER_HEADER]: sub }, body: request.body } },
  };
};
