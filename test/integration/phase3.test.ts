import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import { AccessAnalyzerClient, GetAnalyzerCommand, paginateListFindingsV2 } from '@aws-sdk/client-accessanalyzer';
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import {
  CloudTrailClient,
  DescribeTrailsCommand,
  GetEventSelectorsCommand,
  GetTrailStatusCommand,
  StopLoggingCommand,
} from '@aws-sdk/client-cloudtrail';
import { CloudWatchClient, GetMetricStatisticsCommand } from '@aws-sdk/client-cloudwatch';
import { DescribeRuleCommand, EventBridgeClient, ListTargetsByRuleCommand, TestEventPatternCommand } from '@aws-sdk/client-eventbridge';
import {
  DescribeOrganizationCommand,
  ListAWSServiceAccessForOrganizationCommand,
  OrganizationsClient,
  paginateListAccounts,
} from '@aws-sdk/client-organizations';
import {
  DeleteObjectCommand,
  GetBucketEncryptionCommand,
  GetBucketLifecycleConfigurationCommand,
  GetBucketOwnershipControlsCommand,
  GetBucketPolicyCommand,
  GetBucketVersioningCommand,
  GetObjectLockConfigurationCommand,
  GetObjectRetentionCommand,
  GetPublicAccessBlockCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { GetTopicAttributesCommand, SNSClient } from '@aws-sdk/client-sns';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import { ACCESS_ANALYZER_NAME, ALERTS_TOPIC_NAME, ORGANIZATION_TRAIL_NAME, landingZoneConfig as config, logBucketName, memberAccounts } from '../../config/landing-zone';
import { ORGANIZATION_ACCESS_ROLE_NAME } from '../../lib/accounts-stack';

const region = config.homeRegion;
const managementAccount = config.managementAccountId;
const bucket = logBucketName(config);
const topicArn = `arn:aws:sns:${region}:${managementAccount}:${ALERTS_TOPIC_NAME}`;
const trailArn = `arn:aws:cloudtrail:${region}:${managementAccount}:trail/${ORGANIZATION_TRAIL_NAME}`;
const ruleNames = [
  'lz-root-activity',
  'lz-root-access',
  'lz-audit-tampering',
  'lz-organization-changes',
  'lz-access-analyzer-findings',
  'lz-agentcore-security-changes',
];

const organizations = new OrganizationsClient({ region });
const cloudformation = new CloudFormationClient({ region });
const s3 = new S3Client({ region });
const cloudtrail = new CloudTrailClient({ region });
const analyzer = new AccessAnalyzerClient({ region });
const events = new EventBridgeClient({ region });
const cloudwatch = new CloudWatchClient({ region });
const sns = new SNSClient({ region });
const sts = new STSClient({ region });

/** Credentials for OrganizationAccountAccessRole (full admin) in a member account. Assuming it also logs an event there. */
async function memberCredentials(accountId: string) {
  const { Credentials } = await sts.send(
    new AssumeRoleCommand({
      RoleArn: `arn:aws:iam::${accountId}:role/${ORGANIZATION_ACCESS_ROLE_NAME}`,
      RoleSessionName: 'lz-verify-phase3',
    }),
  );
  return {
    accessKeyId: Credentials!.AccessKeyId!,
    secretAccessKey: Credentials!.SecretAccessKey!,
    sessionToken: Credentials!.SessionToken!,
  };
}

function errorName(fn: () => Promise<unknown>): Promise<string> {
  return fn().then(
    () => 'no error',
    (e: Error) => e.name,
  );
}

describe('phase 3: security baseline', () => {
  let organizationId: string;
  const members = new Map<string, string>(); // account name -> id
  before(async () => {
    const { Organization } = await organizations.send(new DescribeOrganizationCommand({}));
    organizationId = Organization!.Id!;
    const names = new Set(memberAccounts(config).map((m) => m.name));
    for await (const page of paginateListAccounts({ client: organizations }, {})) {
      for (const a of page.Accounts ?? []) if (names.has(a.Name!)) members.set(a.Name!, a.Id!);
    }
    assert.equal(members.size, names.size, 'not all member accounts found');
  });

  test('stack is deployed, stable and termination-protected', async () => {
    const { Stacks } = await cloudformation.send(new DescribeStacksCommand({ StackName: 'lz-security-baseline' }));
    assert.match(Stacks![0].StackStatus!, /^(CREATE|UPDATE)_COMPLETE$/);
    assert.equal(Stacks![0].EnableTerminationProtection, true);
  });

  test('CloudTrail and Access Analyzer have organization trusted access', async () => {
    const { EnabledServicePrincipals } = await organizations.send(new ListAWSServiceAccessForOrganizationCommand({}));
    const enabled = EnabledServicePrincipals!.map((p) => p.ServicePrincipal);
    assert.ok(enabled.includes('cloudtrail.amazonaws.com'), enabled.join());
    assert.ok(enabled.includes('access-analyzer.amazonaws.com'), enabled.join());
  });

  describe('log bucket', () => {
    test('is private, encrypted, owner-enforced and versioned', async () => {
      const pab = await s3.send(new GetPublicAccessBlockCommand({ Bucket: bucket }));
      assert.deepEqual(pab.PublicAccessBlockConfiguration, {
        BlockPublicAcls: true,
        IgnorePublicAcls: true,
        BlockPublicPolicy: true,
        RestrictPublicBuckets: true,
      });
      const enc = await s3.send(new GetBucketEncryptionCommand({ Bucket: bucket }));
      assert.equal(enc.ServerSideEncryptionConfiguration!.Rules![0].ApplyServerSideEncryptionByDefault!.SSEAlgorithm, 'AES256');
      const own = await s3.send(new GetBucketOwnershipControlsCommand({ Bucket: bucket }));
      assert.equal(own.OwnershipControls!.Rules![0].ObjectOwnership, 'BucketOwnerEnforced');
      const ver = await s3.send(new GetBucketVersioningCommand({ Bucket: bucket }));
      assert.equal(ver.Status, 'Enabled');
    });

    test('Object Lock is COMPLIANCE for the configured days and logs expire on schedule', async () => {
      const lock = await s3.send(new GetObjectLockConfigurationCommand({ Bucket: bucket }));
      assert.deepEqual(lock.ObjectLockConfiguration, {
        ObjectLockEnabled: 'Enabled',
        Rule: { DefaultRetention: { Mode: 'COMPLIANCE', Days: config.logging.objectLockDays } },
      });
      const { Rules } = await s3.send(new GetBucketLifecycleConfigurationCommand({ Bucket: bucket }));
      const expire = Rules!.find((r) => r.ID === 'expire-logs')!;
      assert.equal(expire.Status, 'Enabled');
      assert.equal(expire.Expiration?.Days, config.logging.retentionDays);
      assert.equal(expire.NoncurrentVersionExpiration?.NoncurrentDays, 1);
      assert.equal(expire.AbortIncompleteMultipartUpload?.DaysAfterInitiation, 1);
      assert.ok(Rules!.some((r) => r.ID === 'remove-expired-delete-markers' && r.Expiration?.ExpiredObjectDeleteMarker));
    });

    test('policy denies non-TLS and only lets this trail write', async () => {
      const { Policy } = await s3.send(new GetBucketPolicyCommand({ Bucket: bucket }));
      const statements: Record<string, any>[] = JSON.parse(Policy!).Statement;
      assert.ok(statements.some((s) => s.Effect === 'Deny' && s.Condition?.Bool?.['aws:SecureTransport'] === 'false'));
      const allows = statements.filter((s) => s.Effect === 'Allow');
      assert.equal(allows.length, 2);
      for (const s of allows) {
        assert.deepEqual(s.Principal, { Service: 'cloudtrail.amazonaws.com' });
        assert.equal(s.Condition.StringEquals['aws:SourceArn'], trailArn);
      }
      const write = allows.find((s) => s.Action === 's3:PutObject')!;
      assert.deepEqual([write.Resource].flat().sort(), [
        `arn:aws:s3:::${bucket}/AWSLogs/${managementAccount}/*`,
        `arn:aws:s3:::${bucket}/AWSLogs/${organizationId}/*`,
      ]);
    });

    test('anonymous requests are refused', async () => {
      const response = await fetch(`https://${bucket}.s3.${region}.amazonaws.com/?list-type=2`);
      assert.equal(response.status, 403);
    });
  });

  describe('organization trail', () => {
    test('is an org-wide, multi-region trail with log file validation', async () => {
      const { trailList } = await cloudtrail.send(new DescribeTrailsCommand({ trailNameList: [ORGANIZATION_TRAIL_NAME] }));
      assert.equal(trailList?.length, 1);
      const [trail] = trailList!;
      assert.equal(trail.TrailARN, trailArn);
      assert.equal(trail.S3BucketName, bucket);
      assert.equal(trail.IsOrganizationTrail, true);
      assert.equal(trail.IsMultiRegionTrail, true);
      assert.equal(trail.IncludeGlobalServiceEvents, true);
      assert.equal(trail.LogFileValidationEnabled, true);
    });

    test('is logging management events only, without delivery errors', async () => {
      const status = await cloudtrail.send(new GetTrailStatusCommand({ Name: trailArn }));
      assert.equal(status.IsLogging, true);
      assert.equal(status.LatestDeliveryError, undefined, status.LatestDeliveryError);
      assert.equal(status.LatestDigestDeliveryError, undefined, status.LatestDigestDeliveryError);
      const selectors = await cloudtrail.send(new GetEventSelectorsCommand({ TrailName: trailArn }));
      assert.equal(selectors.AdvancedEventSelectors, undefined);
      assert.equal(selectors.EventSelectors?.length, 1);
      assert.equal(selectors.EventSelectors![0].ReadWriteType, 'All');
      assert.equal(selectors.EventSelectors![0].IncludeManagementEvents, true);
      assert.deepEqual(selectors.EventSelectors![0].DataResources ?? [], []);
    });

    // Runs before the delivery check: assuming a role in each member account also gives that account logged activity.
    test('member account admins cannot stop the trail or read the logs', async () => {
      for (const [name, accountId] of members) {
        const credentials = await memberCredentials(accountId);
        const memberTrail = new CloudTrailClient({ region, credentials });
        const memberS3 = new S3Client({ region, credentials });
        assert.notEqual(await errorName(() => memberTrail.send(new StopLoggingCommand({ Name: trailArn }))), 'no error', name);
        assert.equal(await errorName(() => memberS3.send(new ListObjectsV2Command({ Bucket: bucket, MaxKeys: 1 }))), 'AccessDenied', name);
      }
      const status = await cloudtrail.send(new GetTrailStatusCommand({ Name: trailArn }));
      assert.equal(status.IsLogging, true, 'trail must still be logging');
    });

    test('has delivered logs for the management account and every member account', async () => {
      const missing: string[] = [];
      for (const [name, accountId] of [['management', managementAccount], ...members]) {
        const { KeyCount } = await s3.send(
          new ListObjectsV2Command({ Bucket: bucket, Prefix: `AWSLogs/${organizationId}/${accountId}/CloudTrail/`, MaxKeys: 1 }),
        );
        if (!KeyCount) missing.push(`${name} (${accountId})`);
      }
      assert.deepEqual(missing, [], 'CloudTrail delivers about every 5 minutes once an account has activity; re-run shortly');
    });

    test('a locked log file cannot be deleted, even by an administrator', async () => {
      const { Versions } = await s3.send(
        new ListObjectVersionsCommand({ Bucket: bucket, Prefix: `AWSLogs/${organizationId}/${managementAccount}/CloudTrail/` }),
      );
      const newest = (Versions ?? []).sort((a, b) => b.LastModified!.getTime() - a.LastModified!.getTime())[0];
      assert.ok(newest, 'no log file yet; re-run after delivery');
      const { Retention } = await s3.send(new GetObjectRetentionCommand({ Bucket: bucket, Key: newest.Key, VersionId: newest.VersionId }));
      assert.equal(Retention?.Mode, 'COMPLIANCE');
      // Guard: only attempt the delete while the lock is certain to still hold.
      assert.ok(Retention!.RetainUntilDate!.getTime() > Date.now() + 10 * 60_000, `lock expires ${Retention!.RetainUntilDate!.toISOString()}`);
      const result = await errorName(() => s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: newest.Key, VersionId: newest.VersionId })));
      assert.equal(result, 'AccessDenied');
    });
  });

  test('organization access analyzer is active', async () => {
    const { analyzer: a } = await analyzer.send(new GetAnalyzerCommand({ analyzerName: ACCESS_ANALYZER_NAME }));
    assert.equal(a?.type, 'ORGANIZATION');
    assert.equal(a?.status, 'ACTIVE');
  });

  test('no resource is shared outside the organization', async () => {
    const { analyzer: a } = await analyzer.send(new GetAnalyzerCommand({ analyzerName: ACCESS_ANALYZER_NAME }));
    assert.equal(a?.status, 'ACTIVE', 'findings are incomplete until the initial scan finishes');
    const analyzerArn = a!.arn!;
    const active: string[] = [];
    for await (const page of paginateListFindingsV2({ client: analyzer }, { analyzerArn, filter: { status: { eq: ['ACTIVE'] } } })) {
      for (const f of page.findings ?? []) active.push(`${f.resourceType} ${f.resource} (${f.findingType}, account ${f.resourceOwnerAccount})`);
    }
    assert.deepEqual(active, []);
  });

  test('archive rule has hidden nothing but Identity Center roles', async () => {
    const analyzerArn = `arn:aws:access-analyzer:${region}:${managementAccount}:analyzer/${ACCESS_ANALYZER_NAME}`;
    const unexpected: string[] = [];
    for await (const page of paginateListFindingsV2({ client: analyzer }, { analyzerArn, filter: { status: { eq: ['ARCHIVED'] } } })) {
      for (const f of page.findings ?? []) {
        if (!/^arn:aws:iam::\d{12}:role\/aws-reserved\/sso\.amazonaws\.com\/AWSReservedSSO_/.test(f.resource!)) unexpected.push(f.resource!);
      }
    }
    assert.deepEqual(unexpected, []);
  });

  describe('security alerts', () => {
    test('alerts topic lets EventBridge publish only from this organization', async () => {
      const { Attributes } = await sns.send(new GetTopicAttributesCommand({ TopicArn: topicArn }));
      const statements: Record<string, any>[] = JSON.parse(Attributes!.Policy!).Statement;
      const grant = statements.find((s) => s.Effect === 'Allow' && s.Principal?.Service === 'events.amazonaws.com');
      assert.ok(grant, 'no events.amazonaws.com grant');
      assert.equal(grant.Condition?.StringEquals?.['aws:SourceOrgID'], organizationId);
    });

    test('every rule is enabled and targets only the alerts topic', async () => {
      for (const Name of ruleNames) {
        const rule = await events.send(new DescribeRuleCommand({ Name }));
        assert.equal(rule.State, 'ENABLED', Name);
        const { Targets } = await events.send(new ListTargetsByRuleCommand({ Rule: Name }));
        assert.deepEqual(Targets?.map((t) => t.Arn), [topicArn], Name);
      }
    });

    const cloudTrailEvent = (source: string, detail: Record<string, unknown>, detailType = 'AWS API Call via CloudTrail') => ({
      version: '0',
      id: '00000000-0000-0000-0000-000000000000',
      'detail-type': detailType,
      source,
      account: managementAccount,
      time: new Date().toISOString(),
      region,
      resources: [],
      detail: { eventType: 'AwsApiCall', userIdentity: { type: 'AssumedRole' }, ...detail },
    });
    const root = { type: 'Root', arn: `arn:aws:iam::${managementAccount}:root` };

    const cases: [rule: string, expected: boolean, description: string, event: Record<string, unknown>][] = [
      ['lz-root-activity', true, 'root console sign-in', cloudTrailEvent('aws.signin', { eventSource: 'signin.amazonaws.com', eventName: 'ConsoleLogin', eventType: 'AwsConsoleSignIn', userIdentity: root }, 'AWS Console Sign In via CloudTrail')],
      ['lz-root-activity', true, 'root API call', cloudTrailEvent('aws.iam', { eventSource: 'iam.amazonaws.com', eventName: 'CreateAccessKey', userIdentity: root })],
      ['lz-root-activity', false, 'SSO user sign-in', cloudTrailEvent('aws.signin', { eventSource: 'signin.amazonaws.com', eventName: 'ConsoleLogin', eventType: 'AwsConsoleSignIn' }, 'AWS Console Sign In via CloudTrail')],
      ['lz-root-activity', false, 'AWS service acting for root', cloudTrailEvent('aws.iam', { eventSource: 'iam.amazonaws.com', eventName: 'GetRole', userIdentity: { ...root, invokedBy: 'cloudformation.amazonaws.com' } })],
      ['lz-root-activity', false, 'AWS service event attributed to root', cloudTrailEvent('aws.kms', { eventSource: 'kms.amazonaws.com', eventName: 'RotateKey', eventType: 'AwsServiceEvent', userIdentity: root })],
      ['lz-root-access', true, 'root session for a member account', cloudTrailEvent('aws.sts', { eventSource: 'sts.amazonaws.com', eventName: 'AssumeRoot' })],
      ['lz-root-access', true, 'root credentials management turned off', cloudTrailEvent('aws.iam', { eventSource: 'iam.amazonaws.com', eventName: 'DisableOrganizationsRootCredentialsManagement' })],
      ['lz-root-access', false, 'role assumption', cloudTrailEvent('aws.sts', { eventSource: 'sts.amazonaws.com', eventName: 'AssumeRole', readOnly: true })],
      ['lz-root-access', false, 'listing root access features', cloudTrailEvent('aws.iam', { eventSource: 'iam.amazonaws.com', eventName: 'ListOrganizationsFeatures', readOnly: true })],
      ['lz-audit-tampering', true, 'StopLogging', cloudTrailEvent('aws.cloudtrail', { eventSource: 'cloudtrail.amazonaws.com', eventName: 'StopLogging' })],
      ['lz-audit-tampering', true, 'log bucket policy change', cloudTrailEvent('aws.s3', { eventSource: 's3.amazonaws.com', eventName: 'PutBucketPolicy', requestParameters: { bucketName: bucket } })],
      ['lz-audit-tampering', true, 'log bucket lifecycle deleted', cloudTrailEvent('aws.s3', { eventSource: 's3.amazonaws.com', eventName: 'DeleteBucketLifecycle', requestParameters: { bucketName: bucket } })],
      ['lz-audit-tampering', true, 'analyzer archive rule', cloudTrailEvent('aws.access-analyzer', { eventSource: 'access-analyzer.amazonaws.com', eventName: 'CreateArchiveRule' })],
      ['lz-audit-tampering', false, 'another bucket policy change', cloudTrailEvent('aws.s3', { eventSource: 's3.amazonaws.com', eventName: 'PutBucketPolicy', requestParameters: { bucketName: 'some-app-bucket' } })],
      ['lz-audit-tampering', false, 'reading trail status', cloudTrailEvent('aws.cloudtrail', { eventSource: 'cloudtrail.amazonaws.com', eventName: 'GetTrailStatus' })],
      ['lz-organization-changes', true, 'SCP attached', cloudTrailEvent('aws.organizations', { eventSource: 'organizations.amazonaws.com', eventName: 'AttachPolicy' })],
      ['lz-organization-changes', true, 'trusted access disabled', cloudTrailEvent('aws.organizations', { eventSource: 'organizations.amazonaws.com', eventName: 'DisableAWSServiceAccess' })],
      ['lz-organization-changes', false, 'listing accounts', cloudTrailEvent('aws.organizations', { eventSource: 'organizations.amazonaws.com', eventName: 'ListAccounts' })],
      ['lz-access-analyzer-findings', true, 'active finding', { ...cloudTrailEvent('aws.access-analyzer', { status: 'ACTIVE' }, 'Access Analyzer Finding') }],
      ['lz-access-analyzer-findings', false, 'archived finding', { ...cloudTrailEvent('aws.access-analyzer', { status: 'ARCHIVED' }, 'Access Analyzer Finding') }],
    ];

    for (const [Name, expected, description, event] of cases) {
      test(`${Name} ${expected ? 'matches' : 'ignores'} ${description}`, async () => {
        const { EventPattern } = await events.send(new DescribeRuleCommand({ Name }));
        const { Result } = await events.send(new TestEventPatternCommand({ EventPattern, Event: JSON.stringify(event) }));
        assert.equal(Result, expected);
      });
    }

    test('no rule has failed to deliver to the topic in the last 24 hours', async () => {
      for (const RuleName of ruleNames) {
        const { Datapoints } = await cloudwatch.send(
          new GetMetricStatisticsCommand({
            Namespace: 'AWS/Events',
            MetricName: 'FailedInvocations',
            Dimensions: [{ Name: 'RuleName', Value: RuleName }],
            StartTime: new Date(Date.now() - 24 * 3600_000),
            EndTime: new Date(),
            Period: 86400,
            Statistics: ['Sum'],
          }),
        );
        assert.equal(Datapoints?.reduce((sum, d) => sum + (d.Sum ?? 0), 0) ?? 0, 0, RuleName);
      }
    });
  });
});
