// Phase 0b identity contract for the probe: a Cognito user pool in the probe stack, with one resource server per gateway.

/** Resource servers: the identifier is the audience an exchanged token is bound to; scopes are `<identifier>/<scope>`. */
export const AGENTS_API = { identifier: 'agentcore-probe-agents', scope: 'agentcore-probe-agents/invoke' };
export const TOOLS_API = { identifier: 'agentcore-probe-tools', scope: 'agentcore-probe-tools/records.read' };
/** Members get both scopes at sign-in; token exchange can only narrow a token's scopes, never add one. */
export const USERS_GROUP = 'probe-users';

/** Set by the users-gateway interceptor (tools-audience token) and read by the agent; clients cannot set it. */
export const USER_TOKEN_HEADER = 'X-Amzn-Bedrock-AgentCore-Runtime-Custom-User-Token';
/** Set by the user-tools-gateway interceptor (token subject) and read by the records tool; clients cannot set it. */
export const USER_HEADER = 'X-Probe-User';
