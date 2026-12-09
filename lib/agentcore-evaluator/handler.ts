import {
  APIGatewayClient,
  GetRestApiCommand,
  paginateGetResources,
  type Resource as ApiResource,
} from '@aws-sdk/client-api-gateway';
import {
  BedrockAgentCoreControlClient,
  GetAgentRuntimeCommand,
  GetBrowserCommand,
  GetCodeInterpreterCommand,
  GetGatewayCommand,
  GetGatewayTargetCommand,
  GetResourcePolicyCommand,
  paginateListGateways,
  type ApiGatewayToolFilter,
} from '@aws-sdk/client-bedrock-agentcore-control';
import { ConfigServiceClient, PutEvaluationsCommand } from '@aws-sdk/client-config-service';
import { DescribeSubnetsCommand, EC2Client, paginateDescribeRouteTables, type RouteTable, type Subnet } from '@aws-sdk/client-ec2';
import { IAMClient, SimulatePrincipalPolicyCommand, paginateListRoles } from '@aws-sdk/client-iam';
import { GetPolicyCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';

// Evaluates the custom AgentCore organization rules: Config in a member account invokes this management Lambda, which
// assumes the member's evaluator role, reads the live resource and reports the result with the event's token.

export const RUNTIME_INVOKE_ACTIONS = [
  'bedrock-agentcore:InvokeAgentRuntime',
  'bedrock-agentcore:InvokeAgentRuntimeForUser',
  'bedrock-agentcore:InvokeAgentRuntimeCommand',
  'bedrock-agentcore:InvokeAgentRuntimeCommandShell',
  'bedrock-agentcore:InvokeAgentRuntimeWithWebSocketStream',
  'bedrock-agentcore:InvokeAgentRuntimeWithWebSocketStreamForUser',
];

export interface Result {
  readonly compliance: 'COMPLIANT' | 'NON_COMPLIANT' | 'NOT_APPLICABLE';
  readonly annotation: string;
}

interface Clients {
  readonly agentCore: BedrockAgentCoreControlClient;
  readonly apigateway: APIGatewayClient;
  readonly ec2: EC2Client;
  readonly iam: IAMClient;
  readonly lambda: LambdaClient;
  readonly partition: string;
  readonly region: string;
  readonly accountId: string;
}

interface Statement {
  Sid?: string;
  Effect?: string;
  Principal?: unknown;
  NotPrincipal?: unknown;
  Action?: string | string[];
  NotAction?: unknown;
  Resource?: string | string[];
  NotResource?: unknown;
  Condition?: Record<string, Record<string, string | string[]>>;
}

const compliant = (annotation: string): Result => ({ compliance: 'COMPLIANT', annotation });
const nonCompliant = (annotation: string): Result => ({ compliance: 'NON_COMPLIANT', annotation });
const list = <T>(value: T | T[] | undefined): T[] => (value === undefined ? [] : Array.isArray(value) ? value : [value]);
const glob = (pattern: string, flags = '') =>
  new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, flags);
/** Role path and name, e.g. "aws-reserved/sso.amazonaws.com/AWSReservedSSO_Deployer_abc". */
const rolePath = (roleArn: string) => roleArn.slice(roleArn.indexOf(':role/') + ':role/'.length);
const roleName = (roleArn: string) => roleArn.slice(roleArn.lastIndexOf('/') + 1);
const ifFound = <T>(promise: Promise<T>): Promise<T | undefined> =>
  promise.catch((e: Error) => {
    if (e.name === 'ResourceNotFoundException' || e.name === 'NotFoundException') return undefined;
    throw e;
  });

const PRINCIPAL_ARN_EXCEPTIONS = ['ArnNotEquals', 'ArnNotLike', 'StringNotEquals', 'StringNotLike'];

/** Values of the statement's only condition when it is a negated match on aws:PrincipalArn. */
function principalArnExceptions(condition: Statement['Condition']): string[] {
  const operators = Object.entries(condition ?? {});
  if (operators.length !== 1) return [];
  const [[operator, keys]] = operators;
  const entries = Object.entries(keys);
  if (!PRINCIPAL_ARN_EXCEPTIONS.includes(operator) || entries.length !== 1) return [];
  const [[key, values]] = entries;
  return key.toLowerCase() === 'aws:principalarn' ? list(values) : [];
}

