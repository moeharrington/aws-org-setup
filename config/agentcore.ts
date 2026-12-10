import type { EnvironmentName, LandingZoneConfig } from './landing-zone';

export interface AgentCoreTeamConfig {
  readonly name: string;
  readonly environments: readonly EnvironmentName[];
}

export interface AgentCoreConfig {
  /**
   * Team environments where AgentCore is enabled. Only their accounts get the AWS Config prerequisites (and, later,
   * the organization rules). To opt an environment out, remove it from the baseline StackSet before the
   * service-linked role StackSet: Config refuses to delete its role while the recorder exists.
   */
  readonly teams: readonly AgentCoreTeamConfig[];
  /** Approved Bedrock model or inference-profile IDs allowed by `lz-agentcore-guardrails` (`APPROVED_BEDROCK_MODELS` by default). */
  readonly approvedModels?: readonly string[];
}

/** Default approved Bedrock inference-profile / model IDs for AgentCore-enabled accounts. */
export const APPROVED_BEDROCK_MODELS = ['us.amazon.nova-lite-v1:0'] as const;

/** Versioned seed directory shared by the starter builder and catalog product templates. */
export const AGENTCORE_STARTER_RELEASE = 'v2';

export const agentCoreConfig: AgentCoreConfig = {
  teams: [{ name: 'team-a', environments: ['dev', 'stg', 'prd'] }],
  approvedModels: APPROVED_BEDROCK_MODELS,
};

/** What the recorder records and the organization rules evaluate. No AWS::Lambda::Function: deploys change it constantly. */
export const AGENTCORE_RESOURCE_TYPES = [
  'AWS::BedrockAgentCore::Runtime',
  'AWS::BedrockAgentCore::Gateway',
  'AWS::BedrockAgentCore::GatewayTarget',
  'AWS::BedrockAgentCore::Policy',
  'AWS::BedrockAgentCore::CodeInterpreterCustom',
  'AWS::BedrockAgentCore::BrowserCustom',
  'AWS::BedrockAgentCore::Memory',
];

export const CONFIG_RECORDER_NAME = 'lz-recorder';
export const CONFIG_DELIVERY_CHANNEL_NAME = 'lz-delivery';
/**
 * Delivery bucket in the management account. Not lz-logs: Config's writes lack the Content-MD5 or checksum that its
 * Object Lock default retention requires, so PutDeliveryChannel fails with InsufficientDeliveryPolicyException.
 */
export const configBucketName = (config: LandingZoneConfig) => `lz-config-${config.managementAccountId}-${config.homeRegion}`;
/** Assumed in each enabled account by the management account's evaluator Lambda (custom organization rules). */
export const CONFIG_EVALUATOR_ROLE_NAME = 'lz-config-evaluator';
/** Execution role of that Lambda in the management account; the only principal the member role trusts. */
export const CONFIG_EVALUATOR_FUNCTION_ROLE_NAME = 'lz-config-evaluator-function';

export const CONFIG_SERVICE_ROLE_STACK_SET_NAME = 'lz-agentcore-config-role';
export const AGENTCORE_BASELINE_STACK_SET_NAME = 'lz-agentcore-baseline';
/** Organization rule names start with this; in member accounts they appear as `OrgConfigRule-<name>-<suffix>`. */
export const AGENTCORE_RULE_PREFIX = 'lz-agentcore-';

export const AGENTCORE_GUARDRAILS_SCP_NAME = 'lz-agentcore-guardrails';
/** CUSTOM_JWT gateways may only use these discovery URLs (StringLike patterns): Cognito user pools in the home Region. */
export const approvedDiscoveryUrls = (config: LandingZoneConfig) => [
  `https://cognito-idp.${config.homeRegion}.amazonaws.com/${config.homeRegion}_*/.well-known/openid-configuration`,
];

/** Expands model / cross-Region inference-profile IDs into inference-profile and underlying foundation-model ARNs for SCP `NotResource`. */
export function approvedBedrockModelArns(models: readonly string[] = APPROVED_BEDROCK_MODELS): string[] {
  return [
    ...new Set(
      models.flatMap((model) => {
        const foundation = model.replace(/^(us|eu|apac|global)\./, '');
        return [
          `arn:aws:bedrock:*:*:inference-profile/${model}`,
          `arn:aws:bedrock:*::foundation-model/${foundation}`,
        ];
      }),
    ),
  ];
}

/** Account names of the enabled environments, e.g. "team-a-dev". */
export function agentCoreAccountNames(agentCore: AgentCoreConfig): string[] {
  return agentCore.teams.flatMap((team) => team.environments.map((env) => `${team.name}-${env}`));
}

/** OU paths of the enabled environments, e.g. "Workloads/team-a/dev"; each must exist in the landing zone. */
export function agentCoreOuPaths(agentCore: AgentCoreConfig, config: LandingZoneConfig): string[] {
  return agentCore.teams.flatMap((team) => {
    const landingZoneTeam = config.teams.find((t) => t.name === team.name);
    return team.environments.map((env) => {
      if (!landingZoneTeam?.environments.includes(env)) throw new Error(`AgentCore: no ${team.name}-${env} account`);
      return `Workloads/${team.name}/${env}`;
    });
  });
}
