import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { before, describe, test } from 'node:test';
import { CloudWatchClient, GetMetricStatisticsCommand } from '@aws-sdk/client-cloudwatch';
import {
  CreateLoginProfileCommand,
  GetLoginProfileCommand,
  IAMClient,
  ListAccessKeysCommand,
  ListMFADevicesCommand,
  ListOrganizationsFeaturesCommand,
  ListRolesCommand,
  ListSigningCertificatesCommand,
} from '@aws-sdk/client-iam';
import {
  DescribeOrganizationCommand,
  ListAWSServiceAccessForOrganizationCommand,
  OrganizationsClient,
  paginateListAccounts,
} from '@aws-sdk/client-organizations';
import { ListBucketsCommand, S3Client } from '@aws-sdk/client-s3';
import { AssumeRootCommand, STSClient } from '@aws-sdk/client-sts';
import { landingZoneConfig as config, memberAccounts } from '../../config/landing-zone';
import { errorName, ssoRoleCredentials, type Credentials, type SsoCredentials } from './helpers';

const region = config.homeRegion;
const organizations = new OrganizationsClient({ region });
const iam = new IAMClient({ region });
const cloudwatch = new CloudWatchClient({ region });
const startedAt = new Date(Date.now() - 60_000);

const rootTask = (name: string) => `arn:aws:iam::aws:policy/root-task/${name}`;

/** Every call starts a privileged root session, which lz-root-access alerts on by email. */
async function rootSession(accountId: string, taskPolicyArn: string, credentials?: SsoCredentials): Promise<Credentials> {
  const sts = new STSClient({ region, credentials });
  const { Credentials } = await sts.send(
    new AssumeRootCommand({ TargetPrincipal: accountId, TaskPolicyArn: { arn: taskPolicyArn }, DurationSeconds: 900 }),
  );
  return {
    accessKeyId: Credentials!.AccessKeyId!,
    secretAccessKey: Credentials!.SecretAccessKey!,
    sessionToken: Credentials!.SessionToken!,
  };
}

describe('phase 9: centralized root access', () => {
  const members = new Map<string, string>(); // account name -> id
  const audit = new Map<string, Credentials>();
  before(async () => {
    const names = new Set(memberAccounts(config).map((m) => m.name));
    for await (const page of paginateListAccounts({ client: organizations }, {})) {
      for (const a of page.Accounts ?? []) if (names.has(a.Name!)) members.set(a.Name!, a.Id!);
    }
    assert.equal(members.size, names.size, 'not all member accounts found');
  });

  test('IAM has organization trusted access', async () => {
    const { EnabledServicePrincipals } = await organizations.send(new ListAWSServiceAccessForOrganizationCommand({}));
    assert.ok(EnabledServicePrincipals!.some((p) => p.ServicePrincipal === 'iam.amazonaws.com'));
  });

  test('root credentials management and root sessions are enabled for the organization', async () => {
    const { Organization } = await organizations.send(new DescribeOrganizationCommand({}));
    const { OrganizationId, EnabledFeatures } = await iam.send(new ListOrganizationsFeaturesCommand({}));
    assert.equal(OrganizationId, Organization!.Id);
    assert.deepEqual(EnabledFeatures!.sort(), ['RootCredentialsManagement', 'RootSessions']);
  });

  for (const { name } of memberAccounts(config)) {
    test(`${name} root user has no password, access keys, MFA or signing certificates`, async () => {
      const credentials = await rootSession(members.get(name)!, rootTask('IAMAuditRootUserCredentials'));
      audit.set(name, credentials);
      const root = new IAMClient({ region, credentials });
      assert.equal(await errorName(() => root.send(new GetLoginProfileCommand({}))), 'NoSuchEntityException');
      assert.deepEqual((await root.send(new ListAccessKeysCommand({}))).AccessKeyMetadata, []);
      assert.deepEqual((await root.send(new ListMFADevicesCommand({}))).MFADevices, []);
      assert.deepEqual((await root.send(new ListSigningCertificatesCommand({}))).Certificates, []);
    });
  }

  test('an audit root session can do nothing but audit root credentials', async () => {
    const credentials = audit.get(memberAccounts(config)[0].name);
    assert.ok(credentials, 'audit session missing');
    const root = new IAMClient({ region, credentials });
    assert.equal(await errorName(() => root.send(new ListRolesCommand({}))), 'AccessDenied');
    assert.equal(await errorName(() => root.send(new CreateLoginProfileCommand({}))), 'AccessDenied');
    assert.equal(await errorName(() => new S3Client({ region, credentials }).send(new ListBucketsCommand({}))), 'AccessDenied');
  });

  test('member root password recovery can still be allowed from the management account', async () => {
    // Only starts the session; CreateLoginProfile in it would actually allow recovery.
    const credentials = await rootSession(members.get(memberAccounts(config)[0].name)!, rootTask('IAMCreateRootUserPassword'));
    assert.ok(credentials.sessionToken);
  });

  test('root sessions must be scoped to a root task policy', async () => {
    const name = await errorName(() => rootSession([...members.values()][0], 'arn:aws:iam::aws:policy/AdministratorAccess'));
    assert.notEqual(name, 'no error');
  });

  test('member accounts cannot start root sessions', async () => {
    const dev = members.get(memberAccounts(config).find((m) => m.environment === 'dev')!.name)!;
    const prd = members.get(memberAccounts(config).find((m) => m.environment === 'prd')!.name)!;
    const name = await errorName(() => rootSession(prd, rootTask('IAMAuditRootUserCredentials'), ssoRoleCredentials(dev, 'DevPowerUser')));
    assert.equal(name, 'AccessDenied');
  });

  test('root sessions reach the lz-root-access alert', async () => {
    const deadline = Date.now() + 10 * 60_000;
    let invocations = 0;
    while (invocations === 0 && Date.now() < deadline) {
      await sleep(30_000);
      const { Datapoints } = await cloudwatch.send(
        new GetMetricStatisticsCommand({
          Namespace: 'AWS/Events',
          MetricName: 'Invocations',
          Dimensions: [{ Name: 'RuleName', Value: 'lz-root-access' }],
          StartTime: startedAt,
          EndTime: new Date(),
          Period: 60,
          Statistics: ['Sum'],
        }),
      );
      invocations = Datapoints?.reduce((sum, d) => sum + (d.Sum ?? 0), 0) ?? 0;
    }
    assert.ok(invocations > 0, 'no alert within 10 minutes of the root sessions');
  });
});