/** AC-03: one Deny covers every caller and every invoke action on the Runtime, except only gateway roles. */
export function gatewayOnlyPolicy(document: { Statement?: Statement | Statement[] }, runtimeArn: string, gatewayRoleArns: ReadonlySet<string>): Result {
  const deny = list(document.Statement).find((s) => {
    if (s.Effect !== 'Deny' || s.NotPrincipal || s.NotAction || s.NotResource) return false;
    const everyone = s.Principal === '*' || list((s.Principal as { AWS?: string | string[] } | undefined)?.AWS).includes('*');
    const actions = list(s.Action).map((a) => glob(a, 'i'));
    const exceptions = principalArnExceptions(s.Condition);
    return (
      everyone &&
      RUNTIME_INVOKE_ACTIONS.every((action) => actions.some((a) => a.test(action))) &&
      list(s.Resource).some((r) => glob(r).test(runtimeArn)) &&
      exceptions.length > 0 &&
      exceptions.every((arn) => gatewayRoleArns.has(arn))
    );
  });
  return deny
    ? compliant(`Only gateway roles may invoke: ${principalArnExceptions(deny.Condition).map(roleName).join(', ')}.`)
    : nonCompliant('The resource policy has no Deny for every caller on every invoke action except gateway roles.');
}

/** AC-06: routes to an internet, egress-only internet or NAT gateway from each subnet's route table (explicit, else main). */
export function internetRoutes(subnets: Subnet[], routeTables: RouteTable[]): string[] {
  return subnets.flatMap((subnet) => {
    const table =
      routeTables.find((t) => t.Associations?.some((a) => a.SubnetId === subnet.SubnetId)) ??
      routeTables.find((t) => t.VpcId === subnet.VpcId && t.Associations?.some((a) => a.Main));
    return (table?.Routes ?? [])
      .filter((r) => r.State !== 'blackhole' && (r.GatewayId?.startsWith('igw-') || r.NatGatewayId || r.EgressOnlyInternetGatewayId))
      .map((r) => {
        const destination = r.DestinationCidrBlock ?? r.DestinationIpv6CidrBlock ?? r.DestinationPrefixListId;
        return `${subnet.SubnetId} ${destination} -> ${r.NatGatewayId ?? r.EgressOnlyInternetGatewayId ?? r.GatewayId}`;
      });
  });
}

/** AC-03: roles that can invoke a tool, other than its gateway's role, split into platform/administrator roles and others. */
export function otherInvokers(roleArns: string[], gatewayRoleArn: string | undefined, platformRolePatterns: string[]) {
  const platform = platformRolePatterns.map((p) => glob(p));
  const others = roleArns.filter((arn) => arn !== gatewayRoleArn);
  const isPlatform = (arn: string) => platform.some((p) => p.test(rolePath(arn)));
  return { platform: others.filter(isPlatform), workload: others.filter((arn) => !isPlatform(arn)) };
}

/** AC-03: API Gateway REST methods matched by a target's filters whose `authorizationType` is not `AWS_IAM`. */
export function unprotectedApiMethods(resources: ApiResource[], filters: ApiGatewayToolFilter[]): string[] {
  const matchesPath = (resourcePath: string, filterPath: string) =>
    filterPath.endsWith('/*')
      ? resourcePath === filterPath.slice(0, -2) || resourcePath.startsWith(filterPath.slice(0, -1))
      : resourcePath === filterPath;
  const bad: string[] = [];
  for (const res of resources) {
    const path = res.path ?? '/';
    for (const [method, config] of Object.entries(res.resourceMethods ?? {})) {
      if (method === 'OPTIONS') continue;
      const exposed = filters.some(
        (f) => f.filterPath && matchesPath(path, f.filterPath) && (f.methods ?? []).some((m) => m === method || String(m) === '*'),
      );
      if (exposed && config.authorizationType !== 'AWS_IAM') {
        bad.push(`${method} ${path} (${config.authorizationType ?? 'NONE'})`);
      }
    }
  }
  return bad;
}

