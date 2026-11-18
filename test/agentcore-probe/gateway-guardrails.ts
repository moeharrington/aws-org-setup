import { PLATFORM_PRINCIPALS } from '../../lib/service-control-policies-stack';

// Draft of the lz-agentcore-guardrails SCP statements, piloted as an identity policy on a probe role (Phase 0a.4).

export const APPROVED_DISCOVERY_URLS = ['https://api.asgardeo.io/t/thebottomline/oauth2/token/.well-known/openid-configuration'];
export const PILOT_GATEWAY_PREFIX = 'agentcore-probe-pilot-';

const GATEWAY_WRITES = ['bedrock-agentcore:CreateGateway', 'bedrock-agentcore:UpdateGateway'];
const exceptPlatform = { ArnNotLike: { 'aws:PrincipalArn': PLATFORM_PRINCIPALS } };

export const gatewayGuardrailStatements = (policyEngineModes: string[]) => [
  {
    Sid: 'RequireGatewayPolicyEngine',
    Effect: 'Deny',
    Action: GATEWAY_WRITES,
    Resource: '*',
    Condition: { Null: { 'bedrock-agentcore:PolicyEngineArn': 'true' }, ...exceptPlatform },
  },
  {
    Sid: 'RequireGatewayPolicyEngineMode',
    Effect: 'Deny',
    Action: GATEWAY_WRITES,
    Resource: '*',
    Condition: { StringNotEquals: { 'bedrock-agentcore:PolicyEngineMode': policyEngineModes }, ...exceptPlatform },
  },
  {
    Sid: 'RequireGatewayAuthorizer',
    Effect: 'Deny',
    Action: GATEWAY_WRITES,
    Resource: '*',
    Condition: { StringNotEquals: { 'bedrock-agentcore:GatewayAuthorizerType': ['AWS_IAM', 'CUSTOM_JWT'] }, ...exceptPlatform },
  },
  {
    Sid: 'RequireApprovedJwtIssuer',
    Effect: 'Deny',
    Action: GATEWAY_WRITES,
    Resource: '*',
    Condition: {
      StringEquals: { 'bedrock-agentcore:GatewayAuthorizerType': 'CUSTOM_JWT' },
      StringNotEquals: { 'bedrock-agentcore:DiscoveryUrl': APPROVED_DISCOVERY_URLS },
      ...exceptPlatform,
    },
  },
];
