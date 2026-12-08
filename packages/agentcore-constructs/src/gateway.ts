import { RemovalPolicy, Stack } from 'aws-cdk-lib';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { IFunction } from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import type { AgentRuntime } from './runtime';

/** Policy action of a Runtime target on an HTTP gateway. */
export const INVOKE_AGENT = 'POST:/invocations';

export interface AgentGatewayProps {
  readonly gatewayName: string;
  /** `mcp` publishes tools; `http` fronts agent Runtimes. */
  readonly protocol: 'mcp' | 'http';
  /** @default AWS IAM (SigV4) */
  readonly authorizer?: agentcore.IGatewayAuthorizerConfig;
  readonly interceptors?: agentcore.IInterceptor[];
  /** @default a policy engine of its own */
  readonly policyEngine?: agentcore.PolicyEngine;
  /** @default one week */
  readonly logRetention?: logs.RetentionDays;
}

/**
 * A gateway whose policy engine always enforces, so it denies every call no `permit*` policy allows, and whose
 * application logs go to a log group with a short retention.
 */
export class AgentGateway extends Construct {
  readonly gateway: agentcore.Gateway;
  readonly policyEngine: agentcore.PolicyEngine;
  private readonly protocol: AgentGatewayProps['protocol'];
  private readonly targets = new Map<string, Construct>();

