import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import { BudgetsClient, DescribeBudgetCommand, DescribeNotificationsForBudgetCommand, DescribeSubscribersForNotificationCommand } from '@aws-sdk/client-budgets';
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import {
  type Account,
  ListOrganizationalUnitsForParentCommand,
  ListParentsCommand,
  ListRootsCommand,
  OrganizationsClient,
  paginateListAccounts,
} from '@aws-sdk/client-organizations';
import { AssumeRoleCommand, GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { ALERTS_TOPIC_NAME, landingZoneConfig as config, memberAccountBudgetUsd, memberAccounts } from '../../config/landing-zone';
import { ORGANIZATION_ACCESS_ROLE_NAME, memberAccountBudgetName } from '../../lib/accounts-stack';

const region = config.homeRegion;
const managementAccount = config.managementAccountId;
const organizations = new OrganizationsClient({ region });
const cloudformation = new CloudFormationClient({ region });
const budgets = new BudgetsClient({ region });
const sts = new STSClient({ region });
const topicArn = `arn:aws:sns:${region}:${managementAccount}:${ALERTS_TOPIC_NAME}`;
const expected = memberAccounts(config);

async function ouIdByPath(): Promise<Map<string, string>> {
  const { Roots } = await organizations.send(new ListRootsCommand({}));
  const ids = new Map<string, string>();
  const walk = async (parentId: string, prefix: string) => {
    const { OrganizationalUnits } = await organizations.send(new ListOrganizationalUnitsForParentCommand({ ParentId: parentId }));
    for (const ou of OrganizationalUnits ?? []) {
      const path = prefix ? `${prefix}/${ou.Name}` : ou.Name!;
      ids.set(path, ou.Id!);
      await walk(ou.Id!, path);
    }
  };
  await walk(Roots![0].Id!, '');
  return ids;
}

describe('phase 2: member accounts', () => {
  const accounts = new Map<string, Account>();
  before(async () => {
    for await (const page of paginateListAccounts({ client: organizations }, {})) {
      for (const a of page.Accounts ?? []) accounts.set(a.Name!, a);
    }
  });

  test('stack is deployed and stable', async () => {
    const { Stacks } = await cloudformation.send(new DescribeStacksCommand({ StackName: 'lz-accounts' }));
    assert.match(Stacks![0].StackStatus!, /^(CREATE|UPDATE)_COMPLETE$/);
    assert.equal(Stacks![0].EnableTerminationProtection, true);
  });

  test('organization has exactly the management account plus the configured members', async () => {
    const members = [...accounts.values()].filter((a) => a.Id !== managementAccount).map((a) => a.Name).sort();
    assert.deepEqual(members, expected.map((a) => a.name).sort());
  });

  test('every member account is active with the configured email', () => {
    for (const member of expected) {
      const account = accounts.get(member.name);
      assert.ok(account, member.name);
      assert.equal(account.State, 'ACTIVE', member.name);
      assert.equal(account.Email, member.email, member.name);
    }
  });

  test('every member account sits directly in its OU', async () => {
    const ouIds = await ouIdByPath();
    for (const member of expected) {
      const { Parents } = await organizations.send(new ListParentsCommand({ ChildId: accounts.get(member.name)!.Id! }));
      assert.deepEqual(Parents?.map((p) => p.Id), [ouIds.get(member.ouPath)], member.name);
    }
  });

  test('every member account has its configured budget alerting to the alerts topic', async () => {
    for (const member of expected) {
      const BudgetName = memberAccountBudgetName(member.name);
      const { Budget } = await budgets.send(new DescribeBudgetCommand({ AccountId: managementAccount, BudgetName }));
      assert.equal(Number(Budget?.BudgetLimit?.Amount), memberAccountBudgetUsd(config, member.name), BudgetName);
      assert.deepEqual(Budget?.CostFilters?.LinkedAccount, [accounts.get(member.name)!.Id], BudgetName);

      const { Notifications } = await budgets.send(new DescribeNotificationsForBudgetCommand({ AccountId: managementAccount, BudgetName }));
      assert.equal(Notifications?.length, 3, BudgetName);
      for (const Notification of Notifications!) {
        const { Subscribers } = await budgets.send(
          new DescribeSubscribersForNotificationCommand({ AccountId: managementAccount, BudgetName, Notification }),
        );
        assert.deepEqual(Subscribers, [{ SubscriptionType: 'SNS', Address: topicArn }], BudgetName);
      }
    }
  });

  test('management can assume OrganizationAccountAccessRole in every member account', async (t) => {
    const { Arn } = await sts.send(new GetCallerIdentityCommand({}));
    if (Arn!.endsWith(':root')) {
      t.skip('root user cannot call sts:AssumeRole; re-run with a non-root principal');
      return;
    }
    for (const member of expected) {
      const accountId = accounts.get(member.name)!.Id!;
      const { Credentials } = await sts.send(
        new AssumeRoleCommand({
          RoleArn: `arn:aws:iam::${accountId}:role/${ORGANIZATION_ACCESS_ROLE_NAME}`,
          RoleSessionName: 'lz-verify-phase2',
        }),
      );
      const memberSts = new STSClient({
        region,
        credentials: {
          accessKeyId: Credentials!.AccessKeyId!,
          secretAccessKey: Credentials!.SecretAccessKey!,
          sessionToken: Credentials!.SessionToken!,
        },
      });
      const identity = await memberSts.send(new GetCallerIdentityCommand({}));
      assert.equal(identity.Account, accountId, member.name);
    }
  });
});
