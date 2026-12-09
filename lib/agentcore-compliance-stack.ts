import { join } from 'node:path';
import { Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import { CfnOrganizationConfigRule } from 'aws-cdk-lib/aws-config';
import { PolicyStatement, Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { Architecture, Runtime } from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import type { Construct } from 'constructs';
import {
  AGENTCORE_RULE_PREFIX,
  CONFIG_EVALUATOR_FUNCTION_ROLE_NAME,
  CONFIG_EVALUATOR_ROLE_NAME,
  agentCoreAccountNames,
  type AgentCoreConfig,
} from '../config/agentcore';
import { memberAccounts, type LandingZoneConfig } from '../config/landing-zone';
import { PROTECTED_ROLE_PATTERNS } from './workload-baseline-stack';

const RUNTIME = 'AWS::BedrockAgentCore::Runtime';

/** Guard rules: the configuration item carries the fields. */
export const AGENTCORE_GUARD_RULES = [
  {
    name: `${AGENTCORE_RULE_PREFIX}ac01-jwt-callers`,
    description: 'AC-01: a CUSTOM_JWT gateway names allowed clients or audiences.',
    resourceType: 'AWS::BedrockAgentCore::Gateway',
    inDev: true,
    policyText: `rule jwt_gateway_restricts_callers when resourceType == "AWS::BedrockAgentCore::Gateway" {
  when configuration.AuthorizerType == "CUSTOM_JWT" {
    configuration.AuthorizerConfiguration.CustomJWTAuthorizer.AllowedClients !empty OR
    configuration.AuthorizerConfiguration.CustomJWTAuthorizer.AllowedAudience !empty
  }
}`,
  },
  {
    name: `${AGENTCORE_RULE_PREFIX}ac02-policy-enforced`,
    description: 'AC-02: no LOG_ONLY policy outside dev.',
    resourceType: 'AWS::BedrockAgentCore::Policy',
    inDev: false,
    policyText: `rule policy_not_log_only when resourceType == "AWS::BedrockAgentCore::Policy" {
  configuration.EnforcementMode !exists OR
  configuration.EnforcementMode != "LOG_ONLY"
}`,
  },
];

/** Custom Lambda rules: the checks need other APIs. `check` selects the evaluator's check. */
export const AGENTCORE_LAMBDA_RULES = [
  {
    name: `${AGENTCORE_RULE_PREFIX}ac03-runtime-gateway-only`,
    description: 'AC-03: the Runtime resource policy denies every invoke action to all callers except gateway roles.',
    resourceTypes: [RUNTIME],
    check: 'runtime-gateway-only',
  },
  {
    name: `${AGENTCORE_RULE_PREFIX}ac03-tool-invokers`,
    // Keep rule metadata stable: CloudFormation's OrganizationConfigRule in-place update omits unchanged ExcludedAccounts.
    description: 'AC-03: a Lambda tool has no resource-policy statements and only its gateway role (or platform roles) can invoke it.',
    resourceTypes: ['AWS::BedrockAgentCore::GatewayTarget'],
    check: 'tool-invokers',
  },
  {
    // New rule name on scope change so CloudFormation creates + deletes instead of hitting the in-place ExcludedAccounts reset bug.
    name: `${AGENTCORE_RULE_PREFIX}ac06-vpc-egress`,
    description: 'AC-06: Runtimes, Code Interpreters and Browsers run in VPC mode and none of their subnets routes to an internet, egress-only or NAT gateway.',
    resourceTypes: [RUNTIME, 'AWS::BedrockAgentCore::CodeInterpreterCustom', 'AWS::BedrockAgentCore::BrowserCustom'],
    check: 'runtime-egress',
  },
];

const TRIGGERS = ['ConfigurationItemChangeNotification', 'OversizedConfigurationItemChangeNotification'];

export interface AgentCoreComplianceStackProps extends StackProps {
  readonly config: LandingZoneConfig;
  readonly agentCore: AgentCoreConfig;
  /** Account id keyed by account name. */
  readonly accountIds: ReadonlyMap<string, string>;
}

/**
 * Organization Config rules for the AgentCore checks that have no SCP condition key, deployed only to the enabled
 * accounts, and the evaluator Lambda for the custom rules. The admin runs them with `npm run scan:agentcore`.
 */
export class AgentCoreComplianceStack extends Stack {
  public readonly evaluator: NodejsFunction;

  constructor(scope: Construct, id: string, props: AgentCoreComplianceStackProps) {
    super(scope, id, props);
    const { config, agentCore, accountIds } = props;

    const enabledNames = new Set(agentCoreAccountNames(agentCore));
    const members = memberAccounts(config);
    const enabled = members.filter((m) => enabledNames.has(m.name));
    const accountId = (name: string) => accountIds.get(name)!;
    // Organization rules go to every account not excluded; management and the other members have no recorder.
    const excluded = [config.managementAccountId, ...members.filter((m) => !enabledNames.has(m.name)).map((m) => accountId(m.name))];
    const devAccounts = enabled.filter((m) => m.environment === 'dev').map((m) => accountId(m.name));

    const logGroup = new LogGroup(this, 'EvaluatorLogs', {
      retention: RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    // Named: the member evaluator role trusts only this role.
    const role = new Role(this, 'EvaluatorFunctionRole', {
      roleName: CONFIG_EVALUATOR_FUNCTION_ROLE_NAME,
      description: `Landing zone: evaluator Lambda of the AgentCore Config rules; assumes ${CONFIG_EVALUATOR_ROLE_NAME} in enabled accounts`,
      assumedBy: new ServicePrincipal('lambda.amazonaws.com'),
    });
    role.addToPolicy(
      new PolicyStatement({
        actions: ['sts:AssumeRole'],
        resources: enabled.map((m) => `arn:${this.partition}:iam::${accountId(m.name)}:role/${CONFIG_EVALUATOR_ROLE_NAME}`),
      }),
    );
    logGroup.grantWrite(role);

    this.evaluator = new NodejsFunction(this, 'Evaluator', {
      description: 'Landing zone: evaluates the custom AgentCore Config rules with the member evaluator role',
      entry: join(__dirname, 'agentcore-evaluator', 'handler.ts'),
      runtime: Runtime.NODEJS_22_X,
      architecture: Architecture.ARM_64,
      role,
      memorySize: 256,
      timeout: Duration.minutes(2),
      environment: {
        EVALUATOR_ROLE_NAME: CONFIG_EVALUATOR_ROLE_NAME,
        PLATFORM_ROLE_PATTERNS: JSON.stringify(PROTECTED_ROLE_PATTERNS),
      },
      // GetResourcePolicy is newer than the SDK in the Lambda runtime.
      bundling: { bundleAwsSDK: true, minify: true },
      logGroup,
    });
    // Config in each enabled account invokes the function.
    for (const member of enabled) {
      this.evaluator.addPermission(`ConfigInvoke-${member.name}`, {
        principal: new ServicePrincipal('config.amazonaws.com'),
        sourceAccount: accountId(member.name),
      });
    }

    // L1: aws-config has no organization rule constructs.
    for (const rule of AGENTCORE_GUARD_RULES) {
      new CfnOrganizationConfigRule(this, rule.name, {
        organizationConfigRuleName: rule.name,
        excludedAccounts: rule.inDev ? excluded : [...excluded, ...devAccounts],
        organizationCustomPolicyRuleMetadata: {
          description: rule.description,
          runtime: 'guard-2.x.x',
          policyText: rule.policyText,
          resourceTypesScope: [rule.resourceType],
          organizationConfigRuleTriggerTypes: TRIGGERS,
        },
      });
    }
    for (const rule of AGENTCORE_LAMBDA_RULES) {
      const organizationRule = new CfnOrganizationConfigRule(this, rule.name, {
        organizationConfigRuleName: rule.name,
        excludedAccounts: excluded,
        organizationCustomRuleMetadata: {
          description: rule.description,
          lambdaFunctionArn: this.evaluator.functionArn,
          inputParameters: JSON.stringify({ check: rule.check }),
          resourceTypesScope: rule.resourceTypes,
          organizationConfigRuleTriggerTypes: TRIGGERS,
        },
      });
      // Includes the invoke permissions, which member accounts need when they create their rule.
      organizationRule.node.addDependency(this.evaluator);
    }
  }
}
