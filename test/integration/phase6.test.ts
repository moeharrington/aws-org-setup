import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { AccessAnalyzerClient, paginateValidatePolicy, type ValidatePolicyFinding } from '@aws-sdk/client-accessanalyzer';
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { CloudWatchClient, DescribeAlarmHistoryCommand, DescribeAlarmsCommand } from '@aws-sdk/client-cloudwatch';
import {
  CreateRoleCommand,
  DeleteRoleCommand,
  IAMClient,
  SimulateCustomPolicyCommand,
  SimulatePrincipalPolicyCommand,
  paginateListRoles,
  type ContextEntry,
  type Role,
} from '@aws-sdk/client-iam';
import {
  DescribePolicyCommand,
  ListParentsCommand,
  ListRootsCommand,
  OrganizationsClient,
  paginateListAccounts,
  paginateListOrganizationalUnitsForParent,
  paginateListPolicies,
  paginateListTargetsForPolicy,
} from '@aws-sdk/client-organizations';
import { AddTagsToResourceCommand, RemoveTagsFromResourceCommand, SSMClient } from '@aws-sdk/client-ssm';
import {
  CDK_QUALIFIER,
  CICD_ONLY_ENVIRONMENTS,
  CICD_ONLY_SCP_NAME,
  WORKLOAD_BOUNDARY_NAME,
  WORKLOAD_GUARDRAILS_SCP_NAME,
  landingZoneConfig as config,
  memberAccounts,
  workloadBaselineStackSetName,
} from '../../config/landing-zone';
import { ORGANIZATION_ACCESS_ROLE_NAME } from '../../lib/accounts-stack';
import { CICD_ONLY_POLICY, PLATFORM_PRINCIPALS, WORKLOAD_GUARDRAILS_POLICY } from '../../lib/service-control-policies-stack';
import { assumeRole, errorName, ssoRoleCredentials, type Credentials } from './helpers';

const region = config.homeRegion;
const team = 'team-a';
const teamAccounts = memberAccounts(config).filter((a) => a.team === team);
const isCicdOnly = (env: string) => (CICD_ONLY_ENVIRONMENTS as readonly string[]).includes(env);

const organizations = new OrganizationsClient({ region });
const SSO_PATH = '/aws-reserved/sso.amazonaws.com/';

const cdkRole = (a: string, kind: string) => `arn:aws:iam::${a}:role/cdk-${CDK_QUALIFIER}-${kind}-role-${a}-${region}`;
const boundaryArn = (a: string) => `arn:aws:iam::${a}:policy/${WORKLOAD_BOUNDARY_NAME}`;
const appRole = (a: string) => `arn:aws:iam::${a}:role/app-role`;
const versionParameter = (a: string) => `arn:aws:ssm:${region}:${a}:parameter/cdk-bootstrap/${CDK_QUALIFIER}/version`;
const assetsBucket = (a: string) => `arn:aws:s3:::cdk-${CDK_QUALIFIER}-assets-${a}-${region}`;
const assetsRepository = (a: string) => `arn:aws:ecr:${region}:${a}:repository/cdk-${CDK_QUALIFIER}-container-assets-${a}-${region}`;
const bootstrapStack = (a: string) =>
  `arn:aws:cloudformation:${region}:${a}:stack/StackSet-${workloadBaselineStackSetName(team)}-0123abcd/0123abcd-0000-0000-0000-000000000000`;

/** Who makes the request. */
type Who = 'Viewer' | 'Deployer' | 'DevPowerUser' | 'cfnExec' | 'deployRole' | 'admin' | 'stacksetsExec' | 'root';
const SSO_PERMISSION_SETS = ['Viewer', 'Deployer', 'DevPowerUser'] as const;

