import {
  ConfigServiceClient,
  DescribeConfigRuleEvaluationStatusCommand,
  StartConfigRulesEvaluationCommand,
  paginateDescribeConfigRules,
  paginateGetComplianceDetailsByConfigRule,
  paginateListDiscoveredResources,
  type ConfigRule,
  type EvaluationResult,
  type ResourceType,
} from '@aws-sdk/client-config-service';
import { OrganizationsClient, paginateListAccounts } from '@aws-sdk/client-organizations';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import { AGENTCORE_RESOURCE_TYPES, AGENTCORE_RULE_PREFIX, agentCoreAccountNames, agentCoreConfig } from '../config/agentcore';
import { landingZoneConfig } from '../config/landing-zone';

// `npm run scan:agentcore`: runs the AgentCore organization rules in every enabled account and prints the
// non-compliant resources. Needs management credentials (lz-admin) that can assume OrganizationAccountAccessRole.

const region = landingZoneConfig.homeRegion;
const TIMEOUT_MS = 5 * 60_000;
const POLL_MS = 10_000;

const shortType = (type: string) => type.replace('AWS::BedrockAgentCore::', '');
/** `OrgConfigRule-lz-agentcore-ac01-jwt-callers-abcd1234` -> `lz-agentcore-ac01-jwt-callers`. */
const ruleName = (memberRuleName: string) => memberRuleName.replace(/^OrgConfigRule-/, '').replace(/-[a-z0-9]+$/, '');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function memberConfigClient(accountId: string): Promise<ConfigServiceClient> {
  const { Credentials: c } = await new STSClient({ region }).send(
    new AssumeRoleCommand({
      RoleArn: `arn:aws:iam::${accountId}:role/OrganizationAccountAccessRole`,
      RoleSessionName: 'lz-scan-agentcore',
    }),
  );
  return new ConfigServiceClient({
    region,
    credentials: { accessKeyId: c!.AccessKeyId!, secretAccessKey: c!.SecretAccessKey!, sessionToken: c!.SessionToken! },
  });
}

async function results(client: ConfigServiceClient, rule: ConfigRule): Promise<EvaluationResult[]> {
  const all: EvaluationResult[] = [];
  const pages = paginateGetComplianceDetailsByConfigRule(
    { client },
    { ConfigRuleName: rule.ConfigRuleName, ComplianceTypes: ['COMPLIANT', 'NON_COMPLIANT', 'NOT_APPLICABLE'] },
  );
  for await (const page of pages) all.push(...(page.EvaluationResults ?? []));
  return all;
}

/** Returns the report lines and whether every rule finished without errors. */
async function scan(accountName: string, accountId: string): Promise<{ lines: string[]; ok: boolean }> {
  const client = await memberConfigClient(accountId);

  // The counts API returns 0 for the AgentCore types; list them instead.
  const inventory = new Map<string, string[]>();
  for (const resourceType of AGENTCORE_RESOURCE_TYPES) {
    const ids: string[] = [];
    for await (const page of paginateListDiscoveredResources({ client }, { resourceType: resourceType as ResourceType })) {
      ids.push(...(page.resourceIdentifiers ?? []).map((r) => r.resourceId!));
    }
    inventory.set(resourceType, ids);
  }
  const counts = [...inventory].map(([type, ids]) => `${ids.length} ${shortType(type)}`).join(', ');
  const lines = [`${accountName} (${accountId}): ${counts}`];

  const rules: ConfigRule[] = [];
  for await (const page of paginateDescribeConfigRules({ client }, {})) {
    rules.push(...(page.ConfigRules ?? []).filter((r) => r.ConfigRuleName!.startsWith(`OrgConfigRule-${AGENTCORE_RULE_PREFIX}`)));
  }
  if (rules.length === 0) return { lines: [...lines, '  no AgentCore organization rules'], ok: false };

  // Margin for clock skew between this machine and Config's timestamps.
  const started = new Date(Date.now() - 5_000);
  // StartConfigRulesEvaluation allows at most one call per minute per rule.
  for (let attempt = 1; ; attempt++) {
    try {
      await client.send(new StartConfigRulesEvaluationCommand({ ConfigRuleNames: rules.map((r) => r.ConfigRuleName!) }));
      break;
    } catch (error: any) {
      if (error.name !== 'LimitExceededException' || attempt === 6) throw error;
      await sleep(15_000);
    }
  }

  // Config stores no NOT_APPLICABLE results, so a rule counts as done once it records any evaluation after the start.
  const inScope = (rule: ConfigRule) => (rule.Scope?.ComplianceResourceTypes ?? []).flatMap((type) => inventory.get(type) ?? []);
  let pending = rules.filter((r) => inScope(r).length > 0);
  const failed = new Map<string, string>();
  const deadline = Date.now() + TIMEOUT_MS;
  while (pending.length > 0 && Date.now() < deadline) {
    await sleep(POLL_MS);
    const { ConfigRulesEvaluationStatus: statuses = [] } = await client.send(
      new DescribeConfigRuleEvaluationStatusCommand({ ConfigRuleNames: pending.map((r) => r.ConfigRuleName!) }),
    );
    const stillPending: ConfigRule[] = [];
    for (const rule of pending) {
      const status = statuses.find((s) => s.ConfigRuleName === rule.ConfigRuleName);
      const after = (time?: Date) => time !== undefined && time >= started;
      if (after(status?.LastFailedInvocationTime) || after(status?.LastFailedEvaluationTime)) {
        failed.set(rule.ConfigRuleName!, `${status?.LastErrorCode}: ${status?.LastErrorMessage}`);
      } else if (!after(status?.LastSuccessfulEvaluationTime)) {
        stillPending.push(rule);
      }
    }
    pending = stillPending;
  }

  const findings: string[] = [];
  for (const rule of rules) {
    const name = ruleName(rule.ConfigRuleName!);
    const all = await results(client, rule);
    const count = (type: string) => all.filter((r) => r.ComplianceType === type).length;
    const state = failed.has(rule.ConfigRuleName!)
      ? `FAILED ${failed.get(rule.ConfigRuleName!)}`
      : pending.includes(rule)
        ? 'TIMED OUT (results may be stale)'
        : `${count('COMPLIANT')} compliant, ${count('NON_COMPLIANT')} non-compliant`;
    lines.push(`  ${name}: ${state}`);
    for (const r of all.filter((r) => r.ComplianceType === 'NON_COMPLIANT')) {
      const q = r.EvaluationResultIdentifier!.EvaluationResultQualifier!;
      findings.push(`  NON_COMPLIANT ${name} ${shortType(q.ResourceType!)} ${q.ResourceId}${r.Annotation ? `: ${r.Annotation}` : ''}`);
    }
  }
  return { lines: [...lines, ...findings], ok: failed.size === 0 && pending.length === 0 };
}

async function main() {
  const ids = new Map<string, string>();
  for await (const page of paginateListAccounts({ client: new OrganizationsClient({ region }) }, {})) {
    for (const account of page.Accounts ?? []) ids.set(account.Name!, account.Id!);
  }
  const names = agentCoreAccountNames(agentCoreConfig);
  console.log(`Evaluating ${names.join(', ')} ...`);
  const reports = await Promise.all(
    names.map((name) => {
      const id = ids.get(name);
      if (!id) throw new Error(`No account named ${name}`);
      return scan(name, id);
    }),
  );
  for (const { lines } of reports) console.log(lines.join('\n'));
  if (reports.some((r) => !r.ok)) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