  constructor(scope: Construct, id: string, props: AgentGatewayProps) {
    super(scope, id);
    this.protocol = props.protocol;
    this.policyEngine =
      props.policyEngine ?? new agentcore.PolicyEngine(this, 'PolicyEngine', { policyEngineName: snake(props.gatewayName) });
    this.gateway = new agentcore.Gateway(this, 'Gateway', {
      gatewayName: props.gatewayName,
      authorizerConfiguration: props.authorizer ?? agentcore.GatewayAuthorizer.usingAwsIam(),
      policyEngineConfiguration: { policyEngine: this.policyEngine, mode: agentcore.PolicyEngineMode.ENFORCE },
      interceptorConfigurations: props.interceptors,
    });
    if (props.protocol === 'http') {
      // HTTP gateways have no protocol type; the L2 always renders MCP.
      const cfn = this.gateway.node.defaultChild as agentcore.CfnGateway;
      cfn.protocolType = undefined;
      cfn.protocolConfiguration = undefined;
    }
    const logGroup = new logs.LogGroup(this, 'Logs', {
      logGroupName: `/aws/vendedlogs/bedrock-agentcore/gateway/APPLICATION_LOGS/${props.gatewayName}`,
      retention: props.logRetention ?? logs.RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    agentcore.configureLoggingDelivery(this.gateway, this.gateway.gatewayArn, [
      { logType: agentcore.LogType.APPLICATION_LOGS, destination: agentcore.LoggingDestination.cloudWatchLogs(logGroup) },
    ]);
  }

  get url(): string {
    return this.gateway.gatewayUrl!;
  }

  get role(): iam.IRole {
    return this.gateway.role;
  }

  grantInvoke(grantee: iam.IGrantable): iam.Grant {
    return this.gateway.grantInvoke(grantee);
  }

  /** Publishes the function's tools; only the gateway role may invoke it. */
  addLambdaTool(targetName: string, options: { fn: IFunction; tools: agentcore.ToolDefinition[]; allowedRequestHeaders?: string[] }) {
    const target = this.gateway.addLambdaTarget(`${pascal(targetName)}Target`, {
      gatewayTargetName: targetName,
      lambdaFunction: options.fn,
      toolSchema: agentcore.ToolSchema.fromInline(options.tools),
    });
    if (options.allowedRequestHeaders) {
      // The L2 only takes a metadata configuration for API Gateway targets.
      (target.node.defaultChild as agentcore.CfnGatewayTarget).metadataConfiguration = {
        allowedRequestHeaders: options.allowedRequestHeaders,
      };
    }
    this.targets.set(targetName, target);
    return target;
  }

  /** Routes `<url>/<targetName>/invocations` to the Runtime and adds this gateway to the Runtime's allowed callers. */
  addRuntimeTarget(targetName: string, runtime: AgentRuntime, options: { allowedRequestHeaders?: string[] } = {}) {
    if (this.protocol !== 'http') throw new Error(`${this.node.path}: Runtime targets need an http gateway`);
    runtime.allowGateway(this.gateway.role);
    // L1: the L2 GatewayTarget only models MCP target kinds, not an HTTP Runtime target.
    const target = new agentcore.CfnGatewayTarget(this, `${pascal(targetName)}Target`, {
      gatewayIdentifier: this.gateway.gatewayId,
      name: targetName,
      targetConfiguration: { http: { agentcoreRuntime: { arn: runtime.arn, qualifier: 'DEFAULT' } } },
      credentialProviderConfigurations: [{ credentialProviderType: 'GATEWAY_IAM_ROLE' }],
      metadataConfiguration: options.allowedRequestHeaders ? { allowedRequestHeaders: options.allowedRequestHeaders } : undefined,
    });
    this.targets.set(targetName, target);
    return target;
  }

  /** Allows these IAM roles (SigV4 callers) to call the target's actions (tool names, or `INVOKE_AGENT`). */
  permitRoles(policyName: string, targetName: string, actions: string[], roles: iam.IRole[]) {
    const { account } = Stack.of(this);
    // The gateway sees an assumed-role ARN without the session name.
    const ids = roles.map((role) => `principal.id == "arn:aws:sts::${account}:assumed-role/${role.roleName}"`);
    return this.permit(policyName, targetName, actions, 'IamEntity', ids.join(' ||\n  '));
  }

  /** Allows JWT callers whose token carries the scope to call the target's actions. */
  permitScope(policyName: string, targetName: string, actions: string[], scope: string) {
    return this.permit(policyName, targetName, actions, 'OAuthUser', `principal.hasTag("scope") && principal.getTag("scope") like "*${scope}*"`);
  }

  /** Blocks prompt-injection or jailbreak attempts on the given field paths (`context.input.<arg>` or JSONPath `$.*`). */
  forbidPromptAttacks(policyName: string, targetName: string, actions: string[], fieldPaths: string[], threshold = '0.4') {
    const target = this.targets.get(targetName);
    if (!target) throw new Error(`${this.node.path}: no target ${targetName}`);
    this.gateway.role.addToPrincipalPolicy(new iam.PolicyStatement({ actions: ['bedrock:InvokeGuardrailChecks'], resources: ['*'] }));
    const names = actions.map((action) => `AgentCore::Action::"${targetName}___${action}"`);
    const action = names.length === 1 ? `action == ${names[0]}` : `action in [${names.join(', ')}]`;
    const statement = `forbid(
  principal,
  ${action},
  resource == AgentCore::Gateway::"${this.gateway.gatewayArn}"
) when guardrails {
  BedrockGuardrails::PromptAttack(["JAILBREAK", "PROMPT_INJECTION"], [${fieldPaths.join(', ')}]).maxConfidenceScore().greaterThan(decimal("${threshold}"))
};`;
    const policy = this.policyEngine.addPolicy(pascal(policyName), {
      policyName: snake(`${this.gateway.gatewayName}-${policyName}`),
      // Without an OAuthUser permit on an IAM gateway, Cedar's static analyzer flags `principal` forbid as overly restrictive.
      validationMode: agentcore.PolicyValidationMode.IGNORE_ALL_FINDINGS,
      statement: agentcore.PolicyStatement.fromCedar(statement),
    });
    // Guardrail clauses are only accepted in `definition.policy`; the L2 emits `definition.cedar`.
    (policy.node.defaultChild as agentcore.CfnPolicy).definition = { policy: { statement } };
    policy.node.addDependency(target);
    return policy;
  }

  private permit(policyName: string, targetName: string, actions: string[], principal: string, condition: string) {
    const target = this.targets.get(targetName);
    if (!target) throw new Error(`${this.node.path}: no target ${targetName}`);
    const names = actions.map((action) => `AgentCore::Action::"${targetName}___${action}"`);
    const action = names.length === 1 ? `action == ${names[0]}` : `action in [${names.join(', ')}]`;
    const policy = this.policyEngine.addPolicy(pascal(policyName), {
      // Policy names are unique in the account, not just in the engine.
      policyName: snake(`${this.gateway.gatewayName}-${policyName}`),
      statement: agentcore.PolicyStatement.fromCedar(`permit(
  principal is AgentCore::${principal},
  ${action},
  resource == AgentCore::Gateway::"${this.gateway.gatewayArn}"
) when {
  ${condition}
};`),
    });
    // Creating a policy validates its actions against the gateway's targets.
    policy.node.addDependency(target);
    return policy;
  }
}

const snake = (name: string) => name.replace(/-/g, '_');
const pascal = (name: string) => name.replace(/(^|[-_])([a-z])/g, (_, __, c: string) => c.toUpperCase());