/** Synthetic principal ARNs for the offline simulation; the deployed simulation uses the real roles. */
const syntheticPrincipal: Record<Who, (a: string) => string> = {
  Viewer: (a) => `arn:aws:iam::${a}:role${SSO_PATH}AWSReservedSSO_Viewer_0123456789abcdef`,
  Deployer: (a) => `arn:aws:iam::${a}:role${SSO_PATH}AWSReservedSSO_Deployer_0123456789abcdef`,
  DevPowerUser: (a) => `arn:aws:iam::${a}:role${SSO_PATH}AWSReservedSSO_DevPowerUser_0123456789abcdef`,
  cfnExec: (a) => cdkRole(a, 'cfn-exec'),
  deployRole: (a) => cdkRole(a, 'deploy'),
  admin: (a) => `arn:aws:iam::${a}:role/${ORGANIZATION_ACCESS_ROLE_NAME}`,
  stacksetsExec: (a) => `arn:aws:iam::${a}:role/stacksets-exec-0123456789abcdef0123456789abcdef`,
  root: (a) => `arn:aws:iam::${a}:root`,
};

/** Finds the real role of each kind in an account (root is not a role and is only simulated offline). */
const realPrincipal: Record<Exclude<Who, 'root'>, (r: Role) => boolean> = {
  Viewer: (r) => r.Path === SSO_PATH && r.RoleName!.startsWith('AWSReservedSSO_Viewer_'),
  Deployer: (r) => r.Path === SSO_PATH && r.RoleName!.startsWith('AWSReservedSSO_Deployer_'),
  DevPowerUser: (r) => r.Path === SSO_PATH && r.RoleName!.startsWith('AWSReservedSSO_DevPowerUser_'),
  cfnExec: (r) => r.RoleName!.startsWith(`cdk-${CDK_QUALIFIER}-cfn-exec-role-`),
  deployRole: (r) => r.RoleName!.startsWith(`cdk-${CDK_QUALIFIER}-deploy-role-`),
  admin: (r) => r.RoleName === ORGANIZATION_ACCESS_ROLE_NAME,
  stacksetsExec: (r) => r.RoleName!.startsWith('stacksets-exec-'),
};

/** Where the SCPs must deny the request: in every workload account, in none, or only in the CI/CD-only accounts. */
type DeniedIn = 'all' | 'none' | 'cicd';
type ScpCase = {
  who: Who;
  name: string;
  action: string;
  resource: (a: string) => string;
  boundary?: (a: string) => string;
  deniedIn: DeniedIn;
};

