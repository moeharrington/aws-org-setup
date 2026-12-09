const bearerToken = (headers = {}) => {
  const value = Object.entries(headers).find(([name]) => name.toLowerCase() === 'authorization')?.[1] ?? '';
  return /^Bearer\s+(\S+)$/i.exec(value)?.[1];
};

// Approvals gateway (MCP target, REQUEST). The gateway has already validated the Cognito JWT and required approver
// scope. Extract the authenticated `sub` and inject it into APPROVER_HEADER, overriding any client-supplied header.
export const approverContext = async (event) => {
  const request = event.mcp.gatewayRequest;
  const token = bearerToken(request.headers);
  const sub = token && JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).sub;
  if (!sub) {
    return {
      interceptorOutputVersion: '1.0',
      mcp: {
        transformedGatewayResponse: {
          statusCode: 401,
          body: { jsonrpc: '2.0', id: request.body?.id ?? null, error: { code: -32001, message: 'no approver subject' } },
        },
      },
    };
  }
  return {
    interceptorOutputVersion: '1.0',
    mcp: { transformedGatewayRequest: { headers: { [process.env.APPROVER_HEADER]: sub }, body: request.body } },
  };
};
