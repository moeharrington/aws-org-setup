import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import { BudgetsClient, DeleteBudgetCommand, DescribeBudgetsCommand } from '@aws-sdk/client-budgets';
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { CostExplorerClient, DeleteAnomalyMonitorCommand, GetCostAndUsageCommand } from '@aws-sdk/client-cost-explorer';
import { DescribeUserCommand, GetUserIdCommand, IdentitystoreClient, ResourceNotFoundException } from '@aws-sdk/client-identitystore';
import { OrganizationsClient, paginateListAccounts } from '@aws-sdk/client-organizations';
import {
  DescribePermissionSetCommand,
  GetInlinePolicyForPermissionSetCommand,
  GetPermissionsBoundaryForPermissionSetCommand,
  ListManagedPoliciesInPermissionSetCommand,
  SSOAdminClient,
  paginateListAccountAssignments,
  paginateListAccountsForProvisionedPermissionSet,
  paginateListPermissionSets,
} from '@aws-sdk/client-sso-admin';
import { MANAGEMENT_ACCOUNT_KEY, accountAssignments, landingZoneConfig as config, memberAccounts } from '../../config/landing-zone';
import { PERMISSION_SETS } from '../../lib/identity-center-stack';
import { errorName, ssoRoleCredentials } from './helpers';

const region = config.homeRegion;
const { instanceArn: InstanceArn, identityStoreId: IdentityStoreId } = config.identityCenter;
const ssoAdmin = new SSOAdminClient({ region });
const identityStore = new IdentitystoreClient({ region });
const cloudformation = new CloudFormationClient({ region });
const organizations = new OrganizationsClient({ region });

async function assertStackStable(stackName: string) {
  const { Stacks } = await cloudformation.send(new DescribeStacksCommand({ StackName: stackName }));
  assert.match(Stacks![0].StackStatus!, /^(CREATE|UPDATE)_COMPLETE$/);
}

const permissionSetArns = new Map<string, string>();
const accountIds = new Map<string, string>();

before(async () => {
  for await (const page of paginateListPermissionSets({ client: ssoAdmin }, { InstanceArn })) {
    for (const PermissionSetArn of page.PermissionSets ?? []) {
      const { PermissionSet } = await ssoAdmin.send(new DescribePermissionSetCommand({ InstanceArn, PermissionSetArn }));
      permissionSetArns.set(PermissionSet!.Name!, PermissionSetArn);
    }
  }
  for await (const page of paginateListAccounts({ client: organizations }, {})) {
    for (const a of page.Accounts ?? []) accountIds.set(a.Id === config.managementAccountId ? MANAGEMENT_ACCOUNT_KEY : a.Name!, a.Id!);
  }
});

describe('identity center: permission sets', () => {
  test('stack is deployed and stable', () => assertStackStable('lz-identity-center'));

  test('the instance has exactly the configured permission sets', () => {
    assert.deepEqual([...permissionSetArns.keys()].sort(), Object.keys(PERMISSION_SETS).sort());
  });

  for (const [name, definition] of Object.entries(PERMISSION_SETS)) {
    test(`${name}: session, managed policies and inline policy match the definition`, async () => {
      const PermissionSetArn = permissionSetArns.get(name)!;
      const { PermissionSet } = await ssoAdmin.send(new DescribePermissionSetCommand({ InstanceArn, PermissionSetArn }));
      assert.equal(PermissionSet!.SessionDuration, definition.sessionDuration);

      const { AttachedManagedPolicies } = await ssoAdmin.send(
        new ListManagedPoliciesInPermissionSetCommand({ InstanceArn, PermissionSetArn }),
      );
      assert.deepEqual(AttachedManagedPolicies!.map((p) => p.Arn).sort(), [...definition.managedPolicies].sort());

      const { InlinePolicy } = await ssoAdmin.send(new GetInlinePolicyForPermissionSetCommand({ InstanceArn, PermissionSetArn }));
      assert.deepEqual(InlinePolicy ? JSON.parse(InlinePolicy).Statement : undefined, definition.inlineStatements);

      const boundary = await ssoAdmin
        .send(new GetPermissionsBoundaryForPermissionSetCommand({ InstanceArn, PermissionSetArn }))
        .then((r) => r.PermissionsBoundary?.CustomerManagedPolicyReference?.Name)
        .catch((e: Error) => (e.name === 'ResourceNotFoundException' ? undefined : Promise.reject(e)));
      assert.equal(boundary, definition.permissionsBoundary);
    });
  }
});

