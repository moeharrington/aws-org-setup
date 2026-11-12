import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { before, after, describe, test } from 'node:test';
import {
  CloudFormationClient,
  DescribeStacksCommand,
  DescribeStackSetCommand,
  paginateListStackInstances,
} from '@aws-sdk/client-cloudformation';
import {
  CreateRoleCommand,
  CreateUserCommand,
  DeleteRoleCommand,
  DeleteRolePolicyCommand,
  DeleteUserCommand,
  GetPolicyCommand,
  GetPolicyVersionCommand,
  GetRoleCommand,
  IAMClient,
  ListAttachedRolePoliciesCommand,
  ListPolicyVersionsCommand,
  PutRolePolicyCommand,
  SimulatePrincipalPolicyCommand,
  paginateListRoles,
} from '@aws-sdk/client-iam';
import { DescribeKeyCommand, KMSClient } from '@aws-sdk/client-kms';
import { DescribeOrganizationalUnitCommand, OrganizationsClient, paginateListAccounts } from '@aws-sdk/client-organizations';
import { GetBucketEncryptionCommand, GetPublicAccessBlockCommand, S3Client } from '@aws-sdk/client-s3';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { AssumeRoleCommand, GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { parse } from 'yaml';
import {
  CDK_QUALIFIER,
  WORKLOAD_BOUNDARY_NAME,
  landingZoneConfig as config,
  memberAccounts,
  workloadBaselineStackSetName,
} from '../../config/landing-zone';
import { ORGANIZATION_ACCESS_ROLE_NAME } from '../../lib/accounts-stack';
import { CDK_BOOTSTRAP_TEMPLATE_PATH, WORKLOAD_BOUNDARY_STATEMENTS, workloadBaselineTemplate } from '../../lib/workload-baseline-stack';
import { assumeRole, errorName, ssoRoleCredentials, type Credentials, type SsoCredentials } from './helpers';

const region = config.homeRegion;
const team = 'team-a';
const stackSetName = workloadBaselineStackSetName(team);
const bootstrapVersion = parse(readFileSync(CDK_BOOTSTRAP_TEMPLATE_PATH, 'utf8')).Resources.CdkBootstrapVersion.Properties.Value;
const teamAccounts = memberAccounts(config).filter((a) => a.team === team);

const organizations = new OrganizationsClient({ region });
const cloudformation = new CloudFormationClient({ region });

const role = (accountId: string, kind: string) =>
  `arn:aws:iam::${accountId}:role/cdk-${CDK_QUALIFIER}-${kind}-role-${accountId}-${region}`;
const boundaryArn = (accountId: string) => `arn:aws:iam::${accountId}:policy/${WORKLOAD_BOUNDARY_NAME}`;

type Decision = 'allowed' | 'explicitDeny' | 'implicitDeny';
type Case = {
  name: string;
  action: string;
  resource: (accountId: string) => string;
  boundary?: (accountId: string) => string;
  expected: Decision;
};
const appRole = (a: string) => `arn:aws:iam::${a}:role/app-role`;

/** What the workload boundary must allow and deny for any principal that carries it (and has broad identity permissions). */
const boundaryCases: Case[] = [
  { name: 'create a role with the workload boundary', action: 'iam:CreateRole', resource: appRole, boundary: boundaryArn, expected: 'allowed' },
  { name: 'create a role without a boundary', action: 'iam:CreateRole', resource: appRole, expected: 'explicitDeny' },
  {
    name: 'create a role with a different boundary',
    action: 'iam:CreateRole',
    resource: appRole,
    boundary: (a) => `arn:aws:iam::${a}:policy/weaker`,
    expected: 'explicitDeny',
  },
  {
    name: 'swap a role boundary for another one',
    action: 'iam:PutRolePermissionsBoundary',
    resource: appRole,
    boundary: (a) => `arn:aws:iam::${a}:policy/weaker`,
    expected: 'explicitDeny',
  },
  { name: 'remove a role boundary', action: 'iam:DeleteRolePermissionsBoundary', resource: appRole, expected: 'explicitDeny' },
  { name: 'edit the boundary policy', action: 'iam:CreatePolicyVersion', resource: boundaryArn, expected: 'explicitDeny' },
  { name: 'delete the boundary policy', action: 'iam:DeletePolicy', resource: boundaryArn, expected: 'explicitDeny' },
  { name: 'edit an app policy', action: 'iam:CreatePolicyVersion', resource: (a) => `arn:aws:iam::${a}:policy/app`, expected: 'allowed' },
  { name: 'create an IAM user', action: 'iam:CreateUser', resource: (a) => `arn:aws:iam::${a}:user/someone`, expected: 'explicitDeny' },
  { name: 'create an access key', action: 'iam:CreateAccessKey', resource: (a) => `arn:aws:iam::${a}:user/someone`, expected: 'explicitDeny' },
  {
    name: 'change OrganizationAccountAccessRole trust',
    action: 'iam:UpdateAssumeRolePolicy',
    resource: (a) => `arn:aws:iam::${a}:role/${ORGANIZATION_ACCESS_ROLE_NAME}`,
    expected: 'explicitDeny',
  },
  { name: 'attach a policy to a CDK bootstrap role', action: 'iam:AttachRolePolicy', resource: (a) => role(a, 'deploy'), expected: 'explicitDeny' },
  {
    name: 'delete an Identity Center role',
    action: 'iam:DeleteRole',
    resource: (a) => `arn:aws:iam::${a}:role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_Viewer_0123456789abcdef`,
    expected: 'explicitDeny',
  },
  {
    name: 'change a StackSets execution role',
    action: 'iam:PutRolePolicy',
    resource: (a) => `arn:aws:iam::${a}:role/stacksets-exec-0123456789abcdef0123456789abcdef`,
    expected: 'explicitDeny',
  },
  { name: 'attach a policy to an app role', action: 'iam:AttachRolePolicy', resource: appRole, expected: 'allowed' },
  { name: 'create a Lambda function', action: 'lambda:CreateFunction', resource: (a) => `arn:aws:lambda:${region}:${a}:function:app`, expected: 'allowed' },
  { name: 'create an S3 bucket', action: 's3:CreateBucket', resource: () => 'arn:aws:s3:::lz-phase4-simulated-bucket', expected: 'allowed' },
];

async function simulate(credentials: Credentials, principalArn: string, c: Case, accountId: string): Promise<string> {
  const iam = new IAMClient({ region, credentials });
  const { EvaluationResults } = await iam.send(
    new SimulatePrincipalPolicyCommand({
      PolicySourceArn: principalArn,
      ActionNames: [c.action],
      ResourceArns: [c.resource(accountId)],
      ContextEntries: c.boundary
        ? [{ ContextKeyName: 'iam:PermissionsBoundary', ContextKeyType: 'string', ContextKeyValues: [c.boundary(accountId)] }]
        : undefined,
    }),
  );
  return EvaluationResults![0].EvalDecision!;
}

const verb = (c: Case) => (c.expected === 'allowed' ? 'allows' : 'denies');

/** Replaces CloudFormation `Fn::Sub` objects with their value in the given account. */
function resolveSubs(value: unknown, accountId: string): any {
  return JSON.parse(JSON.stringify(value), (_key, v) =>
    v && typeof v === 'object' && 'Fn::Sub' in v
      ? (v['Fn::Sub'] as string).replaceAll('${AWS::Partition}', 'aws').replaceAll('${AWS::AccountId}', accountId)
      : v,
  );
}

describe('phase 4a: workload baseline (CDK bootstrap + permissions boundary)', () => {
  const ids = new Map<string, string>(); // account name -> id
  const admin = new Map<string, Credentials>(); // account name -> OrganizationAccountAccessRole credentials
  let toolingId: string;

  before(async () => {
    for await (const page of paginateListAccounts({ client: organizations }, {})) {
      for (const account of page.Accounts ?? []) ids.set(account.Name!, account.Id!);
    }
    for (const account of teamAccounts) {
      const id = ids.get(account.name);
      assert.ok(id, `account ${account.name} exists`);
      admin.set(account.name, await assumeRole({ RoleArn: `arn:aws:iam::${id}:role/${ORGANIZATION_ACCESS_ROLE_NAME}` }));
    }
    toolingId = ids.get(`${team}-tooling`)!;
  });

  describe('StackSet', () => {
    test('lz-workload-baseline stack is deployed with termination protection', async () => {
      const { Stacks } = await cloudformation.send(new DescribeStacksCommand({ StackName: 'lz-workload-baseline' }));
      assert.match(Stacks![0].StackStatus!, /^(CREATE|UPDATE)_COMPLETE$/);
      assert.equal(Stacks![0].EnableTerminationProtection, true);
    });

    test('is active, service-managed, auto-deploying and targets the team OU', async () => {
      const { StackSet } = await cloudformation.send(new DescribeStackSetCommand({ StackSetName: stackSetName }));
      assert.equal(StackSet!.Status, 'ACTIVE');
      assert.equal(StackSet!.PermissionModel, 'SERVICE_MANAGED');
      assert.equal(StackSet!.AutoDeployment!.Enabled, true);
      assert.equal(StackSet!.AutoDeployment!.RetainStacksOnAccountRemoval, false);
      assert.equal(StackSet!.OrganizationalUnitIds!.length, 1);
      const { OrganizationalUnit } = await organizations.send(
        new DescribeOrganizationalUnitCommand({ OrganizationalUnitId: StackSet!.OrganizationalUnitIds![0] }),
      );
      assert.equal(OrganizationalUnit!.Name, team);
    });

    test('deployed template is the one the code generates', async () => {
      const { StackSet } = await cloudformation.send(new DescribeStackSetCommand({ StackSetName: stackSetName }));
      assert.deepEqual(JSON.parse(StackSet!.TemplateBody!), workloadBaselineTemplate());
      const params = Object.fromEntries(StackSet!.Parameters!.map((p) => [p.ParameterKey, p.ParameterValue]));
      assert.equal(params.TrustedAccounts, toolingId);
      assert.equal(params.TrustedAccountsForLookup, toolingId);
    });

    test('has one CURRENT instance in the home region for every team account and nothing else', async () => {
      const instances = [];
      for await (const page of paginateListStackInstances({ client: cloudformation }, { StackSetName: stackSetName })) {
        instances.push(...(page.Summaries ?? []));
      }
      assert.deepEqual(
        instances.map((i) => i.Account).sort(),
        teamAccounts.map((a) => ids.get(a.name)).sort(),
      );
      for (const instance of instances) {
        assert.equal(instance.Region, region, instance.Account);
        assert.equal(instance.Status, 'CURRENT', `${instance.Account}: ${instance.StatusReason}`);
        assert.equal(instance.StackInstanceStatus?.DetailedStatus, 'SUCCEEDED', instance.Account);
      }
    });
  });

  for (const account of teamAccounts) {
    describe(account.name, () => {
      let id: string;
      let iam: IAMClient;
      before(() => {
        id = ids.get(account.name)!;
        const credentials = admin.get(account.name)!;
        iam = new IAMClient({ region, credentials });
      });

      test(`bootstrap version parameter is ${bootstrapVersion}`, async () => {
        const ssm = new SSMClient({ region, credentials: admin.get(account.name) });
        const { Parameter } = await ssm.send(new GetParameterCommand({ Name: `/cdk-bootstrap/${CDK_QUALIFIER}/version` }));
        assert.equal(Parameter!.Value, bootstrapVersion);
      });

      test('CloudFormation execution role has AdministratorAccess capped by the workload boundary', async () => {
        const name = `cdk-${CDK_QUALIFIER}-cfn-exec-role-${id}-${region}`;
        const { Role } = await iam.send(new GetRoleCommand({ RoleName: name }));
        assert.equal(Role!.PermissionsBoundary?.PermissionsBoundaryArn, boundaryArn(id));
        const trust = JSON.parse(decodeURIComponent(Role!.AssumeRolePolicyDocument!));
        assert.deepEqual(
          trust.Statement.map((s: any) => s.Principal),
          [{ Service: 'cloudformation.amazonaws.com' }],
        );
        const { AttachedPolicies } = await iam.send(new ListAttachedRolePoliciesCommand({ RoleName: name }));
        assert.deepEqual(AttachedPolicies!.map((p) => p.PolicyName), ['AdministratorAccess']);
      });

      test('deploy, publishing and lookup roles trust only this account and the team tooling account', async () => {
        for (const kind of ['deploy', 'file-publishing', 'image-publishing', 'lookup']) {
          const { Role } = await iam.send(new GetRoleCommand({ RoleName: `cdk-${CDK_QUALIFIER}-${kind}-role-${id}-${region}` }));
          const trust = JSON.parse(decodeURIComponent(Role!.AssumeRolePolicyDocument!));
          const principals = new Set(trust.Statement.flatMap((s: any) => [s.Principal.AWS].flat()));
          assert.deepEqual(
            [...principals].sort(),
            [...new Set([`arn:aws:iam::${id}:root`, `arn:aws:iam::${toolingId}:root`])].sort(),
            kind,
          );
        }
      });

      test('workload boundary policy matches the code', async () => {
        const { Policy } = await iam.send(new GetPolicyCommand({ PolicyArn: boundaryArn(id) }));
        const { PolicyVersion } = await iam.send(
          new GetPolicyVersionCommand({ PolicyArn: boundaryArn(id), VersionId: Policy!.DefaultVersionId }),
        );
        const document = JSON.parse(decodeURIComponent(PolicyVersion!.Document!));
        assert.deepEqual(document.Statement, resolveSubs(WORKLOAD_BOUNDARY_STATEMENTS, id));
        const { Versions } = await iam.send(new ListPolicyVersionsCommand({ PolicyArn: boundaryArn(id) }));
        const newest = Versions!.reduce((a, b) => (a.CreateDate! > b.CreateDate! ? a : b));
        assert.equal(Policy!.DefaultVersionId, newest.VersionId, 'default is the latest version (not rolled back)');
      });

      test('asset bucket blocks public access and uses the AWS managed key; no bootstrap KMS key', async () => {
        const s3 = new S3Client({ region, credentials: admin.get(account.name) });
        const bucket = `cdk-${CDK_QUALIFIER}-assets-${id}-${region}`;
        const { PublicAccessBlockConfiguration } = await s3.send(new GetPublicAccessBlockCommand({ Bucket: bucket }));
        assert.deepEqual(PublicAccessBlockConfiguration, {
          BlockPublicAcls: true,
          IgnorePublicAcls: true,
          BlockPublicPolicy: true,
          RestrictPublicBuckets: true,
        });
        const { ServerSideEncryptionConfiguration } = await s3.send(new GetBucketEncryptionCommand({ Bucket: bucket }));
        assert.deepEqual(ServerSideEncryptionConfiguration!.Rules![0].ApplyServerSideEncryptionByDefault, { SSEAlgorithm: 'aws:kms' });
        const kms = new KMSClient({ region, credentials: admin.get(account.name) });
        assert.equal(
          await errorName(() => kms.send(new DescribeKeyCommand({ KeyId: `alias/cdk-${CDK_QUALIFIER}-assets-key` }))),
          'NotFoundException',
        );
      });
    });
  }

  describe('cross-account trust (real AssumeRole calls)', () => {
    test('team tooling account can assume deploy, publishing and lookup roles in every team account', async () => {
      const tooling = admin.get(`${team}-tooling`)!;
      for (const account of teamAccounts) {
        for (const kind of ['deploy', 'file-publishing', 'image-publishing', 'lookup']) {
          await assumeRole({ RoleArn: role(ids.get(account.name)!, kind) }, tooling);
        }
      }
    });

    test('workload accounts cannot assume each other’s deploy roles', async () => {
      const pairs = [
        ['dev', 'prd'],
        ['dev', 'stg'],
        ['stg', 'prd'],
        ['prd', 'dev'],
      ];
      for (const [from, to] of pairs) {
        const credentials = admin.get(`${team}-${from}`)!;
        const target = role(ids.get(`${team}-${to}`)!, 'deploy');
        assert.equal(await errorName(() => assumeRole({ RoleArn: target }, credentials)), 'AccessDenied', `${from} -> ${to}`);
      }
    });

    test('management account cannot assume workload deploy roles', async () => {
      for (const env of ['dev', 'prd']) {
        const target = role(ids.get(`${team}-${env}`)!, 'deploy');
        assert.equal(await errorName(() => assumeRole({ RoleArn: target })), 'AccessDenied', env);
      }
    });

    test('nobody can assume the CloudFormation execution role directly', async () => {
      const target = role(ids.get(`${team}-dev`)!, 'cfn-exec');
      assert.equal(await errorName(() => assumeRole({ RoleArn: target }, admin.get(`${team}-tooling`))), 'AccessDenied');
      assert.equal(await errorName(() => assumeRole({ RoleArn: target }, admin.get(`${team}-dev`))), 'AccessDenied');
    });

    test('AssumeRole with an ExternalId is denied (no confused deputy)', async () => {
      const target = role(ids.get(`${team}-dev`)!, 'deploy');
      const call = () => assumeRole({ RoleArn: target, ExternalId: 'lz-external-id' }, admin.get(`${team}-tooling`));
      assert.equal(await errorName(call), 'AccessDenied');
    });
  });

  describe('workload boundary (IAM policy simulation of the CloudFormation execution role)', () => {
    for (const c of boundaryCases) {
      test(`${verb(c)}: ${c.name}`, async () => {
        for (const account of teamAccounts) {
          const id = ids.get(account.name)!;
          assert.equal(await simulate(admin.get(account.name)!, role(id, 'cfn-exec'), c, id), c.expected, account.name);
        }
      });
    }
  });

  describe('phase 4b: DevPowerUser (dev accounts only)', () => {
    const devName = `${team}-dev`;
    const probeRole = 'lz-phase4b-probe';
    const unboundedRole = 'lz-phase4b-unbounded';
    const probeUser = 'lz-phase4b-user';
    const ec2Trust = JSON.stringify({
      Version: '2012-10-17',
      Statement: [{ Effect: 'Allow', Principal: { Service: 'ec2.amazonaws.com' }, Action: 'sts:AssumeRole' }],
    });
    let devId: string;
    let powerUser: SsoCredentials;
    let powerUserIam: IAMClient;
    let powerUserRoleArn: string;

    before(async () => {
      devId = ids.get(devName)!;
      powerUser = ssoRoleCredentials(devId, 'DevPowerUser');
      powerUserIam = new IAMClient({ region, credentials: powerUser });
      const devAdminIam = new IAMClient({ region, credentials: admin.get(devName) });
      for await (const page of paginateListRoles({ client: devAdminIam }, { PathPrefix: '/aws-reserved/sso.amazonaws.com/' })) {
        const found = page.Roles!.find((r) => r.RoleName!.startsWith('AWSReservedSSO_DevPowerUser_'));
        if (found) powerUserRoleArn = found.Arn!;
      }
    });

    after(async () => {
      // Admin cleanup in case a test failed half way or a denial unexpectedly succeeded.
      const iam = new IAMClient({ region, credentials: admin.get(devName) });
      const ignore = () => undefined;
      await iam.send(new DeleteRolePolicyCommand({ RoleName: probeRole, PolicyName: 'probe' })).catch(ignore);
      for (const RoleName of [probeRole, unboundedRole]) await iam.send(new DeleteRoleCommand({ RoleName })).catch(ignore);
      await iam.send(new DeleteUserCommand({ UserName: probeUser })).catch(ignore);
    });

    test('Identity Center provisioned the DevPowerUser role only in dev, with the workload boundary', async () => {
      for (const account of teamAccounts) {
        const iam = new IAMClient({ region, credentials: admin.get(account.name) });
        const names: string[] = [];
        for await (const page of paginateListRoles({ client: iam }, { PathPrefix: '/aws-reserved/sso.amazonaws.com/' })) {
          names.push(...page.Roles!.map((r) => r.RoleName!).filter((n) => n.startsWith('AWSReservedSSO_DevPowerUser_')));
        }
        assert.equal(names.length, account.environment === 'dev' ? 1 : 0, account.name);
      }
      const { Role } = await new IAMClient({ region, credentials: admin.get(devName) }).send(
        new GetRoleCommand({ RoleName: powerUserRoleArn.split('/').pop()! }),
      );
      assert.equal(Role!.PermissionsBoundary?.PermissionsBoundaryArn, boundaryArn(devId));
    });

    test('your SSO login gets DevPowerUser credentials for dev', async () => {
      const { Account, Arn } = await new STSClient({ region, credentials: powerUser }).send(new GetCallerIdentityCommand({}));
      assert.equal(Account, devId);
      assert.match(Arn!, /:assumed-role\/AWSReservedSSO_DevPowerUser_[0-9a-f]+\//);
    });

    test('your SSO login gets no DevPowerUser credentials for stg, prd or tooling', async () => {
      for (const account of teamAccounts.filter((a) => a.environment !== 'dev')) {
        await assert.rejects(ssoRoleCredentials(ids.get(account.name)!, 'DevPowerUser')(), /No access|Forbidden/i, account.name);
      }
    });

    test('live: creates, edits and deletes a role that carries the boundary', async () => {
      await powerUserIam.send(
        new CreateRoleCommand({ RoleName: probeRole, AssumeRolePolicyDocument: ec2Trust, PermissionsBoundary: boundaryArn(devId) }),
      );
      await powerUserIam.send(
        new PutRolePolicyCommand({
          RoleName: probeRole,
          PolicyName: 'probe',
          PolicyDocument: JSON.stringify({ Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: 's3:ListAllMyBuckets', Resource: '*' }] }),
        }),
      );
      await powerUserIam.send(new DeleteRolePolicyCommand({ RoleName: probeRole, PolicyName: 'probe' }));
      await powerUserIam.send(new DeleteRoleCommand({ RoleName: probeRole }));
    });

    test('live: cannot create a role without the boundary', async () => {
      const call = () => powerUserIam.send(new CreateRoleCommand({ RoleName: unboundedRole, AssumeRolePolicyDocument: ec2Trust }));
      assert.match(await errorName(call), /^AccessDenied/);
    });

    test('live: cannot create IAM users', async () => {
      assert.match(await errorName(() => powerUserIam.send(new CreateUserCommand({ UserName: probeUser }))), /^AccessDenied/);
    });

    test('live: cannot assume OrganizationAccountAccessRole or the CloudFormation execution role', async () => {
      const powerUserSts = new STSClient({ region, credentials: powerUser });
      for (const RoleArn of [`arn:aws:iam::${devId}:role/${ORGANIZATION_ACCESS_ROLE_NAME}`, role(devId, 'cfn-exec')]) {
        const call = () => powerUserSts.send(new AssumeRoleCommand({ RoleArn, RoleSessionName: 'lz-verify-phase4b' }));
        assert.equal(await errorName(call), 'AccessDenied', RoleArn);
      }
    });

    const powerUserCases: Case[] = [
      ...boundaryCases,
      {
        name: 'remove the boundary from its own role',
        action: 'iam:DeleteRolePermissionsBoundary',
        resource: () => powerUserRoleArn,
        expected: 'explicitDeny',
      },
      // Leaving the organization is covered in Phase 6: the guardrails SCP denies it for everyone.
      { name: 'change account contacts', action: 'account:PutAlternateContact', resource: () => '*', expected: 'implicitDeny' },
    ];
    for (const c of powerUserCases) {
      test(`simulated ${verb(c)}: ${c.name}`, async () => {
        assert.equal(await simulate(admin.get(devName)!, powerUserRoleArn, c, devId), c.expected);
      });
    }
  });
});