const scpCases: ScpCase[] = [
  // Humans in CI/CD-only accounts: read and operate pipelines, nothing else.
  { who: 'Deployer', name: 'assume its account’s CDK deploy role', action: 'sts:AssumeRole', resource: (a) => cdkRole(a, 'deploy'), deniedIn: 'cicd' },
  { who: 'Deployer', name: 'create a role with the boundary', action: 'iam:CreateRole', resource: appRole, boundary: boundaryArn, deniedIn: 'cicd' },
  {
    who: 'Deployer',
    name: 'approve a pipeline stage',
    action: 'codepipeline:PutApprovalResult',
    resource: (a) => `arn:aws:codepipeline:${region}:${a}:app-pipeline/Approve/Approve`,
    deniedIn: 'none',
  },
  {
    who: 'Deployer',
    name: 'start a pipeline',
    action: 'codepipeline:StartPipelineExecution',
    resource: (a) => `arn:aws:codepipeline:${region}:${a}:app-pipeline`,
    deniedIn: 'none',
  },
  { who: 'Deployer', name: 'push code', action: 'codecommit:GitPush', resource: (a) => `arn:aws:codecommit:${region}:${a}:app`, deniedIn: 'none' },
  {
    who: 'Deployer',
    name: 'read stacks',
    action: 'cloudformation:DescribeStacks',
    resource: (a) => `arn:aws:cloudformation:${region}:${a}:stack/app/*`,
    deniedIn: 'none',
  },
  {
    who: 'Viewer',
    name: 'read stacks',
    action: 'cloudformation:DescribeStacks',
    resource: (a) => `arn:aws:cloudformation:${region}:${a}:stack/app/*`,
    deniedIn: 'none',
  },
  {
    who: 'Viewer',
    name: 'read logs',
    action: 'logs:GetLogEvents',
    resource: (a) => `arn:aws:logs:${region}:${a}:log-group:/aws/lambda/app:log-stream:x`,
    deniedIn: 'none',
  },
  // Any other Identity Center role is locked out of CI/CD-only accounts, even if someone assigns it there.
  {
    who: 'DevPowerUser',
    name: 'create a Lambda function',
    action: 'lambda:CreateFunction',
    resource: (a) => `arn:aws:lambda:${region}:${a}:function:app`,
    deniedIn: 'cicd',
  },
  { who: 'DevPowerUser', name: 'create a role with the boundary', action: 'iam:CreateRole', resource: appRole, boundary: boundaryArn, deniedIn: 'cicd' },
  { who: 'DevPowerUser', name: 'create a role without the boundary', action: 'iam:CreateRole', resource: appRole, deniedIn: 'all' },
  {
    who: 'DevPowerUser',
    name: 'create a role with a platform name (look-alike exemption)',
    action: 'iam:CreateRole',
    resource: (a) => `arn:aws:iam::${a}:role/stacksets-exec-lz-probe`,
    boundary: boundaryArn,
    deniedIn: 'all',
  },
  {
    who: 'DevPowerUser',
    name: 'create a role under a platform-looking path (look-alike exemption)',
    action: 'iam:CreateRole',
    resource: (a) => `arn:aws:iam::${a}:role/stacksets-exec-x/app`,
    boundary: boundaryArn,
    deniedIn: 'all',
  },
  { who: 'DevPowerUser', name: 'overwrite the CDK bootstrap version', action: 'ssm:PutParameter', resource: versionParameter, deniedIn: 'all' },
  { who: 'DevPowerUser', name: 'leave the organization', action: 'organizations:LeaveOrganization', resource: () => '*', deniedIn: 'all' },
  // CloudFormation execution role (what workload CDK deploys run as): app resources yes, platform no.
  { who: 'cfnExec', name: 'create a role with the boundary', action: 'iam:CreateRole', resource: appRole, boundary: boundaryArn, deniedIn: 'none' },
  { who: 'cfnExec', name: 'create a role without the boundary', action: 'iam:CreateRole', resource: appRole, deniedIn: 'all' },
  {
    who: 'cfnExec',
    name: 'create a Lambda function',
    action: 'lambda:CreateFunction',
    resource: (a) => `arn:aws:lambda:${region}:${a}:function:app`,
    deniedIn: 'none',
  },
  { who: 'cfnExec', name: 'read a CDK asset', action: 's3:GetObject', resource: (a) => `${assetsBucket(a)}/asset.zip`, deniedIn: 'none' },
  { who: 'cfnExec', name: 'overwrite the CDK bootstrap version', action: 'ssm:PutParameter', resource: versionParameter, deniedIn: 'all' },
  { who: 'cfnExec', name: 'change the assets bucket policy', action: 's3:PutBucketPolicy', resource: assetsBucket, deniedIn: 'all' },
  { who: 'cfnExec', name: 'delete the assets repository', action: 'ecr:DeleteRepository', resource: assetsRepository, deniedIn: 'all' },
  { who: 'cfnExec', name: 'delete the CDK bootstrap stack', action: 'cloudformation:DeleteStack', resource: bootstrapStack, deniedIn: 'all' },
  {
    who: 'cfnExec',
    name: 'change OrganizationAccountAccessRole trust',
    action: 'iam:UpdateAssumeRolePolicy',
    resource: (a) => `arn:aws:iam::${a}:role/${ORGANIZATION_ACCESS_ROLE_NAME}`,
    deniedIn: 'all',
  },
  { who: 'cfnExec', name: 'edit the boundary policy', action: 'iam:CreatePolicyVersion', resource: boundaryArn, deniedIn: 'all' },
  { who: 'cfnExec', name: 'create an IAM user', action: 'iam:CreateUser', resource: (a) => `arn:aws:iam::${a}:user/someone`, deniedIn: 'all' },
  { who: 'cfnExec', name: 'leave the organization', action: 'organizations:LeaveOrganization', resource: () => '*', deniedIn: 'all' },
  // CDK deploy and publishing path keeps working.
  { who: 'deployRole', name: 'pass the CloudFormation execution role', action: 'iam:PassRole', resource: (a) => cdkRole(a, 'cfn-exec'), deniedIn: 'none' },
  { who: 'deployRole', name: 'read the CDK bootstrap version', action: 'ssm:GetParameter', resource: versionParameter, deniedIn: 'none' },
  { who: 'deployRole', name: 'upload a CDK asset', action: 's3:PutObject', resource: (a) => `${assetsBucket(a)}/asset.zip`, deniedIn: 'none' },
  // Platform principals: exempt from everything except leaving the organization.
  { who: 'admin', name: 'leave the organization', action: 'organizations:LeaveOrganization', resource: () => '*', deniedIn: 'all' },
  { who: 'admin', name: 'create a role without the boundary', action: 'iam:CreateRole', resource: appRole, deniedIn: 'none' },
  { who: 'admin', name: 'overwrite the CDK bootstrap version', action: 'ssm:PutParameter', resource: versionParameter, deniedIn: 'none' },
  { who: 'admin', name: 'change CDK deploy role trust', action: 'iam:UpdateAssumeRolePolicy', resource: (a) => cdkRole(a, 'deploy'), deniedIn: 'none' },
  { who: 'admin', name: 'assume its account’s CDK deploy role', action: 'sts:AssumeRole', resource: (a) => cdkRole(a, 'deploy'), deniedIn: 'none' },
  {
    who: 'stacksetsExec',
    name: 'create a CDK bootstrap role without the boundary',
    action: 'iam:CreateRole',
    resource: (a) => cdkRole(a, 'deploy'),
    deniedIn: 'none',
  },
  { who: 'stacksetsExec', name: 'change the CloudFormation execution role', action: 'iam:PutRolePolicy', resource: (a) => cdkRole(a, 'cfn-exec'), deniedIn: 'none' },
  { who: 'stacksetsExec', name: 'update the CDK bootstrap stack', action: 'cloudformation:UpdateStack', resource: bootstrapStack, deniedIn: 'none' },
  { who: 'stacksetsExec', name: 'edit the boundary policy', action: 'iam:CreatePolicyVersion', resource: boundaryArn, deniedIn: 'none' },
  { who: 'stacksetsExec', name: 'overwrite the CDK bootstrap version', action: 'ssm:PutParameter', resource: versionParameter, deniedIn: 'none' },
  // Member root stays the recovery path, but cannot leave the organization either.
  {
    who: 'root',
    name: 'change OrganizationAccountAccessRole trust',
    action: 'iam:UpdateAssumeRolePolicy',
    resource: (a) => `arn:aws:iam::${a}:role/${ORGANIZATION_ACCESS_ROLE_NAME}`,
    deniedIn: 'none',
  },
  { who: 'root', name: 'leave the organization', action: 'organizations:LeaveOrganization', resource: () => '*', deniedIn: 'all' },
];

