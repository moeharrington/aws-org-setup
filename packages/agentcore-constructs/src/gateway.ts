import { Lazy, RemovalPolicy, Stack, Token } from 'aws-cdk-lib';
import type { IRestApi } from 'aws-cdk-lib/aws-apigateway';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { IFunction } from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import {
  A2A_CORRELATION_HEADER,
  A2A_HEADERS,
  A2A_HOP_HEADER,
  validateDelegationBudget,
  type A2ADelegationBudget,
} from './a2a';
import { AgentRuntime } from './runtime';

/** Policy action of a Runtime target on an HTTP gateway. */
export const INVOKE_AGENT = 'POST:/invocations';

/** Same-account `iam.IRole` or an explicit IAM role ARN / STS assumed-role ARN (`arn:aws:sts::<account>:assumed-role/<role>`). */
export type PermittedRolePrincipal = iam.IRole | string;

export interface ResolvedRolePrincipal {
  readonly assumedRoleArn: string;
  readonly crossAccount?: {
    readonly accountId: string;
    readonly iamRolePatterns: string[];
  };
}

/**
 * Resolves a local `iam.IRole` or cross-account IAM/STS role ARN into the STS assumed-role `IamEntity` ID evaluated by
 * AgentCore Gateway Cedar policies (`arn:aws:sts::<account>:assumed-role/<roleName>`) plus any cross-account IAM
 * resource-policy conditions required for `bedrock-agentcore:InvokeGateway`.
 */
export function resolveRolePrincipal(principal: PermittedRolePrincipal, gatewayAccount: string): ResolvedRolePrincipal {
  if (typeof principal !== 'string') {
    const roleAccount = principal.env?.account;
    const isCross =
      Boolean(roleAccount) &&
      !Token.isUnresolved(roleAccount) &&
      !Token.isUnresolved(gatewayAccount) &&
      roleAccount !== gatewayAccount;
    const acct = isCross ? roleAccount : gatewayAccount;
    return {
      assumedRoleArn: `arn:aws:sts::${acct}:assumed-role/${principal.roleName}`,
      ...(isCross ? { crossAccount: { accountId: roleAccount, iamRolePatterns: [principal.roleArn] } } : {}),
    };
  }

  const stsMatch = /^arn:(aws[a-z-]*):sts::(\d{12}):assumed-role\/([^/]+)(?:\/.*)?$/.exec(principal);
  if (stsMatch) {
    const [, part, acct, roleName] = stsMatch;
    const isCross = Token.isUnresolved(gatewayAccount) || acct !== gatewayAccount;
    return {
      assumedRoleArn: `arn:${part}:sts::${acct}:assumed-role/${roleName}`,
      ...(isCross
        ? {
            crossAccount: {
              accountId: acct,
              iamRolePatterns: [`arn:${part}:iam::${acct}:role/${roleName}`, `arn:${part}:iam::${acct}:role/*/${roleName}`],
            },
          }
        : {}),
    };
  }

  const iamMatch = /^arn:(aws[a-z-]*):iam::(\d{12}):role\/(?:.+\/)?([^/]+)$/.exec(principal);
  if (iamMatch) {
    const [, part, acct, roleName] = iamMatch;
    const isCross = Token.isUnresolved(gatewayAccount) || acct !== gatewayAccount;
    return {
      assumedRoleArn: `arn:${part}:sts::${acct}:assumed-role/${roleName}`,
      ...(isCross ? { crossAccount: { accountId: acct, iamRolePatterns: [principal] } } : {}),
    };
  }

  throw new Error(
    `Invalid role principal '${principal}': expected IAM role ARN (arn:aws:iam::<account>:role/<name>) or STS assumed-role ARN (arn:aws:sts::<account>:assumed-role/<name>)`,
  );
}

export interface AgentGatewayProps {
  readonly gatewayName: string;
  /** `mcp` publishes tools; `http` fronts agent Runtimes. */
  readonly protocol: 'mcp' | 'http';
  /** Authorization-code targets require MCP 2025-11-25 or later. */
  readonly mcpVersions?: agentcore.MCPProtocolVersion[];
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
  /** Grants `bedrock-agentcore:InvokeGateway` on a remote/cross-account gateway ARN to a local IAM principal. */
  static grantInvokeByArn(grantee: iam.IGrantable, gatewayArn: string): iam.Grant {
    return iam.Grant.addToPrincipal({
      grantee,
      actions: agentcore.GATEWAY_INVOKE_PERMS,
      resourceArns: [gatewayArn],
    });
  }

  readonly gateway: agentcore.Gateway;
  readonly policyEngine: agentcore.PolicyEngine;
  private readonly protocol: AgentGatewayProps['protocol'];
  private readonly targets = new Map<string, Construct>();
  private readonly crossAccountIds = new Set<string>();
  private readonly crossAccountRolePatterns = new Set<string>();
  private gatewayResourcePolicy?: agentcore.CfnResourcePolicy;

