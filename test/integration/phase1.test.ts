import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { BudgetsClient, DescribeBudgetCommand, DescribeNotificationsForBudgetCommand, DescribeSubscribersForNotificationCommand } from '@aws-sdk/client-budgets';
import { CloudFormationClient, DescribeOrganizationsAccessCommand, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { CostExplorerClient, GetAnomalySubscriptionsCommand } from '@aws-sdk/client-cost-explorer';
import {
  DescribeOrganizationCommand,
  ListAWSServiceAccessForOrganizationCommand,
  ListOrganizationalUnitsForParentCommand,
  ListRootsCommand,
  OrganizationsClient,
} from '@aws-sdk/client-organizations';
import { GetServiceQuotaCommand, ServiceQuotasClient } from '@aws-sdk/client-service-quotas';
import { ListSubscriptionsByTopicCommand, SNSClient } from '@aws-sdk/client-sns';
import {
  ALERTS_TOPIC_NAME,
  COST_ANOMALY_SUBSCRIPTION_NAME,
  ORGANIZATION_BUDGET_NAME,
  landingZoneConfig as config,
  memberAccounts,
  organizationalUnitPaths,
} from '../../config/landing-zone';

const region = config.homeRegion;
const account = config.managementAccountId;
const organizations = new OrganizationsClient({ region });
const cloudformation = new CloudFormationClient({ region });
const budgets = new BudgetsClient({ region });
const costExplorer = new CostExplorerClient({ region });
const sns = new SNSClient({ region });
const quotas = new ServiceQuotasClient({ region });
const topicArn = `arn:aws:sns:${region}:${account}:${ALERTS_TOPIC_NAME}`;

describe('phase 1: organization foundation', () => {
  test('stacks are deployed and stable', async () => {
    for (const stackName of ['lz-organization', 'lz-organization-services', 'lz-cost-alerts']) {
      const { Stacks } = await cloudformation.send(new DescribeStacksCommand({ StackName: stackName }));
      assert.match(Stacks![0].StackStatus!, /^(CREATE|UPDATE)_COMPLETE$/, stackName);
    }
  });

  test('organization has all features and this account is the management account', async () => {
    const { Organization } = await organizations.send(new DescribeOrganizationCommand({}));
    assert.equal(Organization?.FeatureSet, 'ALL');
    assert.equal(Organization?.MasterAccountId, account);
  });

  test('SCPs are enabled on the root', async () => {
    const { Roots } = await organizations.send(new ListRootsCommand({}));
    assert.equal(Roots?.length, 1);
    const scp = Roots![0].PolicyTypes?.find((p) => p.Type === 'SERVICE_CONTROL_POLICY');
    assert.equal(scp?.Status, 'ENABLED');
  });

  test('OU tree matches config exactly (no missing or extra OUs)', async () => {
    const { Roots } = await organizations.send(new ListRootsCommand({}));
    const actual: string[] = [];
    const walk = async (parentId: string, prefix: string): Promise<void> => {
      let NextToken: string | undefined;
      do {
        const page = await organizations.send(new ListOrganizationalUnitsForParentCommand({ ParentId: parentId, NextToken }));
        for (const ou of page.OrganizationalUnits ?? []) {
          const path = prefix ? `${prefix}/${ou.Name}` : ou.Name!;
          actual.push(path);
          await walk(ou.Id!, path);
        }
        NextToken = page.NextToken;
      } while (NextToken);
    };
    await walk(Roots![0].Id!, '');
    assert.deepEqual(actual.sort(), organizationalUnitPaths(config).sort());
  });

  test('StackSets trusted access is active', async () => {
    const { Status } = await cloudformation.send(new DescribeOrganizationsAccessCommand({}));
    assert.equal(Status, 'ENABLED');
    const { EnabledServicePrincipals } = await organizations.send(new ListAWSServiceAccessForOrganizationCommand({}));
    const principals = (EnabledServicePrincipals ?? []).map((p) => p.ServicePrincipal);
    assert.ok(principals.includes('member.org.stacksets.cloudformation.amazonaws.com'), principals.join(', '));
  });

  test('organization account quota allows the planned accounts (mgmt + members)', async () => {
    const needed = 1 + memberAccounts(config).length;
    const { Quota } = await quotas.send(new GetServiceQuotaCommand({ ServiceCode: 'organizations', QuotaCode: 'L-E619E033' }));
    assert.ok((Quota?.Value ?? 0) >= needed, `account quota is ${Quota?.Value}, need ${needed}`);
  });
});

describe('phase 1: cost alerts', () => {
  test('organization budget is $50/month with 4 notifications to the alerts topic', async () => {
    const { Budget } = await budgets.send(new DescribeBudgetCommand({ AccountId: account, BudgetName: ORGANIZATION_BUDGET_NAME }));
    assert.equal(Number(Budget?.BudgetLimit?.Amount), config.organizationMonthlyBudgetUsd);
    assert.equal(Budget?.BudgetLimit?.Unit, 'USD');
    assert.equal(Budget?.TimeUnit, 'MONTHLY');

    const { Notifications } = await budgets.send(new DescribeNotificationsForBudgetCommand({ AccountId: account, BudgetName: ORGANIZATION_BUDGET_NAME }));
    assert.equal(Notifications?.length, 4);
    for (const Notification of Notifications!) {
      const { Subscribers } = await budgets.send(
        new DescribeSubscribersForNotificationCommand({ AccountId: account, BudgetName: ORGANIZATION_BUDGET_NAME, Notification }),
      );
      assert.deepEqual(Subscribers, [{ SubscriptionType: 'SNS', Address: topicArn }]);
    }
  });

  test('cost anomaly subscription sends immediate alerts to the alerts topic', async () => {
    const { AnomalySubscriptions } = await costExplorer.send(new GetAnomalySubscriptionsCommand({}));
    const sub = AnomalySubscriptions?.find((s) => s.SubscriptionName === COST_ANOMALY_SUBSCRIPTION_NAME);
    assert.ok(sub, 'subscription not found');
    assert.equal(sub.Frequency, 'IMMEDIATE');
    assert.deepEqual(
      sub.Subscribers?.map(({ Type, Address }) => ({ Type, Address })),
      [{ Type: 'SNS', Address: topicArn }],
    );
  });

  test('alert email subscription is confirmed (manual step: click the link in the email)', async () => {
    const { Subscriptions } = await sns.send(new ListSubscriptionsByTopicCommand({ TopicArn: topicArn }));
    const email = Subscriptions?.find((s) => s.Protocol === 'email' && s.Endpoint === config.alertEmail);
    assert.ok(email, `no email subscription for ${config.alertEmail}`);
    assert.notEqual(email.SubscriptionArn, 'PendingConfirmation', `confirm the SNS email sent to ${config.alertEmail}`);
  });
});