const deniedInEnv = (c: ScpCase, env: string) => c.deniedIn === 'all' || (c.deniedIn === 'cicd' && isCicdOnly(env));
const label = (c: ScpCase) => {
  const where = { all: 'denied everywhere', none: 'allowed everywhere', cicd: `denied in ${CICD_ONLY_ENVIRONMENTS.join('/')}` }[c.deniedIn];
  return `${c.who}: ${c.name} (${where})`;
};

const context = (principalArn: string, accountId: string, c: ScpCase): ContextEntry[] => [
  { ContextKeyName: 'aws:PrincipalArn', ContextKeyType: 'string', ContextKeyValues: [principalArn] },
  { ContextKeyName: 'aws:PrincipalAccount', ContextKeyType: 'string', ContextKeyValues: [accountId] },
  ...(c.boundary
    ? [{ ContextKeyName: 'iam:PermissionsBoundary', ContextKeyType: 'string' as const, ContextKeyValues: [c.boundary(accountId)] }]
    : []),
];

/** Matches an ARN against an IAM ARN pattern with `*` wildcards. */
const arnLike = (pattern: string, arn: string) =>
  new RegExp(`^${pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`).test(arn);

const ALLOW_ALL = { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: '*', Resource: '*' }] };
/** ~170 policy simulations per run hit the IAM rate limit; adaptive retries pace them. */
const simulatorClient = (credentials?: Credentials) => new IAMClient({ region, credentials, retryMode: 'adaptive', maxAttempts: 10 });