describe('identity center: user access', () => {
  const expected = accountAssignments(config);
  const userIds = new Map<string, string>();
  let missingUsers: string[] = [];

  before(async () => {
    for (const { userName } of config.identityCenter.users) {
      try {
        const { UserId } = await identityStore.send(
          new GetUserIdCommand({
            IdentityStoreId,
            AlternateIdentifier: { UniqueAttribute: { AttributePath: 'userName', AttributeValue: userName } },
          }),
        );
        userIds.set(userName, UserId!);
      } catch (error) {
        if (!(error instanceof ResourceNotFoundException)) throw error;
        missingUsers.push(userName);
      }
    }
  });

  const skipUntilProvisioned = (t: { skip: (message: string) => void }) => {
    if (missingUsers.length === 0) return false;
    t.skip(`not yet provisioned from Asgardeo: ${missingUsers.join(', ')}`);
    return true;
  };

  test('every configured user exists in the identity store', (t) => {
    if (skipUntilProvisioned(t)) return;
    assert.equal(userIds.size, config.identityCenter.users.length);
  });

  // Asgardeo's SCIM create omits `active`, which leaves the user DISABLED and SAML sign-in fails.
  test('every configured user is enabled (can sign in)', async (t) => {
    if (skipUntilProvisioned(t)) return;
    for (const [userName, UserId] of userIds) {
      const { UserStatus } = await identityStore.send(new DescribeUserCommand({ IdentityStoreId, UserId }));
      assert.equal(UserStatus, 'ENABLED', `${userName} is ${UserStatus}`);
    }
  });

  test('stack is deployed and stable', async (t) => {
    if (skipUntilProvisioned(t)) return;
    await assertStackStable('lz-identity-center-access');
  });

  test('account assignments are exactly the configured ones', async (t) => {
    if (skipUntilProvisioned(t)) return;
    const accounts = [MANAGEMENT_ACCOUNT_KEY, ...memberAccounts(config).map((a) => a.name)];
    const userNames = new Map([...userIds].map(([name, id]) => [id, name]));
    const actual: string[] = [];
    for (const accountName of accounts) {
      for (const [permissionSet, PermissionSetArn] of permissionSetArns) {
        const pages = paginateListAccountAssignments(
          { client: ssoAdmin },
          { InstanceArn, AccountId: accountIds.get(accountName)!, PermissionSetArn },
        );
        for await (const page of pages) {
          for (const a of page.AccountAssignments ?? []) {
            const who = a.PrincipalType === 'USER' ? userNames.get(a.PrincipalId!) ?? a.PrincipalId : `${a.PrincipalType}:${a.PrincipalId}`;
            actual.push(`${who} ${accountName} ${permissionSet}`);
          }
        }
      }
    }
    assert.deepEqual(actual.sort(), expected.map((a) => `${a.userName} ${a.accountName} ${a.permissionSet}`).sort());
  });

  test('each permission set is provisioned to every account it is assigned in', async (t) => {
    if (skipUntilProvisioned(t)) return;
    for (const [permissionSet, PermissionSetArn] of permissionSetArns) {
      const provisioned = new Set<string>();
      const pages = paginateListAccountsForProvisionedPermissionSet({ client: ssoAdmin }, { InstanceArn, PermissionSetArn });
      for await (const page of pages) for (const id of page.AccountIds ?? []) provisioned.add(id);
      for (const a of expected.filter((e) => e.permissionSet === permissionSet)) {
        assert.ok(provisioned.has(accountIds.get(a.accountName)!), `${permissionSet} not provisioned to ${a.accountName}`);
      }
    }
  });
});

describe('identity center: Viewer and Deployer see their account costs', () => {
  const teamAccounts = memberAccounts(config);
  const accountOf = (environment: string) => teamAccounts.find((a) => a.environment === environment)!.name;
  const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

  test('both can read budgets in every team account', async () => {
    for (const { name } of teamAccounts) {
      for (const role of ['Viewer', 'Deployer']) {
        const budgets = new BudgetsClient({ region, credentials: ssoRoleCredentials(accountIds.get(name)!, role) });
        await budgets.send(new DescribeBudgetsCommand({ AccountId: accountIds.get(name)! }));
      }
    }
  });

  // Cost Explorer API calls cost $0.01 each, so each permission set is checked in one account only.
  for (const [role, environment] of [['Viewer', 'dev'], ['Deployer', 'prd']]) {
    test(`${role} can query Cost Explorer (${environment})`, async () => {
      const credentials = ssoRoleCredentials(accountIds.get(accountOf(environment))!, role);
      const query = new GetCostAndUsageCommand({
        TimePeriod: { Start: day(-7), End: day(0) },
        Granularity: 'MONTHLY',
        Metrics: ['UnblendedCost'],
      });
      // New accounts have no cost data yet; DataUnavailable still means the call was authorized.
      assert.match(await errorName(() => new CostExplorerClient({ region, credentials }).send(query)), /^(no error|DataUnavailableException)$/);
    });
  }

  test('neither can change budgets or Cost Explorer settings', async () => {
    const accountId = accountIds.get(accountOf('dev'))!;
    for (const role of ['Viewer', 'Deployer']) {
      const credentials = ssoRoleCredentials(accountId, role);
      // The targets do not exist, so even a wrongly allowed call would fail with NotFound and change nothing.
      const deleteBudget = () =>
        new BudgetsClient({ region, credentials }).send(new DeleteBudgetCommand({ AccountId: accountId, BudgetName: 'lz-verify-missing' }));
      const deleteMonitor = () =>
        new CostExplorerClient({ region, credentials }).send(
          new DeleteAnomalyMonitorCommand({ MonitorArn: `arn:aws:ce::${accountId}:anomalymonitor/00000000-0000-0000-0000-000000000000` }),
        );
      assert.equal(await errorName(deleteBudget), 'AccessDeniedException', `${role} budgets:DeleteBudget`);
      assert.equal(await errorName(deleteMonitor), 'AccessDeniedException', `${role} ce:DeleteAnomalyMonitor`);
    }
  });
});
