import { PLATFORM_PRINCIPALS } from '../../lib/service-control-policies-stack';

// Draft of the lz-agentcore-guardrails SCP statements, piloted as an identity policy on a probe role (Phase 0a.4).

export const PILOT_GATEWAY_PREFIX = 'agentcore-probe-pilot-';

const GATEWAY_WRITES = ['bedrock-agentcore:CreateGateway', 'bedrock-agentcore:UpdateGateway'];
const exceptPlatform = { ArnNotLike: { 'aws:PrincipalArn': PLATFORM_PRINCIPALS } };

const RUNTIME_WRITES = ['bedrock-agentcore:CreateAgentRuntime', 'bedrock-agentcore:UpdateAgentRuntime'];

// AC-06: Runtimes run in VPC mode; which subnets and egress they use is checked by AWS Config.
export const runtimeNetworkStatements = () => [
  {
    Sid: 'RequireRuntimeVpc',
    Effect: 'Deny',
    Action: RUNTIME_WRITES,
    Resource: '*',
    Condition: { Null: { 'bedrock-agentcore:subnets': 'true' }, ...exceptPlatform },
  },
];

export const gatewayGuardrailStatements = (policyEngineModes: string[], approvedDiscoveryUrls: string[]) => [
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
      StringNotEquals: { 'bedrock-agentcore:DiscoveryUrl': approvedDiscoveryUrls },
      ...exceptPlatform,
    },
  },
];