/** Normalizes API Gateway's `GetRestApi.policy` (which AWS may return with backslash-escaped quotes) into a JSON policy object. */
export function parseRestApiPolicy(raw?: string): { Statement?: Statement | Statement[] } | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === 'string' ? JSON.parse(parsed) : parsed;
  } catch {
    return JSON.parse(raw.replace(/\\"/g, '"'));
  }
}

async function runtimeEgress({ agentCore, ec2 }: Clients, resourceId: string, resourceType = 'AWS::BedrockAgentCore::Runtime'): Promise<Result> {
  const id = resourceId.split('/').pop()!;
  let networkMode: string | undefined;
  let subnetIds: string[] = [];
  if (resourceType === 'AWS::BedrockAgentCore::CodeInterpreterCustom') {
    const { networkConfiguration: n } = await agentCore.send(new GetCodeInterpreterCommand({ codeInterpreterId: id }));
    networkMode = n?.networkMode;
    subnetIds = n?.vpcConfig?.subnets ?? [];
  } else if (resourceType === 'AWS::BedrockAgentCore::BrowserCustom') {
    const { networkConfiguration: n } = await agentCore.send(new GetBrowserCommand({ browserId: id }));
    networkMode = n?.networkMode;
    subnetIds = n?.vpcConfig?.subnets ?? [];
  } else {
    const { networkConfiguration: n } = await agentCore.send(new GetAgentRuntimeCommand({ agentRuntimeId: id }));
    networkMode = n?.networkMode;
    subnetIds = n?.networkModeConfig?.subnets ?? [];
  }
  if (networkMode !== 'VPC') return nonCompliant(`Network mode is ${networkMode ?? 'not set'}, not VPC.`);
  // DescribeSubnets without ids lists every subnet.
  if (subnetIds.length === 0) return nonCompliant('VPC mode without subnets.');
  const { Subnets: subnets = [] } = await ec2.send(new DescribeSubnetsCommand({ SubnetIds: subnetIds }));
  const routeTables: RouteTable[] = [];
  const vpcIds = [...new Set(subnets.map((s) => s.VpcId!))];
  for await (const page of paginateDescribeRouteTables({ client: ec2 }, { Filters: [{ Name: 'vpc-id', Values: vpcIds }] })) {
    routeTables.push(...(page.RouteTables ?? []));
  }
  const routes = internetRoutes(subnets, routeTables);
  return routes.length
    ? nonCompliant(`Internet or NAT routes: ${routes.join('; ')}.`)
    : compliant(`No internet or NAT route from ${subnetIds.join(', ')}.`);
}

async function runtimeGatewayOnly({ agentCore }: Clients, runtimeId: string): Promise<Result> {
  const { agentRuntimeArn } = await agentCore.send(new GetAgentRuntimeCommand({ agentRuntimeId: runtimeId }));
  const response = await ifFound(agentCore.send(new GetResourcePolicyCommand({ resourceArn: agentRuntimeArn })));
  if (!response?.policy) return nonCompliant('No resource policy.');
  const gatewayRoleArns = new Set<string>();
  for await (const page of paginateListGateways({ client: agentCore }, {})) {
    for (const { gatewayId } of page.items ?? []) {
      const { roleArn } = await agentCore.send(new GetGatewayCommand({ gatewayIdentifier: gatewayId }));
      if (roleArn) gatewayRoleArns.add(roleArn);
    }
  }
  return gatewayOnlyPolicy(JSON.parse(response.policy), agentRuntimeArn!, gatewayRoleArns);
}

async function listAccountRoleArns(iam: IAMClient): Promise<string[]> {
  const roleArns: string[] = [];
  for await (const page of paginateListRoles({ client: iam }, {})) {
    roleArns.push(...(page.Roles ?? []).filter((r) => !r.Path?.startsWith('/aws-service-role/')).map((r) => r.Arn!));
  }
  return roleArns;
}

async function toolInvokers(clients: Clients, targetResourceId: string): Promise<Result> {
  const { agentCore, apigateway, iam, lambda, partition, region, accountId } = clients;
  const [gatewayIdentifier, targetId] = targetResourceId.split('|');
  const target = await agentCore.send(new GetGatewayTargetCommand({ gatewayIdentifier, targetId }));
  const { roleArn: gatewayRoleArn } = await agentCore.send(new GetGatewayCommand({ gatewayIdentifier }));
  const patterns: string[] = JSON.parse(process.env.PLATFORM_ROLE_PATTERNS!);

  const functionArn = target.targetConfiguration?.mcp?.lambda?.lambdaArn;
  if (functionArn) {
    const policy = await ifFound(lambda.send(new GetPolicyCommand({ FunctionName: functionArn })));
    const statements = policy?.Policy ? list<Statement>(JSON.parse(policy.Policy).Statement) : [];
    const roleArns = await listAccountRoleArns(iam);
    const invokers: string[] = [];
    // One at a time: Config evaluates several targets at once and IAM throttles simulations.
    for (const PolicySourceArn of roleArns) {
      const r = await iam.send(
        new SimulatePrincipalPolicyCommand({ PolicySourceArn, ActionNames: ['lambda:InvokeFunction'], ResourceArns: [functionArn] }),
      );
      if (r.EvaluationResults?.[0]?.EvalDecision === 'allowed') invokers.push(PolicySourceArn);
    }
    const { platform, workload } = otherInvokers(invokers, gatewayRoleArn, patterns);
    const findings = [
      ...(statements.length ? [`Resource policy statements: ${statements.map((s) => s.Sid ?? '(no Sid)').join(', ')}.`] : []),
      ...(workload.length ? [`Other roles can invoke: ${workload.map(roleName).join(', ')}.`] : []),
    ];
    const platformNote = platform.length ? ` Platform/admin roles: ${platform.map(roleName).join(', ')}.` : '';
    return findings.length
      ? nonCompliant(`${findings.join(' ')}${platformNote}`)
      : compliant(`Only the gateway role invokes ${roleName(functionArn)}.${platformNote}`);
  }

  const apiGw = target.targetConfiguration?.mcp?.apiGateway;
  if (apiGw?.restApiId && apiGw.stage) {
    const restApi = await ifFound(apigateway.send(new GetRestApiCommand({ restApiId: apiGw.restApiId })));
    if (!restApi) return { compliance: 'NOT_APPLICABLE', annotation: 'REST API no longer exists.' };
    const resources: ApiResource[] = [];
    for await (const page of paginateGetResources({ client: apigateway }, { restApiId: apiGw.restApiId, embed: ['methods'] })) {
      resources.push(...(page.items ?? []));
    }
    const filters = apiGw.apiGatewayToolConfiguration?.toolFilters ?? [];
    const unauth = unprotectedApiMethods(resources, filters);
    const policyDoc = parseRestApiPolicy(restApi.policy);
    const resourcePolicyJson = policyDoc ? JSON.stringify(policyDoc) : undefined;
    const wildcardAllow = list(policyDoc?.Statement).some(
      (s) => s.Effect === 'Allow' && (s.Principal === '*' || list((s.Principal as { AWS?: string | string[] } | undefined)?.AWS).includes('*')),
    );

    const executeArn = `arn:${partition}:execute-api:${region}:${accountId}:${apiGw.restApiId}/${apiGw.stage}/*/*`;
    const roleArns = await listAccountRoleArns(iam);
    const invokers: string[] = [];
    for (const PolicySourceArn of roleArns) {
      const r = await iam.send(
        new SimulatePrincipalPolicyCommand({
          PolicySourceArn,
          ActionNames: ['execute-api:Invoke'],
          ResourceArns: [executeArn],
          ...(resourcePolicyJson ? { ResourcePolicy: resourcePolicyJson } : {}),
        }),
      );
      if (r.EvaluationResults?.[0]?.EvalDecision === 'allowed') invokers.push(PolicySourceArn);
    }
    const { platform, workload } = otherInvokers(invokers, gatewayRoleArn, patterns);
    const findings = [
      ...(unauth.length ? [`Methods without AWS_IAM auth: ${unauth.join(', ')}.`] : []),
      ...(wildcardAllow ? ['REST API resource policy allows Principal * without scoping to the gateway role.'] : []),
      ...(workload.length ? [`Other roles can invoke: ${workload.map(roleName).join(', ')}.`] : []),
    ];
    const platformNote = platform.length ? ` Platform/admin roles: ${platform.map(roleName).join(', ')}.` : '';
    return findings.length
      ? nonCompliant(`${findings.join(' ')}${platformNote}`)
      : compliant(`Only the gateway role invokes REST API ${apiGw.restApiId}/${apiGw.stage}.${platformNote}`);
  }

  return { compliance: 'NOT_APPLICABLE', annotation: 'Target is neither a Lambda nor an API Gateway REST API.' };
}

/** Keyed by the rule's "check" input parameter. */
export const CHECKS: Record<string, (clients: Clients, resourceId: string, resourceType?: string) => Promise<Result>> = {
  'runtime-egress': runtimeEgress,
  'runtime-gateway-only': runtimeGatewayOnly,
  'tool-invokers': toolInvokers,
};

interface ConfigRuleEvent {
  readonly invokingEvent: string;
  readonly ruleParameters?: string;
  readonly resultToken: string;
  readonly eventLeftScope?: boolean;
  readonly accountId: string;
}

interface ConfigurationItem {
  readonly resourceType: string;
  readonly resourceId: string;
  readonly awsRegion: string;
  readonly configurationItemStatus: string;
  readonly configurationItemCaptureTime: string;
}

const sts = new STSClient({});

export const handler = async (event: ConfigRuleEvent, context: { invokedFunctionArn: string }) => {
  const invoking = JSON.parse(event.invokingEvent);
  // Oversized notifications carry only the summary; the checks read the live resource either way.
  const item: ConfigurationItem | undefined = invoking.configurationItem ?? invoking.configurationItemSummary;
  // Scheduled notifications have no item; these rules evaluate change notifications only.
  if (!item) return;
  const { check } = JSON.parse(event.ruleParameters ?? '{}');
  const evaluate = CHECKS[check];
  if (!evaluate) throw new Error(`Unknown check '${check}'`);

  const partition = context.invokedFunctionArn.split(':')[1];
  const { Credentials: c } = await sts.send(
    new AssumeRoleCommand({
      RoleArn: `arn:${partition}:iam::${event.accountId}:role/${process.env.EVALUATOR_ROLE_NAME}`,
      RoleSessionName: check,
    }),
  );
  const options = {
    region: item.awsRegion,
    retryMode: 'adaptive',
    maxAttempts: 10,
    credentials: { accessKeyId: c!.AccessKeyId!, secretAccessKey: c!.SecretAccessKey!, sessionToken: c!.SessionToken! },
  };
  const clients: Clients = {
    agentCore: new BedrockAgentCoreControlClient(options),
    apigateway: new APIGatewayClient(options),
    ec2: new EC2Client(options),
    iam: new IAMClient(options),
    lambda: new LambdaClient(options),
    partition,
    region: item.awsRegion,
    accountId: event.accountId,
  };

  const deleted = ['ResourceDeleted', 'ResourceDeletedNotRecorded'].includes(item.configurationItemStatus);
  const result: Result =
    event.eventLeftScope || deleted
      ? { compliance: 'NOT_APPLICABLE', annotation: 'Deleted or out of scope.' }
      : ((await ifFound(evaluate(clients, item.resourceId, item.resourceType))) ?? {
          compliance: 'NOT_APPLICABLE',
          annotation: 'No longer exists.',
        });
  console.log(JSON.stringify({ check, accountId: event.accountId, resourceId: item.resourceId, ...result }));

  await new ConfigServiceClient(options).send(
    new PutEvaluationsCommand({
      ResultToken: event.resultToken,
      Evaluations: [
        {
          ComplianceResourceType: item.resourceType,
          ComplianceResourceId: item.resourceId,
          ComplianceType: result.compliance,
          Annotation: result.annotation.length > 256 ? `${result.annotation.slice(0, 253)}...` : result.annotation,
          OrderingTimestamp: new Date(item.configurationItemCaptureTime),
        },
      ],
    }),
  );
};