describe('phase 6: service control policies', () => {
  const ids = new Map<string, string>(); // account name -> id
  const admin = new Map<string, Credentials>(); // account name -> OrganizationAccountAccessRole credentials
  const id = (env: string) => ids.get(`${team}-${env}`)!;

  before(async () => {
    for await (const page of paginateListAccounts({ client: organizations }, {})) {
      for (const account of page.Accounts ?? []) ids.set(account.Name!, account.Id!);
    }
    for (const account of teamAccounts) {
      const accountId = ids.get(account.name);
      assert.ok(accountId, `account ${account.name} exists`);
      admin.set(account.name, await assumeRole({ RoleArn: `arn:aws:iam::${accountId}:role/${ORGANIZATION_ACCESS_ROLE_NAME}` }));
    }
  });

  describe('offline: the policy documents in code', () => {
    const iam = simulatorClient();

    for (const [name, policy] of [
      [WORKLOAD_GUARDRAILS_SCP_NAME, WORKLOAD_GUARDRAILS_POLICY],
      [CICD_ONLY_SCP_NAME, CICD_ONLY_POLICY],
    ] as const) {
      test(`IAM Access Analyzer finds no errors or security warnings in ${name}`, async (t) => {
        const findings: ValidatePolicyFinding[] = [];
        const client = new AccessAnalyzerClient({ region });
        for await (const page of paginateValidatePolicy(
          { client },
          { policyDocument: JSON.stringify(policy), policyType: 'SERVICE_CONTROL_POLICY' },
        )) {
          findings.push(...(page.findings ?? []));
        }
        for (const f of findings) t.diagnostic(`${f.findingType} ${f.issueCode}: ${f.findingDetails}`);
        assert.deepEqual(
          findings.filter((f) => f.findingType === 'ERROR' || f.findingType === 'SECURITY_WARNING').map((f) => f.issueCode),
          [],
        );
      });
    }

    for (const c of scpCases) {
      test(`simulated: ${label(c)}`, async () => {
        for (const account of teamAccounts) {
          const accountId = ids.get(account.name)!;
          const policies = [ALLOW_ALL, WORKLOAD_GUARDRAILS_POLICY, ...(isCicdOnly(account.environment) ? [CICD_ONLY_POLICY] : [])];
          const { EvaluationResults } = await iam.send(
            new SimulateCustomPolicyCommand({
              PolicyInputList: policies.map((p) => JSON.stringify(p)),
              ActionNames: [c.action],
              ResourceArns: [c.resource(accountId)],
              ContextEntries: context(syntheticPrincipal[c.who](accountId), accountId, c),
            }),
          );
          const expected = deniedInEnv(c, account.environment) ? 'explicitDeny' : 'allowed';
          assert.equal(EvaluationResults![0].EvalDecision, expected, account.name);
        }
      });
    }
  });

  describe('deployed', () => {
    const policyIds = new Map<string, string>(); // name -> id
    const roles = new Map<string, Role[]>(); // account name -> roles
    const simulators = new Map<string, IAMClient>(); // account name -> IAM client with admin credentials

    before(async () => {
      for await (const page of paginateListPolicies({ client: organizations }, { Filter: 'SERVICE_CONTROL_POLICY' })) {
        for (const p of page.Policies ?? []) policyIds.set(p.Name!, p.Id!);
      }
      for (const account of teamAccounts) {
        const iam = simulatorClient(admin.get(account.name));
        simulators.set(account.name, iam);
        const list: Role[] = [];
        for await (const page of paginateListRoles({ client: iam }, {})) list.push(...page.Roles!);
        roles.set(account.name, list);
      }
    });

    const targets = async (name: string) => {
      const policyId = policyIds.get(name);
      assert.ok(policyId, `SCP ${name} exists`);
      const found: string[] = [];
      for await (const page of paginateListTargetsForPolicy({ client: organizations }, { PolicyId: policyId })) {
        found.push(...page.Targets!.map((t) => t.TargetId!));
      }
      return found.sort();
    };

    test('lz-service-control-policies stack is deployed with termination protection', async () => {
      const cloudformation = new CloudFormationClient({ region });
      const { Stacks } = await cloudformation.send(new DescribeStacksCommand({ StackName: 'lz-service-control-policies' }));
      assert.match(Stacks![0].StackStatus!, /^(CREATE|UPDATE)_COMPLETE$/);
      assert.equal(Stacks![0].EnableTerminationProtection, true);
    });

    test('deployed SCP content equals the code', async () => {
      for (const [name, policy] of [
        [WORKLOAD_GUARDRAILS_SCP_NAME, WORKLOAD_GUARDRAILS_POLICY],
        [CICD_ONLY_SCP_NAME, CICD_ONLY_POLICY],
      ] as const) {
        assert.ok(policyIds.has(name), `SCP ${name} exists`);
        const { Policy } = await organizations.send(new DescribePolicyCommand({ PolicyId: policyIds.get(name) }));
        assert.deepEqual(JSON.parse(Policy!.Content!), policy, name);
      }
    });

    test('guardrails are attached to the Workloads OU only', async () => {
      const { Roots } = await organizations.send(new ListRootsCommand({}));
      let workloadsOu: string | undefined;
      for await (const page of paginateListOrganizationalUnitsForParent({ client: organizations }, { ParentId: Roots![0].Id })) {
        workloadsOu ??= page.OrganizationalUnits!.find((ou) => ou.Name === 'Workloads')?.Id;
      }
      assert.deepEqual(await targets(WORKLOAD_GUARDRAILS_SCP_NAME), [workloadsOu]);
    });

    test(`CI/CD-only is attached to the ${CICD_ONLY_ENVIRONMENTS.join('/')} OUs only (not dev)`, async () => {
      const expected: string[] = [];
      for (const account of teamAccounts.filter((a) => isCicdOnly(a.environment))) {
        const { Parents } = await organizations.send(new ListParentsCommand({ ChildId: ids.get(account.name) }));
        expected.push(Parents![0].Id!);
      }
      assert.deepEqual(await targets(CICD_ONLY_SCP_NAME), expected.sort());
    });

    test('platform principal patterns match the real platform roles and nothing else', () => {
      for (const account of teamAccounts) {
        const all = roles.get(account.name)!;
        const exempt = all.filter((r) => PLATFORM_PRINCIPALS.some((p) => arnLike(p, r.Arn!))).map((r) => r.RoleName!);
        const stacksets = all.filter(realPrincipal.stacksetsExec);
        assert.equal(stacksets.length, 1, `${account.name}: one StackSets execution role`);
        assert.deepEqual(exempt.sort(), [ORGANIZATION_ACCESS_ROLE_NAME, stacksets[0].RoleName!].sort(), account.name);
        for (const name of SSO_PERMISSION_SETS) {
          const sso = all.find(realPrincipal[name]);
          if (sso) assert.ok(arnLike(`arn:aws:iam::*:role${SSO_PATH}AWSReservedSSO_${name}_*`, sso.Arn!), sso.Arn);
        }
      }
    });

    for (const c of scpCases.filter((c) => c.who !== 'root')) {
      test(`simulated on real principals: ${label(c)}`, async () => {
        let simulated = 0;
        for (const account of teamAccounts) {
          const accountId = ids.get(account.name)!;
          const principal = roles.get(account.name)!.find(realPrincipal[c.who as Exclude<Who, 'root'>]);
          if (!principal) continue; // e.g. DevPowerUser exists only in dev
          const { EvaluationResults } = await simulators.get(account.name)!.send(
            new SimulatePrincipalPolicyCommand({
              PolicySourceArn: principal.Arn,
              ActionNames: [c.action],
              ResourceArns: [c.resource(accountId)],
              ContextEntries: context(principal.Arn!, accountId, c),
            }),
          );
          const detail = EvaluationResults![0].OrganizationsDecisionDetail;
          assert.ok(detail, `${account.name}: simulation includes SCPs`);
          assert.equal(detail.AllowedByOrganizations, !deniedInEnv(c, account.environment), account.name);
          simulated++;
        }
        assert.ok(simulated > 0, `a real ${c.who} role exists somewhere`);
      });
    }
  });

  describe('live: real calls with your SSO login', () => {
    const lookAlikeRole = 'stacksets-exec-lz-probe';
    const probeTag = 'lz-phase6-probe';
    const ec2Trust = JSON.stringify({
      Version: '2012-10-17',
      Statement: [{ Effect: 'Allow', Principal: { Service: 'ec2.amazonaws.com' }, Action: 'sts:AssumeRole' }],
    });

    after(async () => {
      // Admin cleanup in case a denial unexpectedly succeeded.
      const credentials = admin.get(`${team}-dev`);
      const ignore = () => undefined;
      await new IAMClient({ region, credentials }).send(new DeleteRoleCommand({ RoleName: lookAlikeRole })).catch(ignore);
      await new SSMClient({ region, credentials })
        .send(new RemoveTagsFromResourceCommand({ ResourceType: 'Parameter', ResourceId: `/cdk-bootstrap/${CDK_QUALIFIER}/version`, TagKeys: [probeTag] }))
        .catch(ignore);
    });

    test('Deployer in dev can still assume the dev CDK deploy role', async () => {
      await assumeRole({ RoleArn: cdkRole(id('dev'), 'deploy') }, ssoRoleCredentials(id('dev'), 'Deployer'));
    });

    test(`Deployer in ${CICD_ONLY_ENVIRONMENTS.join('/')} cannot assume its account’s CDK deploy role`, async () => {
      for (const env of CICD_ONLY_ENVIRONMENTS) {
        const call = () => assumeRole({ RoleArn: cdkRole(id(env), 'deploy') }, ssoRoleCredentials(id(env), 'Deployer'));
        assert.equal(await errorName(call), 'AccessDenied', env);
      }
    });

    test('Deployer in tooling cannot assume the prd CDK deploy role (only pipelines deploy)', async () => {
      const call = () => assumeRole({ RoleArn: cdkRole(id('prd'), 'deploy') }, ssoRoleCredentials(id('tooling'), 'Deployer'));
      assert.equal(await errorName(call), 'AccessDenied');
    });

    test('Viewer and Deployer can read stacks and alarms in every account', async () => {
      for (const account of teamAccounts) {
        for (const permissionSet of ['Viewer', 'Deployer']) {
          const credentials = ssoRoleCredentials(ids.get(account.name)!, permissionSet);
          const { Stacks } = await new CloudFormationClient({ region, credentials }).send(new DescribeStacksCommand({}));
          assert.ok(Stacks!.some((s) => s.StackName!.startsWith('StackSet-')), `${account.name} ${permissionSet}`);
          const cloudwatch = new CloudWatchClient({ region, credentials });
          await cloudwatch.send(new DescribeAlarmsCommand({}));
          await cloudwatch.send(new DescribeAlarmHistoryCommand({}));
        }
      }
    });

    test('DevPowerUser in dev cannot create a role with a platform name, even with the boundary', async () => {
      const iam = new IAMClient({ region, credentials: ssoRoleCredentials(id('dev'), 'DevPowerUser') });
      const call = () =>
        iam.send(new CreateRoleCommand({ RoleName: lookAlikeRole, AssumeRolePolicyDocument: ec2Trust, PermissionsBoundary: boundaryArn(id('dev')) }));
      assert.match(await errorName(call), /^AccessDenied/);
    });

    test('DevPowerUser in dev cannot tag the CDK bootstrap version parameter', async () => {
      const ssm = new SSMClient({ region, credentials: ssoRoleCredentials(id('dev'), 'DevPowerUser') });
      const call = () =>
        ssm.send(
          new AddTagsToResourceCommand({
            ResourceType: 'Parameter',
            ResourceId: `/cdk-bootstrap/${CDK_QUALIFIER}/version`,
            Tags: [{ Key: probeTag, Value: 'x' }],
          }),
        );
      assert.match(await errorName(call), /^AccessDenied/);
    });
  });
});