  constructor(scope: Construct, id: string, props: AgentGatewayProps) {
    super(scope, id);
    this.protocol = props.protocol;
    this.policyEngine =
      props.policyEngine ?? new agentcore.PolicyEngine(this, 'PolicyEngine', { policyEngineName: snake(props.gatewayName) });
    this.gateway = new agentcore.Gateway(this, 'Gateway', {
      gatewayName: props.gatewayName,
      protocolConfiguration: props.mcpVersions
        ? agentcore.GatewayProtocol.mcp({ supportedVersions: props.mcpVersions })
        : undefined,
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

  get arn(): string {
    return this.gateway.gatewayArn;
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

  /**
   * Publishes IAM-authenticated API Gateway REST operations as MCP tools invoked solely by this gateway's role.
   * Each exposed `RestApi` method must declare at least one `methodResponses` entry (e.g. `{ statusCode: '200' }`) so
   * API Gateway's OpenAPI stage export includes `responses`.
   */
  addApiGatewayTool(
    targetName: string,
    options: {
      restApi: IRestApi;
      stage?: string;
      toolFilters: agentcore.ApiGatewayToolFilter[];
      toolOverrides?: agentcore.ApiGatewayToolOverride[];
      allowedRequestHeaders?: string[];
      allowedQueryParameters?: string[];
    },
  ) {
    if (this.protocol !== 'mcp') throw new Error(`${this.node.path}: API Gateway tools need an mcp gateway`);
    const metadataConfiguration =
      options.allowedRequestHeaders || options.allowedQueryParameters
        ? { allowedRequestHeaders: options.allowedRequestHeaders, allowedQueryParameters: options.allowedQueryParameters }
        : undefined;
    const target = this.gateway.addApiGatewayTarget(`${pascal(targetName)}Target`, {
      gatewayTargetName: targetName,
      restApi: options.restApi,
      stage: options.stage,
      apiGatewayToolConfiguration: { toolFilters: options.toolFilters, toolOverrides: options.toolOverrides },
      credentialProviderConfigurations: [agentcore.GatewayCredentialProvider.fromIamRole()],
      metadataConfiguration,
    });
    if (options.restApi.deploymentStage) target.node.addDependency(options.restApi.deploymentStage);
    this.ensureRolePolicyBefore(target);
    this.targets.set(targetName, target);
    return target;
  }

  /** Publishes an OpenAPI schema as MCP tools using the gateway's IAM role (or an explicit credential provider). */
  addOpenApiTool(
    targetName: string,
    options: {
      apiSchema: agentcore.ApiSchema;
      credentialProvider?: agentcore.ICredentialProviderConfig;
      validateOpenApiSchema?: boolean;
      allowedRequestHeaders?: string[];
      allowedQueryParameters?: string[];
    },
  ) {
    if (this.protocol !== 'mcp') throw new Error(`${this.node.path}: OpenAPI tools need an mcp gateway`);
    const target = this.gateway.addOpenApiTarget(`${pascal(targetName)}Target`, {
      gatewayTargetName: targetName,
      apiSchema: options.apiSchema,
      validateOpenApiSchema: options.validateOpenApiSchema,
      credentialProviderConfigurations: [options.credentialProvider ?? agentcore.GatewayCredentialProvider.fromIamRole()],
    });
    if (options.allowedRequestHeaders || options.allowedQueryParameters) {
      (target.node.defaultChild as agentcore.CfnGatewayTarget).metadataConfiguration = {
        allowedRequestHeaders: options.allowedRequestHeaders,
        allowedQueryParameters: options.allowedQueryParameters,
      };
    }
    this.ensureRolePolicyBefore(target);
    this.targets.set(targetName, target);
    return target;
  }

  /** Connects a remote HTTPS MCP server (such as another `AgentGateway`) as a governed target on this MCP gateway. */
  addMcpServerTarget(
    targetName: string,
    options: {
      endpoint: string;
      /** When fronting another AgentCore Gateway over SigV4, pass its ARN to grant `InvokeGateway` to this gateway's role. */
      gatewayArn?: string;
      credentialProvider?: agentcore.ICredentialProviderConfig;
      allowedRequestHeaders?: string[];
    },
  ) {
    if (this.protocol !== 'mcp') throw new Error(`${this.node.path}: MCP server targets need an mcp gateway`);
    const { region } = Stack.of(this);
    if (options.gatewayArn) {
      this.gateway.role.addToPrincipalPolicy(
        new iam.PolicyStatement({ actions: agentcore.GATEWAY_INVOKE_PERMS, resources: [options.gatewayArn] }),
      );
    }
    const target = this.gateway.addMcpServerTarget(`${pascal(targetName)}Target`, {
      gatewayTargetName: targetName,
      endpoint: options.endpoint,
      credentialProviderConfigurations: [
        options.credentialProvider ?? agentcore.GatewayCredentialProvider.fromIamRole({ service: 'bedrock-agentcore', region }),
      ],
    });
    if (options.allowedRequestHeaders) {
      (target.node.defaultChild as agentcore.CfnGatewayTarget).metadataConfiguration = {
        allowedRequestHeaders: options.allowedRequestHeaders,
      };
    }
    this.ensureRolePolicyBefore(target);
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
    this.ensureRolePolicyBefore(target);
    const runtimePolicy = runtime.node.tryFindChild('ResourcePolicy');
    if (runtimePolicy) target.node.addDependency(runtimePolicy);
    this.targets.set(targetName, target);
    return target;
  }

  /**
   * Wires governed A2A delegation from one or more supervisor Runtimes (or roles) to a specialist `AgentRuntime`
   * through this HTTP gateway: propagates `A2A_HEADERS` (`Correlation-Id`, `Agent-Hop`), sets hop/timeout budget env
   * vars on supervisor Runtimes, grants gateway IAM invoke, and permits only those supervisors in Cedar.
   */
  delegateToRuntime(
    targetName: string,
    specialist: AgentRuntime,
    supervisors: Array<AgentRuntime | iam.IRole>,
    options: A2ADelegationBudget & { policyName?: string; allowedRequestHeaders?: string[] } = {},
  ) {
    const budget = validateDelegationBudget(options);
    const headers = [...new Set([...A2A_HEADERS, ...(options.allowedRequestHeaders ?? [])])];
    const target = this.addRuntimeTarget(targetName, specialist, { allowedRequestHeaders: headers });
    const supervisorRoles = supervisors.map((s) => {
      if (s instanceof AgentRuntime) {
        s.addEnvironment('A2A_CORRELATION_HEADER', A2A_CORRELATION_HEADER);
        s.addEnvironment('A2A_HOP_HEADER', A2A_HOP_HEADER);
        s.addEnvironment('A2A_MAX_HOPS', String(budget.maxHops));
        s.addEnvironment('A2A_TIMEOUT_SECONDS', String(budget.timeoutSeconds));
        this.grantInvoke(s.role);
        return s.role;
      }
      this.grantInvoke(s);
      return s;
    });
    this.permitRoles(options.policyName ?? `a2a-${targetName}`, targetName, [INVOKE_AGENT], supervisorRoles);
    return target;
  }

  /**
   * Allows these IAM roles (same-account `iam.IRole` or cross-account `arn:aws:sts::<account>:assumed-role/<role>` /
   * `arn:aws:iam::<account>:role/<role>`) to call the target's actions. Cross-account principals also get a scoped
   * `AWS::BedrockAgentCore::ResourcePolicy` on this gateway so AWS IAM permits `bedrock-agentcore:InvokeGateway`.
   */
  permitRoles(policyName: string, targetName: string, actions: string[], roles: PermittedRolePrincipal[]) {
    const { account } = Stack.of(this);
    const resolved = roles.map((role) => resolveRolePrincipal(role, account));
    for (const r of resolved) {
      if (r.crossAccount) {
        this.crossAccountIds.add(r.crossAccount.accountId);
        for (const p of r.crossAccount.iamRolePatterns) this.crossAccountRolePatterns.add(p);
        this.ensureCrossAccountResourcePolicy();
      }
    }
    const ids = resolved.map((r) => `principal.id == "${r.assumedRoleArn}"`);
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

  private ensureRolePolicyBefore(target: Construct) {
    const defaultPolicy = this.gateway.role.node.tryFindChild('DefaultPolicy');
    if (defaultPolicy) target.node.addDependency(defaultPolicy);
  }

  private ensureCrossAccountResourcePolicy() {
    if (this.gatewayResourcePolicy) return;
    // L1: Gateway L2 has no resource-policy API; required by AWS IAM for cross-account InvokeGateway callers.
    this.gatewayResourcePolicy = new agentcore.CfnResourcePolicy(this, 'ResourcePolicy', {
      resourceArn: this.gateway.gatewayArn,
      policy: Lazy.string({
        produce: () =>
          Stack.of(this).toJsonString({
            Version: '2012-10-17',
            Statement: [
              {
                Sid: 'AllowPermittedCrossAccountRoles',
                Effect: 'Allow',
                Principal: { AWS: [...this.crossAccountIds].sort().map((a) => `arn:aws:iam::${a}:root`) },
                Action: 'bedrock-agentcore:InvokeGateway',
                Resource: this.gateway.gatewayArn,
                Condition: { ArnLike: { 'aws:PrincipalArn': [...this.crossAccountRolePatterns].sort() } },
              },
            ],
          }),
      }),
    });
  }
}

const snake = (name: string) => name.replace(/-/g, '_');
const pascal = (name: string) => name.replace(/(^|[-_])([a-z])/g, (_, __, c: string) => c.toUpperCase());
