import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { App } from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import { AGENTCORE_BASELINE_STACK_SET_NAME, CONFIG_SERVICE_ROLE_STACK_SET_NAME, agentCoreConfig, configBucketName } from '../../config/agentcore';
import {
  ACCESS_ANALYZER_NAME,
  ALERTS_TOPIC_NAME,
  CDK_QUALIFIER,
  COST_ANOMALY_SUBSCRIPTION_NAME,
  ORGANIZATION_BUDGET_NAME,
  ORGANIZATION_TRAIL_NAME,
  WORKLOAD_BOUNDARY_NAME,
  accountAssignments,
  landingZoneConfig,
  logBucketName,
  memberAccounts,
  organizationalUnitPaths,
} from '../../config/landing-zone';
import { memberAccountBudgetName } from '../../lib/accounts-stack';
import { CHECKS } from '../../lib/agentcore-evaluator/handler';
import { PERMISSION_SETS } from '../../lib/identity-center-stack';
import { buildLandingZone } from '../../lib/landing-zone';
import { ROOT_ACCESS_FEATURES, TRUSTED_SERVICE_PRINCIPALS } from '../../lib/organization-services-stack';
import { CDK_BOOTSTRAP_TEMPLATE_PATH } from '../../lib/workload-baseline-stack';
import {
  CICD_ONLY_PERMISSION_SETS,
  CICD_ONLY_POLICY,
  PLATFORM_PRINCIPALS,
  WORKLOAD_GUARDRAILS_POLICY,
} from '../../lib/service-control-policies-stack';
import { parse as parseYaml } from 'yaml';

// Same feature flags and bootstrap qualifier as `cdk synth`.
const { context } = JSON.parse(readFileSync('cdk.json', 'utf8'));
const stacks = buildLandingZone(new App({ context }), landingZoneConfig, agentCoreConfig);
const allStacks = Object.values(stacks);

describe('all stacks', () => {
  test('are pinned to the management account and home region', () => {
    for (const stack of allStacks) {
      assert.equal(stack.account, '537184156408', stack.stackName);
      assert.equal(stack.region, 'us-east-1', stack.stackName);
    }
  });

  test('synthesize without errors or warnings', () => {
    for (const stack of allStacks) {
      Annotations.fromStack(stack).hasNoError('*', Match.anyValue());
      Annotations.fromStack(stack).hasNoWarning('*', Match.anyValue());
    }
  });

  test('use the "lz" bootstrap qualifier', () => {
    for (const stack of allStacks) {
      const { Parameters } = Template.fromStack(stack).toJSON();
      assert.equal(Parameters.BootstrapVersion.Default, '/cdk-bootstrap/lz/version', stack.stackName);
    }
  });
});

describe('lz-organization', () => {
  const template = Template.fromStack(stacks.organization);

  test('creates an all-features organization that is never deleted', () => {
    template.resourceCountIs('AWS::Organizations::Organization', 1);
    template.hasResource('AWS::Organizations::Organization', {
      Properties: { FeatureSet: 'ALL' },
      DeletionPolicy: 'Retain',
      UpdateReplacePolicy: 'Retain',
    });
    assert.equal(stacks.organization.terminationProtection, true);
  });

  test('creates exactly the expected OU tree', () => {
    const [orgLogicalId] = Object.keys(template.findResources('AWS::Organizations::Organization'));
    const ous = template.findResources('AWS::Organizations::OrganizationalUnit');

    const pathOf = (logicalId: string): string => {
      const { Name, ParentId } = ous[logicalId].Properties;
      const [parentLogicalId, attribute] = ParentId['Fn::GetAtt'];
      if (parentLogicalId === orgLogicalId) {
        assert.equal(attribute, 'RootId');
        return Name;
      }
      return `${pathOf(parentLogicalId)}/${Name}`;
    };

    const actual = Object.keys(ous).map(pathOf).sort();
    assert.deepEqual(actual, organizationalUnitPaths(landingZoneConfig).sort());
    assert.ok(actual.includes('Workloads/team-a/prd'));
    assert.ok(Object.values(ous).every((ou) => ou.DeletionPolicy === 'Retain'));
  });

  test('exposes an OU id for every path', () => {
    assert.deepEqual([...stacks.organization.ouIds.keys()].sort(), organizationalUnitPaths(landingZoneConfig).sort());
  });
});

describe('lz-organization-services', () => {
  const template = Template.fromStack(stacks.organizationServices);
  const customResources = Object.values(template.findResources('Custom::AWS')).map((r) => r.Properties);
  const findCall = (action: string) => customResources.find((p) => JSON.stringify(p.Create).includes(action));

  test('only creates, never updates or deletes, organization settings', () => {
    assert.equal(customResources.length, 3 + TRUSTED_SERVICE_PRINCIPALS.length + ROOT_ACCESS_FEATURES.length);
    for (const props of customResources) {
      assert.equal(props.Delete, undefined);
      assert.equal(props.Update, undefined);
    }
  });

  test('enables the SCP policy type on the organization root', () => {
    const props = findCall('enablePolicyType');
    assert.ok(props);
    const create = JSON.stringify(props.Create);
    assert.match(create, /SERVICE_CONTROL_POLICY/);
    assert.match(create, /lz-organization/, 'RootId must come from the lz-organization stack');
  });

  test('activates StackSets trusted access', () => {
    assert.ok(findCall('activateOrganizationsAccess'));
  });

  test('enables Service Catalog organizations access (portfolio sharing with OUs)', () => {
    const props = findCall('enableAWSOrganizationsAccess');
    assert.ok(props);
    assert.equal(JSON.parse(props.Create).service, 'ServiceCatalog');
  });

  test('enables trusted access for CloudTrail, Access Analyzer, IAM and Config organization rules', () => {
    const enabled = customResources
      .filter((p) => typeof p.Create === 'string')
      .map((p) => JSON.parse(p.Create))
      .filter((call) => call.action === 'enableAWSServiceAccess')
      .map((call) => call.parameters.ServicePrincipal);
    assert.deepEqual(enabled.sort(), [
      'access-analyzer.amazonaws.com',
      'cloudtrail.amazonaws.com',
      'config-multiaccountsetup.amazonaws.com',
      'iam.amazonaws.com',
    ]);
  });

  test('centralizes member root access after IAM trusted access is enabled', () => {
    const resources = template.findResources('Custom::AWS');
    const [iamTrustedAccess] = Object.entries(resources).find(([, r]) => /iam\.amazonaws\.com/.test(JSON.stringify(r.Properties.Create)))!;
    const calls = Object.values(resources)
      .filter((r) => typeof r.Properties.Create === 'string')
      .map((r) => ({ call: JSON.parse(r.Properties.Create), dependsOn: r.DependsOn ?? [] }))
      .filter(({ call }) => call.service === 'IAM');
    assert.deepEqual(calls.map(({ call }) => call.action).sort(), [
      'enableOrganizationsRootCredentialsManagement',
      'enableOrganizationsRootSessions',
    ]);
    for (const { call, dependsOn } of calls) assert.ok(dependsOn.includes(iamTrustedAccess), call.action);
  });

  test('custom resource role can only write to the root and the StackSets and Service Catalog service-linked roles', () => {
    const statements = Object.values(template.findResources('AWS::IAM::Policy')).flatMap(
      (p) => p.Properties.PolicyDocument.Statement,
    );
    const writes = statements.flatMap((s: { Action: string | string[]; Resource: unknown }) =>
      [s.Action].flat().filter((a) => !/:(Describe|List|Get)/.test(a)).map((a) => ({ a, r: JSON.stringify(s.Resource) })),
    );
    for (const { a, r } of writes) {
      if (a === 'organizations:EnablePolicyType') assert.match(r, /:root\/\*/);
      else if (/^iam:EnableOrganizationsRoot(CredentialsManagement|Sessions)$/.test(a)) continue;
      else if (a.startsWith('iam:')) {
        assert.doesNotMatch(r, /"\*"/, `${a} must be scoped`);
        for (const role of r.match(/role\/[^"]+/g)!) {
          assert.match(role, /^role\/(AWSServiceRoleForCloudFormationStackSetsOrgAdmin|aws-service-role\/stacksets\.cloudformation\.amazonaws\.com\/\*|AWSServiceRoleForServiceCatalogOrgsDataSync|aws-service-role\/orgsdatasync\.servicecatalog\.amazonaws\.com\/\*)$/);
        }
      } else assert.ok(
        ['cloudformation:ActivateOrganizationsAccess', 'organizations:EnableAWSServiceAccess', 'servicecatalog:EnableAWSOrganizationsAccess'].includes(a),
        `unexpected write action ${a}`,
      );
    }
  });

  test('custom resource logs are retained for a bounded time', () => {
    template.hasResourceProperties('AWS::Logs::LogGroup', { RetentionInDays: 30 });
  });
});

describe('lz-cost-alerts', () => {
  const template = Template.fromStack(stacks.costAlerts);

  test('alerts topic has an email subscription for the alert address', () => {
    template.hasResourceProperties('AWS::SNS::Topic', { TopicName: ALERTS_TOPIC_NAME });
    template.hasResourceProperties('AWS::SNS::Subscription', {
      Protocol: 'email',
      Endpoint: landingZoneConfig.alertEmail,
    });
  });

  test('topic policy lets Budgets, Cost Anomaly Detection and EventBridge publish only from this account', () => {
    for (const service of ['budgets.amazonaws.com', 'costalerts.amazonaws.com', 'events.amazonaws.com']) {
      template.hasResourceProperties('AWS::SNS::TopicPolicy', {
        PolicyDocument: {
          Statement: Match.arrayWith([
            Match.objectLike({
              Effect: 'Allow',
              Principal: { Service: service },
              Action: 'sns:Publish',
              Condition: { StringEquals: { 'aws:SourceAccount': '537184156408' } },
            }),
          ]),
        },
      });
    }
  });

  test('topic policy denies non-TLS publishing', () => {
    template.hasResourceProperties('AWS::SNS::TopicPolicy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({ Effect: 'Deny', Condition: { Bool: { 'aws:SecureTransport': 'false' } } }),
        ]),
      },
    });
  });

  test('organization budget is $50/month and notifies the topic at 50/80/100% actual and 100% forecast', () => {
    const budgets = Object.values(template.findResources('AWS::Budgets::Budget'));
    assert.equal(budgets.length, 1);
    const { Budget, NotificationsWithSubscribers } = budgets[0].Properties;
    assert.equal(Budget.BudgetName, ORGANIZATION_BUDGET_NAME);
    assert.deepEqual(Budget.BudgetLimit, { Amount: 50, Unit: 'USD' });
    assert.equal(Budget.TimeUnit, 'MONTHLY');
    assert.equal(Budget.CostFilters, undefined, 'organization budget must not be filtered');

    const thresholds = NotificationsWithSubscribers.map(
      (n: { Notification: { NotificationType: string; Threshold: number } }) =>
        `${n.Notification.NotificationType}:${n.Notification.Threshold}`,
    );
    assert.deepEqual(thresholds.sort(), ['ACTUAL:100', 'ACTUAL:50', 'ACTUAL:80', 'FORECASTED:100']);
    for (const n of NotificationsWithSubscribers) {
      assert.deepEqual(n.Subscribers.map((s: { SubscriptionType: string }) => s.SubscriptionType), ['SNS']);
    }
  });

  test('anomaly subscription alerts immediately on impact >= threshold', () => {
    template.resourceCountIs('AWS::CE::AnomalyMonitor', 0);
    const [sub] = Object.values(template.findResources('AWS::CE::AnomalySubscription'));
    assert.deepEqual(sub.Properties.MonitorArnList, [landingZoneConfig.servicesAnomalyMonitorArn]);
    assert.equal(sub.Properties.SubscriptionName, COST_ANOMALY_SUBSCRIPTION_NAME);
    assert.equal(sub.Properties.Frequency, 'IMMEDIATE');
    assert.equal(sub.Properties.Subscribers[0].Type, 'SNS');
    assert.deepEqual(JSON.parse(sub.Properties.ThresholdExpression).Dimensions.Values, ['5']);
  });

  test('budget and anomaly subscription wait for the topic policy', () => {
    const [policyId] = Object.keys(template.findResources('AWS::SNS::TopicPolicy'));
    for (const type of ['AWS::Budgets::Budget', 'AWS::CE::AnomalySubscription']) {
      const [resource] = Object.values(template.findResources(type));
      assert.ok(resource.DependsOn?.includes(policyId), `${type} must depend on ${policyId}`);
    }
  });
});

describe('lz-accounts', () => {
  const template = Template.fromStack(stacks.accounts);
  const accounts = template.findResources('AWS::Organizations::Account');
  const byName = new Map<string, Record<string, any>>(
    Object.entries(accounts).map(([id, r]) => [r.Properties.AccountName, { ...r, id }]),
  );

  test('creates one account per team environment', () => {
    assert.deepEqual(
      [...byName.keys()].sort(),
      ['team-a-dev', 'team-a-prd', 'team-a-stg', 'team-a-tooling'],
    );
    assert.equal(stacks.accounts.terminationProtection, true);
  });

  test('uses the confirmed root email for every account', () => {
    for (const name of byName.keys()) {
      assert.equal(byName.get(name)!.Properties.Email, `behbooei+lz-${name}@gmail.com`);
    }
  });

  test('places every account in its OU', () => {
    for (const member of memberAccounts(landingZoneConfig)) {
      const [parent] = byName.get(member.name)!.Properties.ParentIds;
      const ouLogicalPrefix = `Ou${member.ouPath.replaceAll('/', '').replaceAll('-', '')}Id`;
      assert.equal(parent['Fn::GetStackOutput'].StackName, 'lz-organization');
      assert.match(parent['Fn::GetStackOutput'].OutputName, new RegExp(`FnGetAtt${ouLogicalPrefix}[0-9A-F]{8}$`), member.name);
    }
  });

  test('accounts are never deleted or replaced by CloudFormation', () => {
    for (const account of byName.values()) {
      assert.equal(account.DeletionPolicy, 'Retain');
      assert.equal(account.UpdateReplacePolicy, 'Retain');
      assert.equal(account.Properties.RoleName, 'OrganizationAccountAccessRole');
    }
  });

  test('accounts are created one at a time', () => {
    const ordered = memberAccounts(landingZoneConfig).map((m) => byName.get(m.name)!);
    assert.equal(ordered[0].DependsOn, undefined);
    for (let i = 1; i < ordered.length; i++) {
      assert.deepEqual(ordered[i].DependsOn, [ordered[i - 1].id]);
    }
  });

  test('each account has a monthly budget filtered to that account ($40 for team-a-dev, $10 otherwise)', () => {
    const budgets = Object.values(template.findResources('AWS::Budgets::Budget'));
    assert.equal(budgets.length, byName.size);
    for (const [name, account] of byName) {
      const budget = budgets.find((b) => b.Properties.Budget.BudgetName === memberAccountBudgetName(name));
      assert.ok(budget, name);
      assert.deepEqual(budget.Properties.Budget.BudgetLimit, { Amount: name === 'team-a-dev' ? 40 : 10, Unit: 'USD' });
      assert.deepEqual(budget.Properties.Budget.CostFilters, { LinkedAccount: [{ 'Fn::GetAtt': [account.id, 'AccountId'] }] });
      for (const n of budget.Properties.NotificationsWithSubscribers) {
        assert.equal(n.Subscribers[0].SubscriptionType, 'SNS');
        assert.equal(n.Subscribers[0].Address['Fn::GetStackOutput'].StackName, 'lz-cost-alerts');
      }
    }
  });
});

describe('lz-identity-center', () => {
  const template = Template.fromStack(stacks.identityCenter);
  const sets = new Map<string, Record<string, any>>(
    Object.values(template.findResources('AWS::SSO::PermissionSet')).map((r) => [r.Properties.Name, r.Properties]),
  );
  const actionsOf = (name: string): string[] =>
    (sets.get(name)!.InlinePolicy?.Statement ?? []).flatMap((s: { Action: string[] }) => s.Action);

  test('defines Viewer, Deployer, DevPowerUser and PlatformAdmin in the configured instance', () => {
    assert.deepEqual([...sets.keys()].sort(), ['Deployer', 'DevPowerUser', 'PlatformAdmin', 'Viewer']);
    for (const set of sets.values()) assert.equal(set.InstanceArn, landingZoneConfig.identityCenter.instanceArn);
  });

  test('session lengths shrink as privilege grows', () => {
    assert.equal(sets.get('Viewer')!.SessionDuration, 'PT8H');
    assert.equal(sets.get('Deployer')!.SessionDuration, 'PT4H');
    assert.equal(sets.get('DevPowerUser')!.SessionDuration, 'PT4H');
    assert.equal(sets.get('PlatformAdmin')!.SessionDuration, 'PT1H');
  });

  test('Viewer has only read actions', () => {
    assert.deepEqual(sets.get('Viewer')!.ManagedPolicies, [
      'arn:aws:iam::aws:policy/job-function/ViewOnlyAccess',
      'arn:aws:iam::aws:policy/AWSBillingReadOnlyAccess',
    ]);
    for (const action of actionsOf('Viewer')) {
      assert.match(action.split(':')[1], /^(Describe|List|Get|BatchGet|Scan|Search|View|FilterLogEvents|StartQuery|StopQuery)/, action);
    }
  });

  test('Viewer and Deployer can read their account costs but not change billing', () => {
    for (const name of ['Viewer', 'Deployer']) {
      assert.ok(sets.get(name)!.ManagedPolicies.includes('arn:aws:iam::aws:policy/AWSBillingReadOnlyAccess'), name);
      const statements = sets.get(name)!.InlinePolicy.Statement.filter((s: { Sid: string }) => ['ReadCosts', 'ReadNotifications'].includes(s.Sid));
      assert.equal(statements.length, 2, name);
      const actions = statements.flatMap((s: { Action: string[] }) => s.Action);
      assert.ok(actions.includes('ce:Get*'), `${name}: Cost Explorer forecasts, anomalies and RI/SP reports`);
      for (const action of actions) {
        assert.match(action, /^(ce|budgets|bcm-dashboards|bcm-recommended-actions|health|notifications):(Describe|List|Get)/, `${name} ${action}`);
      }
    }
  });

  test('Deployer cannot change resources directly, only through cdk-lz roles, catalog products or by pushing code', () => {
    assert.deepEqual(sets.get('Deployer')!.ManagedPolicies, [
      'arn:aws:iam::aws:policy/job-function/ViewOnlyAccess',
      'arn:aws:iam::aws:policy/AWSBillingReadOnlyAccess',
    ]);
    const statements = sets.get('Deployer')!.InlinePolicy.Statement;
    const assume = statements.find((s: { Sid: string }) => s.Sid === 'UseCdkRoles');
    assert.equal(assume.Resource, 'arn:aws:iam::*:role/cdk-lz-*');
    const writes = actionsOf('Deployer').filter((a) => !/^[a-z0-9-]+:(Describe|List|Get|BatchGet|Scan|Search|View)/.test(a));
    assert.deepEqual(
      writes.filter((a) => !a.startsWith('codepipeline:') && !a.startsWith('cloudformation:') && !a.startsWith('logs:')),
      [
        'codecommit:GitPull',
        'codecommit:GitPush',
        'sts:AssumeRole',
        'sts:TagSession',
        'servicecatalog:ProvisionProduct',
        'servicecatalog:UpdateProvisionedProduct',
        'servicecatalog:TerminateProvisionedProduct',
      ],
    );
    assert.ok(!writes.some((a) => /cloudformation:(Create|Update|Delete|Execute)/.test(a)));
    const manage = statements.find((s: { Sid: string }) => s.Sid === 'ManageProvisionedProducts');
    assert.deepEqual(manage.Condition, { StringEquals: { 'servicecatalog:roleLevel': 'self' } });
  });

  test('only PlatformAdmin has AdministratorAccess', () => {
    for (const [name, definition] of Object.entries(PERMISSION_SETS)) {
      assert.equal(definition.managedPolicies.includes('arn:aws:iam::aws:policy/AdministratorAccess'), name === 'PlatformAdmin', name);
    }
  });

  test('DevPowerUser is PowerUser plus role and policy management, capped by the workload boundary', () => {
    const set = sets.get('DevPowerUser')!;
    assert.deepEqual(set.ManagedPolicies, ['arn:aws:iam::aws:policy/PowerUserAccess']);
    assert.deepEqual(set.PermissionsBoundary, { CustomerManagedPolicyReference: { Name: WORKLOAD_BOUNDARY_NAME } });
    const actions = actionsOf('DevPowerUser');
    assert.ok(actions.every((a) => a.startsWith('iam:')), 'inline policy only adds IAM');
    assert.ok(!actions.includes('iam:*'));
    for (const action of ['iam:CreateUser', 'iam:CreateAccessKey', 'iam:CreateLoginProfile', 'iam:DeleteRolePermissionsBoundary']) {
      assert.ok(!actions.includes(action), action);
    }
  });

  test('only DevPowerUser has a permissions boundary', () => {
    for (const [name, set] of sets) assert.equal(set.PermissionsBoundary !== undefined, name === 'DevPowerUser', name);
  });
});

describe('lz-identity-center-access', () => {
  const template = Template.fromStack(stacks.identityCenterAccess);
  const assignments = Object.values(template.findResources('AWS::SSO::Assignment')).map((r) => r.Properties);
  const permissionSetOf = (a: Record<string, any>) =>
    a.PermissionSetArn['Fn::GetStackOutput'].OutputName.match(/PermissionSet(Viewer|Deployer|DevPowerUser|PlatformAdmin)PermissionSetArn/)[1];

  test('creates one assignment per configured user, account and access level', () => {
    assert.equal(assignments.length, accountAssignments(landingZoneConfig).length);
    for (const a of assignments) {
      assert.equal(a.PrincipalType, 'USER');
      assert.equal(a.TargetType, 'AWS_ACCOUNT');
      assert.equal(a.PrincipalId['Fn::GetAtt'][1], 'UserId');
    }
  });

  test('PlatformAdmin is assigned only in the management account, and nothing else is', () => {
    for (const a of assignments) {
      const inManagement = a.TargetId === landingZoneConfig.managementAccountId;
      assert.equal(permissionSetOf(a) === 'PlatformAdmin', inManagement, JSON.stringify(a.TargetId));
      if (!inManagement) assert.equal(a.TargetId['Fn::GetStackOutput'].StackName, 'lz-accounts');
    }
  });

  test('DevPowerUser is assigned only in dev accounts', () => {
    const devPowerUser = assignments.filter((a) => permissionSetOf(a) === 'DevPowerUser');
    assert.ok(devPowerUser.length > 0);
    for (const a of devPowerUser) assert.match(a.TargetId['Fn::GetStackOutput'].OutputName, /Account[a-z]+dev/);
  });

  test('defines each user in the identity store, retained if removed from config', () => {
    const users = Object.values(template.findResources('AWS::IdentityStore::User'));
    assert.equal(users.length, landingZoneConfig.identityCenter.users.length);
    for (const user of users) {
      const expected = landingZoneConfig.identityCenter.users.find((u) => u.userName === user.Properties.UserName)!;
      assert.equal(user.DeletionPolicy, 'Retain');
      assert.equal(user.Properties.IdentityStoreId, landingZoneConfig.identityCenter.identityStoreId);
      assert.deepEqual(user.Properties.Emails, [{ Value: expected.email, Primary: true }]);
    }
  });

  test('assignments take user ids from a read-only lookup that runs after the user exists', () => {
    const lookups = Object.values(template.findResources('Custom::AWS'));
    assert.equal(lookups.length, landingZoneConfig.identityCenter.users.length);
    for (const lookup of lookups) {
      const call = JSON.parse(lookup.Properties.Create);
      assert.equal(call.action, 'getUserId');
      assert.equal(call.parameters.IdentityStoreId, landingZoneConfig.identityCenter.identityStoreId);
      assert.equal(lookup.Properties.Delete, undefined);
      assert.ok(lookup.DependsOn.some((id: string) => id.startsWith('IdentityStoreUser')), JSON.stringify(lookup.DependsOn));
    }
    const policies = Object.values(template.findResources('AWS::IAM::Policy'));
    const actions = policies.flatMap((p) => p.Properties.PolicyDocument.Statement.flatMap((s: { Action: string | string[] }) => s.Action));
    assert.deepEqual([...new Set(actions)], ['identitystore:GetUserId']);
  });
});

describe('lz-security-baseline', () => {
  const template = Template.fromStack(stacks.securityBaseline);
  const [bucketId, bucket] = Object.entries(template.findResources('AWS::S3::Bucket'))[0];
  const [policyId, bucketPolicy] = Object.entries(template.findResources('AWS::S3::BucketPolicy'))[0];
  const [trail] = Object.values(template.findResources('AWS::CloudTrail::Trail'));
  const statements: Record<string, any>[] = bucketPolicy.Properties.PolicyDocument.Statement;
  const trailArn = `arn:aws:cloudtrail:us-east-1:537184156408:trail/${ORGANIZATION_TRAIL_NAME}`;
  const rules = new Map<string, Record<string, any>>(
    Object.values(template.findResources('AWS::Events::Rule')).map((r) => [r.Properties.Name, r.Properties]),
  );

  test('log bucket is private, encrypted, TLS-only, versioned and retained', () => {
    assert.equal(stacks.securityBaseline.terminationProtection, true);
    template.resourceCountIs('AWS::S3::Bucket', 1);
    assert.equal(bucket.Properties.BucketName, logBucketName(landingZoneConfig));
    assert.equal(bucket.DeletionPolicy, 'Retain');
    assert.deepEqual(bucket.Properties.PublicAccessBlockConfiguration, {
      BlockPublicAcls: true,
      BlockPublicPolicy: true,
      IgnorePublicAcls: true,
      RestrictPublicBuckets: true,
    });
    assert.deepEqual(bucket.Properties.OwnershipControls, { Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }] });
    assert.equal(bucket.Properties.BucketEncryption.ServerSideEncryptionConfiguration[0].ServerSideEncryptionByDefault.SSEAlgorithm, 'AES256');
    assert.deepEqual(bucket.Properties.VersioningConfiguration, { Status: 'Enabled' });
    assert.ok(statements.some((s) => s.Effect === 'Deny' && s.Condition?.Bool?.['aws:SecureTransport'] === 'false'));
  });

  test('logs are immutable for 1 day and fully gone after 3 days', () => {
    assert.deepEqual(bucket.Properties.ObjectLockConfiguration, {
      ObjectLockEnabled: 'Enabled',
      Rule: { DefaultRetention: { Mode: 'COMPLIANCE', Days: 1 } },
    });
    assert.deepEqual(bucket.Properties.LifecycleConfiguration.Rules, [
      {
        Id: 'expire-logs',
        Status: 'Enabled',
        ExpirationInDays: 3,
        NoncurrentVersionExpiration: { NoncurrentDays: 1 },
        AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 },
      },
      { Id: 'remove-expired-delete-markers', Status: 'Enabled', ExpiredObjectDeleteMarker: true },
    ]);
  });

  test('only the organization trail can write to the bucket, and only under AWSLogs/', () => {
    const allows = statements.filter((s) => s.Effect === 'Allow');
    assert.deepEqual(allows.map((s) => s.Principal), [{ Service: 'cloudtrail.amazonaws.com' }, { Service: 'cloudtrail.amazonaws.com' }]);
    for (const s of allows) assert.equal(s.Condition.StringEquals['aws:SourceArn'], trailArn, s.Sid);
    const write = allows.find((s) => s.Action === 's3:PutObject')!;
    assert.equal(write.Condition.StringEquals['s3:x-amz-acl'], 'bucket-owner-full-control');
    const paths = JSON.stringify(write.Resource);
    assert.match(paths, /\/AWSLogs\/537184156408\/\*/);
    assert.match(paths, /"\/AWSLogs\/",\{"Fn::GetStackOutput":\{"StackName":"lz-organization".*OrganizationId/);
    assert.deepEqual(bucketPolicy.Properties.Bucket, { Ref: bucketId });
  });

  test('organization trail logs all management events in every region with validation, no data events', () => {
    assert.equal(trail.Properties.TrailName, ORGANIZATION_TRAIL_NAME);
    assert.deepEqual(trail.Properties.S3BucketName, { Ref: bucketId });
    for (const flag of ['IsLogging', 'IsOrganizationTrail', 'IsMultiRegionTrail', 'IncludeGlobalServiceEvents', 'EnableLogFileValidation']) {
      assert.equal(trail.Properties[flag], true, flag);
    }
    assert.deepEqual(trail.Properties.EventSelectors, [{ ReadWriteType: 'All', IncludeManagementEvents: true }]);
    assert.equal(trail.Properties.AdvancedEventSelectors, undefined);
    assert.ok(trail.DependsOn?.includes(policyId), 'trail must wait for the bucket policy');
  });

  test('organization-wide access analyzer', () => {
    template.resourceCountIs('AWS::AccessAnalyzer::Analyzer', 1);
    template.hasResourceProperties('AWS::AccessAnalyzer::Analyzer', { AnalyzerName: ACCESS_ANALYZER_NAME, Type: 'ORGANIZATION' });
  });

  test('analyzer only archives Identity Center roles trusting its own SAML provider', () => {
    const [analyzer] = Object.values(template.findResources('AWS::AccessAnalyzer::Analyzer'));
    assert.deepEqual(analyzer.Properties.ArchiveRules, [
      {
        RuleName: 'identity-center-roles',
        Filter: [
          { Property: 'resourceType', Eq: ['AWS::IAM::Role'] },
          { Property: 'resource', Contains: [':role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_'] },
          { Property: 'principal.Federated', Contains: [':saml-provider/AWSSSO_'] },
          { Property: 'isPublic', Eq: ['false'] },
        ],
      },
    ]);
  });

  test('five alert rules publish to the shared alerts topic without changing its policy', () => {
    assert.deepEqual([...rules.keys()].sort(), [
      'lz-access-analyzer-findings',
      'lz-audit-tampering',
      'lz-organization-changes',
      'lz-root-access',
      'lz-root-activity',
    ]);
    for (const [name, rule] of rules) {
      assert.equal(rule.State, 'ENABLED', name);
      assert.deepEqual(rule.Targets, [{ Arn: `arn:aws:sns:us-east-1:537184156408:${ALERTS_TOPIC_NAME}`, Id: 'Target0' }], name);
    }
    template.resourceCountIs('AWS::SNS::TopicPolicy', 0);
  });

  test('root access rule watches root sessions and centralized root access being turned off', () => {
    assert.deepEqual(rules.get('lz-root-access')!.EventPattern, {
      'detail-type': ['AWS API Call via CloudTrail'],
      detail: {
        $or: [
          { eventSource: ['sts.amazonaws.com'], eventName: ['AssumeRoot'] },
          {
            eventSource: ['iam.amazonaws.com'],
            eventName: ['DisableOrganizationsRootCredentialsManagement', 'DisableOrganizationsRootSessions'],
          },
        ],
      },
    });
  });

  test('root rule ignores AWS service actions on behalf of root', () => {
    const { detail } = rules.get('lz-root-activity')!.EventPattern;
    assert.deepEqual(detail.userIdentity, { type: ['Root'], invokedBy: [{ exists: false }] });
  });

  test('audit tampering rule only watches the log bucket for S3 changes', () => {
    const s3 = rules.get('lz-audit-tampering')!.EventPattern.detail.$or.find((p: any) => p.eventSource[0] === 's3.amazonaws.com');
    assert.deepEqual(s3.requestParameters, { bucketName: [logBucketName(landingZoneConfig)] });
  });

  test('deploys after trusted access is enabled and the alerts topic exists', () => {
    const deps = stacks.securityBaseline.dependencies.map((s) => s.stackName).sort();
    assert.deepEqual(deps, ['lz-cost-alerts', 'lz-organization', 'lz-organization-services']);
  });
});

describe('lz-workload-baseline', () => {
  const template = Template.fromStack(stacks.workloadBaseline);
  const stackSets = template.findResources('AWS::CloudFormation::StackSet');
  const stackSetNamed = (name: string) =>
    Object.values(stackSets).find((r: any) => r.Properties.StackSetName === name)!.Properties;
  const stackSet = stackSetNamed('lz-team-a-workload-baseline');
  const body = JSON.parse(stackSet.TemplateBody);
  const upstreamYaml = readFileSync('node_modules/aws-cdk/lib/api/bootstrap/bootstrap-template.yaml', 'utf8');
  const upstream = parseYaml(upstreamYaml);
  const boundary = body.Resources.WorkloadBoundary;
  const statement = (sid: string) => boundary.Properties.PolicyDocument.Statement.find((s: any) => s.Sid === sid);
  const accountArn = (resource: string) => ({ 'Fn::Sub': `arn:\${AWS::Partition}:iam::\${AWS::AccountId}:${resource}` });
  const boundaryArn = accountArn(`policy/${WORKLOAD_BOUNDARY_NAME}`);

  test('vendored bootstrap template is identical to the one shipped with the CDK CLI', () => {
    assert.equal(readFileSync(CDK_BOOTSTRAP_TEMPLATE_PATH, 'utf8'), upstreamYaml);
  });

  test('uses the same qualifier as cdk.json', () => {
    assert.equal(CDK_QUALIFIER, context['@aws-cdk/core:bootstrapQualifier']);
  });

  test('creates one service-managed, auto-deploying StackSet per team targeting the team OU', () => {
    assert.equal(Object.keys(stackSets).length, 2 * landingZoneConfig.teams.length);
    assert.ok(stackSet);
    assert.equal(stackSet.PermissionModel, 'SERVICE_MANAGED');
    assert.deepEqual(stackSet.AutoDeployment, { Enabled: true, RetainStacksOnAccountRemoval: false });
    assert.deepEqual(stackSet.Capabilities, ['CAPABILITY_NAMED_IAM']);
    const crossStack = (stackName: string, output: RegExp) => ({
      'Fn::GetStackOutput': { StackName: stackName, Region: 'us-east-1', OutputName: Match.stringLikeRegexp(output.source) },
    });
    template.hasResourceProperties('AWS::CloudFormation::StackSet', {
      StackInstancesGroup: [
        {
          DeploymentTargets: { OrganizationalUnitIds: [crossStack('lz-organization', /^PublishOutputFnGetAttOuWorkloadsteamaId/)] },
          Regions: ['us-east-1'],
        },
      ],
    });
  });

  test('trusts only the team tooling account, bounds the execution role and creates no KMS key', () => {
    const params = Object.fromEntries(stackSet.Parameters.map((p: any) => [p.ParameterKey, p.ParameterValue]));
    const tooling = params.TrustedAccounts;
    assert.equal(tooling['Fn::GetStackOutput'].StackName, 'lz-accounts');
    assert.match(tooling['Fn::GetStackOutput'].OutputName, /^PublishOutputFnGetAttAccountteamatoolingAccountId/);
    assert.deepEqual(params, {
      Qualifier: 'lz',
      TrustedAccounts: tooling,
      TrustedAccountsForLookup: tooling,
      CloudFormationExecutionPolicies: 'arn:aws:iam::aws:policy/AdministratorAccess',
      InputPermissionsBoundary: WORKLOAD_BOUNDARY_NAME,
      FileAssetsBucketKmsKeyId: 'AWS_MANAGED_KEY',
      BootstrapVariant: `Landing zone: CDK default resources with ${WORKLOAD_BOUNDARY_NAME}`,
    });
    for (const name of Object.keys(params)) assert.ok(body.Parameters[name], `template has parameter ${name}`);
  });

  test('template body fits the inline StackSet limit', () => {
    assert.ok(Buffer.byteLength(stackSet.TemplateBody) <= 51_200, `${Buffer.byteLength(stackSet.TemplateBody)} bytes`);
  });

  test('keeps every upstream resource unchanged except the execution role ordering', () => {
    const { WorkloadBoundary, ...resources } = body.Resources;
    assert.ok(WorkloadBoundary);
    const { DependsOn, ...execRole } = resources.CloudFormationExecutionRole;
    assert.deepEqual(DependsOn, ['WorkloadBoundary']);
    assert.deepEqual({ ...resources, CloudFormationExecutionRole: execRole }, upstream.Resources);
    assert.deepEqual(body.Parameters, upstream.Parameters);
    assert.deepEqual(body.Conditions, upstream.Conditions);
    assert.deepEqual(body.Outputs, upstream.Outputs);
  });

  test('boundary is a named managed policy that allows within it', () => {
    assert.equal(boundary.Type, 'AWS::IAM::ManagedPolicy');
    assert.equal(boundary.Properties.ManagedPolicyName, WORKLOAD_BOUNDARY_NAME);
    assert.deepEqual(statement('AllowWithinBoundary'), { Sid: 'AllowWithinBoundary', Effect: 'Allow', Action: '*', Resource: '*' });
  });

  test('boundary denies roles without the boundary and removing or changing it', () => {
    assert.deepEqual(statement('DenyRolesWithoutBoundary'), {
      Sid: 'DenyRolesWithoutBoundary',
      Effect: 'Deny',
      Action: ['iam:CreateRole', 'iam:PutRolePermissionsBoundary'],
      Resource: '*',
      Condition: { StringNotEquals: { 'iam:PermissionsBoundary': boundaryArn } },
    });
    assert.equal(statement('DenyBoundaryRemoval').Effect, 'Deny');
    assert.deepEqual(statement('DenyBoundaryRemoval').Action, ['iam:DeleteRolePermissionsBoundary', 'iam:DeleteUserPermissionsBoundary']);
    assert.equal(statement('DenyBoundaryChanges').Effect, 'Deny');
    assert.deepEqual(statement('DenyBoundaryChanges').Resource, boundaryArn);
    for (const action of ['iam:CreatePolicyVersion', 'iam:DeletePolicy', 'iam:SetDefaultPolicyVersion']) {
      assert.ok(statement('DenyBoundaryChanges').Action.includes(action), action);
    }
  });

  test('boundary denies IAM users and changes to platform roles', () => {
    assert.deepEqual(statement('DenyIamUsers').Action, ['iam:CreateUser', 'iam:CreateAccessKey', 'iam:CreateLoginProfile']);
    const protect = statement('ProtectPlatformRoles');
    assert.equal(protect.Effect, 'Deny');
    assert.deepEqual(
      protect.Resource,
      ['cdk-lz-*', 'OrganizationAccountAccessRole', 'aws-reserved/*', 'stacksets-exec-*', 'lz-catalog-*'].map((r) => accountArn(`role/${r}`)),
    );
    for (const action of ['iam:UpdateAssumeRolePolicy', 'iam:AttachRolePolicy', 'iam:PutRolePolicy', 'iam:DeleteRole']) {
      assert.ok(protect.Action.includes(action), action);
    }
  });

  describe('tooling baseline', () => {
    const tooling = stackSetNamed('lz-team-a-tooling-baseline');
    const toolingBody = JSON.parse(tooling.TemplateBody);
    const launchRole = toolingBody.Resources.CatalogLaunchRole.Properties;
    const launchStatements: any[] = launchRole.Policies[0].PolicyDocument.Statement;
    const launchStatement = (sid: string) => launchStatements.find((s) => s.Sid === sid);

    test('is a second auto-deploying StackSet per team that targets only the tooling OU, after the workload baseline', () => {
      assert.equal(tooling.PermissionModel, 'SERVICE_MANAGED');
      assert.deepEqual(tooling.AutoDeployment, { Enabled: true, RetainStacksOnAccountRemoval: false });
      assert.deepEqual(tooling.Capabilities, ['CAPABILITY_NAMED_IAM']);
      const [target] = tooling.StackInstancesGroup[0].DeploymentTargets.OrganizationalUnitIds;
      assert.equal(target['Fn::GetStackOutput'].StackName, 'lz-organization');
      assert.match(target['Fn::GetStackOutput'].OutputName, /^PublishOutputFnGetAttOuWorkloadsteamatoolingId/);
      const [resource] = Object.entries(stackSets).filter(([, r]: any) => r.Properties === tooling);
      const [workloadLogicalId] = Object.entries(stackSets).find(([, r]: any) => r.Properties === stackSet)!;
      assert.deepEqual(resource[1].DependsOn, [workloadLogicalId]);
    });

    test('publishes the team and its dev, stg and prd account ids as /lz parameters', () => {
      const params = Object.fromEntries(tooling.Parameters.map((p: any) => [p.ParameterKey, p.ParameterValue]));
      assert.equal(params.TeamName, 'team-a');
      for (const env of ['Dev', 'Stg', 'Prd']) {
        assert.equal(params[`${env}AccountId`]['Fn::GetStackOutput'].StackName, 'lz-accounts');
        assert.match(params[`${env}AccountId`]['Fn::GetStackOutput'].OutputName, new RegExp(`^PublishOutputFnGetAttAccountteama${env.toLowerCase()}AccountId`));
      }
      const names = Object.values(toolingBody.Resources)
        .filter((r: any) => r.Type === 'AWS::SSM::Parameter')
        .map((r: any) => r.Properties.Name)
        .sort();
      assert.deepEqual(names, ['/lz/accounts/dev', '/lz/accounts/prd', '/lz/accounts/stg', '/lz/team']);
    });

    test('launch role is bounded, trusted only by Service Catalog in its own account and named like a protected role', () => {
      assert.equal(launchRole.RoleName, 'lz-catalog-launch');
      assert.deepEqual(launchRole.PermissionsBoundary, boundaryArn);
      const [trust] = launchRole.AssumeRolePolicyDocument.Statement;
      assert.deepEqual(trust.Principal, { Service: 'servicecatalog.amazonaws.com' });
      assert.deepEqual(trust.Condition.StringEquals, { 'aws:SourceAccount': { Ref: 'AWS::AccountId' } });
    });

    test('launch role only manages product stacks and the resources the products contain', () => {
      const services = new Set(launchStatements.flatMap((s) => [s.Action].flat()).map((a: string) => a.split(':')[0]));
      assert.deepEqual([...services].sort(), ['cloudformation', 'codebuild', 'codecommit', 'codepipeline', 'events', 'iam', 'logs', 's3', 'ssm']);
      for (const s of launchStatements) {
        assert.equal(s.Effect, 'Allow', s.Sid);
        for (const action of [s.Action].flat()) assert.ok(!action.includes('*'), `${s.Sid}: ${action}`);
      }
      assert.ok(!launchStatement('ManageRepositories').Action.includes('codecommit:DeleteRepository'), 'repositories are retained');
      const iamResources = launchStatements.filter((s) => [s.Action].flat().some((a: string) => a.startsWith('iam:')));
      for (const s of iamResources) assert.deepEqual(s.Resource, accountArn('role/SC-*'), s.Sid);
      assert.deepEqual(launchStatement('PassProductRoles').Condition.StringEquals['iam:PassedToService'], [
        'codebuild.amazonaws.com',
        'codepipeline.amazonaws.com',
        'events.amazonaws.com',
      ]);
      assert.deepEqual(launchStatement('ReadProductTemplates').Condition, {
        StringEquals: { 's3:ExistingObjectTag/servicecatalog:provisioning': 'true' },
      });
      const writesOnStar = launchStatements.filter(
        (s) => s.Resource === '*' && [s.Action].flat().some((a: string) => !/:(Describe|Get|List|Validate)/.test(a)),
      );
      assert.deepEqual(writesOnStar.map((s) => s.Sid), []);
    });

    test('artifact bucket is private, TLS-only, retained and expires artifacts after a week', () => {
      const bucket = toolingBody.Resources.PipelineArtifactBucket;
      assert.equal(bucket.DeletionPolicy, 'Retain');
      assert.deepEqual(bucket.Properties.BucketName, { 'Fn::Sub': 'lz-pipeline-artifacts-${AWS::AccountId}-${AWS::Region}' });
      assert.ok(Object.values(bucket.Properties.PublicAccessBlockConfiguration).every((v) => v === true));
      assert.equal(bucket.Properties.LifecycleConfiguration.Rules[0].ExpirationInDays, 7);
      const [deny] = toolingBody.Resources.PipelineArtifactBucketPolicy.Properties.PolicyDocument.Statement;
      assert.deepEqual(deny.Condition, { Bool: { 'aws:SecureTransport': 'false' } });
    });

    test('template body fits the inline StackSet limit', () => {
      assert.ok(Buffer.byteLength(tooling.TemplateBody) <= 51_200);
    });
  });

  test('deploys after the organization, accounts and StackSets trusted access exist', () => {
    const deps = stacks.workloadBaseline.dependencies.map((s) => s.stackName).sort();
    assert.deepEqual(deps, ['lz-accounts', 'lz-organization', 'lz-organization-services']);
    assert.equal(stacks.workloadBaseline.terminationProtection, true);
  });
});

describe('lz-agentcore-baseline', () => {
  const stack = stacks.agentCoreBaseline!;
  const template = Template.fromStack(stack);
  const stackSets = Object.entries(template.findResources('AWS::CloudFormation::StackSet'));
  const named = (name: string) => stackSets.find(([, r]) => r.Properties.StackSetName === name)!;
  const [roleLogicalId, roleStackSet] = named(CONFIG_SERVICE_ROLE_STACK_SET_NAME);
  const [, baselineStackSet] = named(AGENTCORE_BASELINE_STACK_SET_NAME);
  const { Resources: resources } = JSON.parse(baselineStackSet.Properties.TemplateBody);
  const managementArn = (resource: string) => ({ 'Fn::Sub': `arn:\${AWS::Partition}:iam::537184156408:${resource}` });

  test('exists only when AgentCore environments are configured, and only for landing-zone accounts', () => {
    const build = (agentCore?: Parameters<typeof buildLandingZone>[2]) => buildLandingZone(new App({ context }), landingZoneConfig, agentCore);
    assert.equal(build().agentCoreBaseline, undefined);
    assert.equal(build({ teams: [{ name: 'team-a', environments: [] }] }).agentCoreBaseline, undefined);
    assert.throws(() => build({ teams: [{ name: 'team-b', environments: ['dev'] }] }), /no team-b-dev account/);
  });

  test('two service-managed, auto-deploying StackSets target only the dev, stg and prd OUs', () => {
    assert.equal(stackSets.length, 2);
    for (const [, { Properties: p }] of stackSets) {
      assert.equal(p.PermissionModel, 'SERVICE_MANAGED');
      assert.equal(p.AutoDeployment.Enabled, true);
      assert.equal(p.AutoDeployment.RetainStacksOnAccountRemoval, false);
      assert.deepEqual(p.Capabilities, ['CAPABILITY_NAMED_IAM']);
      const [group, ...others] = p.StackInstancesGroup;
      assert.equal(others.length, 0);
      assert.deepEqual(group.Regions, ['us-east-1']);
      const outputs = group.DeploymentTargets.OrganizationalUnitIds.map((ou: any) => ou['Fn::GetStackOutput'].OutputName);
      assert.deepEqual(outputs.map((o: string) => o.match(/^PublishOutputFnGetAttOuWorkloadsteama(dev|stg|prd)Id/)?.[1]), ['dev', 'stg', 'prd']);
      assert.ok(Buffer.byteLength(p.TemplateBody) <= 51_200);
    }
  });

  test('the first StackSet creates only the Config service-linked role', () => {
    assert.deepEqual(JSON.parse(roleStackSet.Properties.TemplateBody).Resources, {
      ConfigServiceLinkedRole: { Type: 'AWS::IAM::ServiceLinkedRole', Properties: { AWSServiceName: 'config.amazonaws.com' } },
    });
  });

  test('the baseline waits for the role, on the first deployment and for accounts that join later', () => {
    const [dependsOn, ...others] = baselineStackSet.Properties.AutoDeployment.DependsOn;
    assert.equal(others.length, 0);
    assert.match(
      JSON.stringify(dependsOn),
      new RegExp(`:cloudformation:us-east-1:537184156408:stackset/",\\{"Fn::GetAtt":\\["${roleLogicalId}","StackSetId"\\]\\}`),
    );
  });

  test('records only the four AgentCore types, continuously, with the service-linked role', () => {
    assert.deepEqual(resources.ConfigRecorder, {
      Type: 'AWS::Config::ConfigurationRecorder',
      Properties: {
        Name: 'lz-recorder',
        RoleARN: {
          'Fn::Sub': 'arn:${AWS::Partition}:iam::${AWS::AccountId}:role/aws-service-role/config.amazonaws.com/AWSServiceRoleForConfig',
        },
        RecordingGroup: {
          AllSupported: false,
          IncludeGlobalResourceTypes: false,
          ResourceTypes: [
            'AWS::BedrockAgentCore::Runtime',
            'AWS::BedrockAgentCore::Gateway',
            'AWS::BedrockAgentCore::GatewayTarget',
            'AWS::BedrockAgentCore::Policy',
          ],
          RecordingStrategy: { UseOnly: 'INCLUSION_BY_RESOURCE_TYPES' },
        },
        RecordingMode: { RecordingFrequency: 'CONTINUOUS' },
      },
    });
  });

  test('delivers to the Config bucket without waiting for the recorder', () => {
    assert.deepEqual(resources.ConfigDeliveryChannel, {
      Type: 'AWS::Config::DeliveryChannel',
      Properties: { Name: 'lz-delivery', S3BucketName: configBucketName(landingZoneConfig) },
    });
  });

  test('Config bucket has no Object Lock, is private, TLS-only, expires after 3 days and is retained', () => {
    template.resourceCountIs('AWS::S3::Bucket', 1);
    const [bucket] = Object.values(template.findResources('AWS::S3::Bucket'));
    assert.equal(bucket.Properties.BucketName, 'lz-config-537184156408-us-east-1');
    assert.equal(bucket.Properties.ObjectLockEnabled, undefined);
    assert.equal(bucket.Properties.ObjectLockConfiguration, undefined);
    assert.equal(bucket.DeletionPolicy, 'Retain');
    assert.deepEqual(bucket.Properties.PublicAccessBlockConfiguration, {
      BlockPublicAcls: true,
      BlockPublicPolicy: true,
      IgnorePublicAcls: true,
      RestrictPublicBuckets: true,
    });
    assert.deepEqual(bucket.Properties.OwnershipControls, { Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }] });
    assert.equal(bucket.Properties.BucketEncryption.ServerSideEncryptionConfiguration[0].ServerSideEncryptionByDefault.SSEAlgorithm, 'AES256');
    assert.deepEqual(bucket.Properties.LifecycleConfiguration.Rules, [{ Id: 'expire-config-history', Status: 'Enabled', ExpirationInDays: 3 }]);
  });

  test('only Config in the organization checks the bucket and writes under AWSLogs/*/Config/', () => {
    const [[bucketId], [policyLogicalId, policy]] = [
      Object.keys(template.findResources('AWS::S3::Bucket')),
      Object.entries(template.findResources('AWS::S3::BucketPolicy'))[0],
    ];
    const statements: Record<string, any>[] = policy.Properties.PolicyDocument.Statement;
    assert.ok(statements.some((s) => s.Effect === 'Deny' && s.Condition?.Bool?.['aws:SecureTransport'] === 'false'));
    const allows = statements.filter((s) => s.Effect === 'Allow');
    assert.deepEqual(allows.map((s) => s.Principal), [{ Service: 'config.amazonaws.com' }, { Service: 'config.amazonaws.com' }]);
    const [check, write] = allows;
    const organizationId = /^\{"Fn::GetStackOutput":\{"StackName":"lz-organization".*OrganizationId/;
    assert.deepEqual(check.Action, ['s3:GetBucketAcl', 's3:ListBucket']);
    assert.deepEqual(check.Resource, { 'Fn::GetAtt': [bucketId, 'Arn'] });
    assert.deepEqual(Object.keys(check.Condition.StringEquals), ['aws:SourceOrgID']);
    assert.match(JSON.stringify(check.Condition.StringEquals['aws:SourceOrgID']), organizationId);
    assert.equal(write.Action, 's3:PutObject');
    assert.match(JSON.stringify(write.Resource), /,"\/AWSLogs\/\*\/Config\/\*"\]\]\}$/);
    assert.deepEqual(Object.keys(write.Condition.StringEquals).sort(), ['aws:SourceOrgID', 's3:x-amz-acl']);
    assert.equal(write.Condition.StringEquals['s3:x-amz-acl'], 'bucket-owner-full-control');
    assert.match(JSON.stringify(write.Condition.StringEquals['aws:SourceOrgID']), organizationId);
    // PutDeliveryChannel checks the bucket policy, so no account gets the baseline before it.
    assert.deepEqual(baselineStackSet.DependsOn, [policyLogicalId]);
  });

  test('evaluator role is trusted only by the management evaluator Lambda role and only reads, apart from reporting', () => {
    const role = resources.ConfigEvaluatorRole.Properties;
    assert.equal(role.RoleName, 'lz-config-evaluator');
    assert.deepEqual(role.AssumeRolePolicyDocument.Statement, [
      {
        Effect: 'Allow',
        Principal: { AWS: managementArn('root') },
        Action: 'sts:AssumeRole',
        Condition: { ArnEquals: { 'aws:PrincipalArn': managementArn('role/lz-config-evaluator-function') } },
      },
    ]);
    const statements: any[] = role.Policies.flatMap((p: any) => p.PolicyDocument.Statement);
    const actions: string[] = statements.flatMap((s) => [s.Action].flat());
    for (const action of actions) assert.ok(!action.includes('*'), action);
    assert.deepEqual(actions.filter((a) => !/^[a-z0-9-]+:(Get|List|Describe|Simulate)/.test(a)), ['config:PutEvaluations']);
    assert.deepEqual(Object.keys(resources).sort(), ['ConfigDeliveryChannel', 'ConfigEvaluatorRole', 'ConfigRecorder']);
  });

  test('deploys after StackSets trusted access', () => {
    const deps = stack.dependencies.map((s) => s.stackName).sort();
    assert.deepEqual(deps, ['lz-organization', 'lz-organization-services']);
    assert.equal(stack.terminationProtection, true);
  });
});

describe('lz-agentcore-compliance', () => {
  const stack = stacks.agentCoreCompliance!;
  const template = Template.fromStack(stack);
  const rules = Object.values(template.findResources('AWS::Config::OrganizationConfigRule')).map((r) => r.Properties);
  const rule = (name: string) => rules.find((r) => r.OrganizationConfigRuleName === name)!;
  const [[functionId, fn]] = Object.entries(template.findResources('AWS::Lambda::Function'));
  // Account references resolve to lz-accounts outputs; name them by environment.
  const accountEnv = (ref: any) => ref['Fn::GetStackOutput']?.OutputName.match(/^PublishOutputFnGetAttAccountteama([a-z]+)AccountId/)?.[1];
  const excludedEnvs = (r: any) => r.ExcludedAccounts.map((a: any) => (a === landingZoneConfig.managementAccountId ? 'management' : accountEnv(a)));
  const triggers = ['ConfigurationItemChangeNotification', 'OversizedConfigurationItemChangeNotification'];

  test('five organization rules, excluding management and accounts without AgentCore; AC-02 also excludes dev', () => {
    assert.deepEqual(rules.map((r) => r.OrganizationConfigRuleName).sort(), [
      'lz-agentcore-ac01-jwt-callers',
      'lz-agentcore-ac02-policy-enforced',
      'lz-agentcore-ac03-runtime-gateway-only',
      'lz-agentcore-ac03-tool-invokers',
      'lz-agentcore-ac06-runtime-egress',
    ]);
    for (const r of rules) {
      const expected = r.OrganizationConfigRuleName === 'lz-agentcore-ac02-policy-enforced' ? ['management', 'tooling', 'dev'] : ['management', 'tooling'];
      assert.deepEqual(excludedEnvs(r), expected, r.OrganizationConfigRuleName);
    }
  });

  test('AC-01 and AC-02 are Guard rules on the change notifications, without debug logs', () => {
    const scopes = { 'lz-agentcore-ac01-jwt-callers': 'Gateway', 'lz-agentcore-ac02-policy-enforced': 'Policy' };
    for (const [name, type] of Object.entries(scopes)) {
      const metadata = rule(name).OrganizationCustomPolicyRuleMetadata;
      assert.equal(metadata.Runtime, 'guard-2.x.x');
      assert.deepEqual(metadata.ResourceTypesScope, [`AWS::BedrockAgentCore::${type}`]);
      assert.deepEqual(metadata.OrganizationConfigRuleTriggerTypes, triggers);
      assert.equal(metadata.DebugLogDeliveryAccounts, undefined);
      assert.match(metadata.PolicyText, new RegExp(`when resourceType == "AWS::BedrockAgentCore::${type}"`));
    }
    assert.match(rule('lz-agentcore-ac01-jwt-callers').OrganizationCustomPolicyRuleMetadata.PolicyText, /AllowedClients !empty OR/);
    assert.match(rule('lz-agentcore-ac02-policy-enforced').OrganizationCustomPolicyRuleMetadata.PolicyText, /EnforcementMode != "LOG_ONLY"/);
  });

  test('AC-03 and AC-06 run an evaluator check that exists, after the invoke permissions', () => {
    const scopes = {
      'lz-agentcore-ac03-runtime-gateway-only': ['Runtime', 'runtime-gateway-only'],
      'lz-agentcore-ac03-tool-invokers': ['GatewayTarget', 'tool-invokers'],
      'lz-agentcore-ac06-runtime-egress': ['Runtime', 'runtime-egress'],
    };
    const permissionIds = Object.keys(template.findResources('AWS::Lambda::Permission'));
    const ruleResources = template.findResources('AWS::Config::OrganizationConfigRule');
    for (const [name, [type, check]] of Object.entries(scopes)) {
      const metadata = rule(name).OrganizationCustomRuleMetadata;
      assert.deepEqual(metadata.LambdaFunctionArn, { 'Fn::GetAtt': [functionId, 'Arn'] });
      assert.deepEqual(metadata.ResourceTypesScope, [`AWS::BedrockAgentCore::${type}`]);
      assert.deepEqual(metadata.OrganizationConfigRuleTriggerTypes, triggers);
      assert.deepEqual(JSON.parse(metadata.InputParameters), { check });
      assert.ok(CHECKS[check], check);
      const [dependsOn] = Object.values(ruleResources).filter((r) => r.Properties.OrganizationConfigRuleName === name).map((r) => r.DependsOn);
      for (const id of permissionIds) assert.ok(dependsOn.includes(id), `${name} after ${id}`);
    }
  });

  test('only Config in each enabled account may invoke the evaluator', () => {
    const permissions = Object.values(template.findResources('AWS::Lambda::Permission')).map((p) => p.Properties);
    assert.deepEqual(permissions.map((p) => accountEnv(p.SourceAccount)).sort(), ['dev', 'prd', 'stg']);
    for (const p of permissions) {
      assert.equal(p.Principal, 'config.amazonaws.com');
      assert.equal(p.Action, 'lambda:InvokeFunction');
      assert.deepEqual(p.FunctionName, { 'Fn::GetAtt': [functionId, 'Arn'] });
    }
  });

  test('the evaluator role is the one the member role trusts, and only assumes it and writes its logs', () => {
    const [[roleId, role]] = Object.entries(template.findResources('AWS::IAM::Role'));
    assert.equal(role.Properties.RoleName, 'lz-config-evaluator-function');
    assert.deepEqual(role.Properties.AssumeRolePolicyDocument.Statement, [
      { Action: 'sts:AssumeRole', Effect: 'Allow', Principal: { Service: 'lambda.amazonaws.com' } },
    ]);
    assert.equal(role.Properties.ManagedPolicyArns, undefined);
    assert.deepEqual(fn.Properties.Role, { 'Fn::GetAtt': [roleId, 'Arn'] });
    const [policy] = Object.values(template.findResources('AWS::IAM::Policy'));
    const [assume, logs] = policy.Properties.PolicyDocument.Statement;
    assert.equal(policy.Properties.PolicyDocument.Statement.length, 2);
    assert.equal(assume.Action, 'sts:AssumeRole');
    assert.deepEqual(
      assume.Resource.map((r: any) => {
        const [prefix, account, suffix] = r['Fn::Join'][1];
        return `${prefix}${accountEnv(account)}${suffix}`;
      }).sort(),
      ['arn:aws:iam::dev:role/lz-config-evaluator', 'arn:aws:iam::prd:role/lz-config-evaluator', 'arn:aws:iam::stg:role/lz-config-evaluator'],
    );
    assert.deepEqual(logs.Action, ['logs:CreateLogStream', 'logs:PutLogEvents']);
  });

  test('the evaluator is bundled Node.js 22 on arm64 with the platform role patterns, logging for a week', () => {
    assert.equal(fn.Properties.Runtime, 'nodejs22.x');
    assert.deepEqual(fn.Properties.Architectures, ['arm64']);
    assert.deepEqual(fn.Properties.Environment.Variables, {
      EVALUATOR_ROLE_NAME: 'lz-config-evaluator',
      PLATFORM_ROLE_PATTERNS: JSON.stringify(['cdk-lz-*', 'OrganizationAccountAccessRole', 'aws-reserved/*', 'stacksets-exec-*', 'lz-catalog-*']),
    });
    const [[logGroupId, logGroup]] = Object.entries(template.findResources('AWS::Logs::LogGroup'));
    assert.equal(logGroup.Properties.RetentionInDays, 7);
    assert.equal(logGroup.DeletionPolicy, 'Delete');
    assert.deepEqual(fn.Properties.LoggingConfig, { LogGroup: { Ref: logGroupId } });
  });

  test('exists with the baseline and deploys after it', () => {
    const build = (agentCore?: Parameters<typeof buildLandingZone>[2]) => buildLandingZone(new App({ context }), landingZoneConfig, agentCore);
    assert.equal(build().agentCoreCompliance, undefined);
    assert.deepEqual(stack.dependencies.map((s) => s.stackName).sort(), ['lz-accounts', 'lz-agentcore-baseline']);
  });
});

describe('lz-service-control-policies', () => {
  const template = Template.fromStack(stacks.serviceControlPolicies);
  const policies = new Map(
    Object.values(template.findResources('AWS::Organizations::Policy')).map((r: any) => [r.Properties.Name, r.Properties]),
  );
  const guardrails = policies.get('lz-workload-guardrails');
  const cicdOnly = policies.get('lz-cicd-only');
  const targetOutputs = (policy: any) => policy.TargetIds.map((t: any) => t['Fn::GetStackOutput']);
  const statement = (policy: any, sid: string) => policy.Statement.find((s: any) => s.Sid === sid);
  const identityCenterRoles = 'arn:aws:iam::*:role/aws-reserved/sso.amazonaws.com/*';

  test('creates exactly the guardrails and CI/CD-only service control policies', () => {
    assert.deepEqual([...policies.keys()].sort(), ['lz-cicd-only', 'lz-workload-guardrails']);
    for (const policy of policies.values()) assert.equal(policy.Type, 'SERVICE_CONTROL_POLICY');
    assert.deepEqual(guardrails.Content, WORKLOAD_GUARDRAILS_POLICY);
    assert.deepEqual(cicdOnly.Content, CICD_ONLY_POLICY);
  });

  test('guardrails apply to the Workloads OU', () => {
    const [target] = targetOutputs(guardrails);
    assert.equal(guardrails.TargetIds.length, 1);
    assert.equal(target.StackName, 'lz-organization');
    assert.match(target.OutputName, /^PublishOutputFnGetAttOuWorkloadsId[0-9A-F]{8}$/);
  });

  test('CI/CD-only applies to the stg, prd and tooling OUs of every team, not dev', () => {
    const outputs = targetOutputs(cicdOnly).map((t: any) => t.OutputName.match(/^PublishOutputFnGetAttOuWorkloads([a-z]+)Id[0-9A-F]{8}$/)[1]);
    assert.deepEqual(outputs.sort(), ['teamaprd', 'teamastg', 'teamatooling']);
  });

  test('each policy fits the SCP size limit even when pretty-printed', () => {
    for (const [name, policy] of policies) {
      const size = JSON.stringify(policy.Content, null, 2).length;
      assert.ok(size <= 10_240, `${name}: ${size} characters`);
    }
  });

  test('nobody may leave the organization', () => {
    assert.deepEqual(statement(guardrails.Content, 'DenyLeaveOrganization'), {
      Sid: 'DenyLeaveOrganization',
      Effect: 'Deny',
      Action: 'organizations:LeaveOrganization',
      Resource: '*',
    });
  });

  test('every other guardrail exempts exactly the platform principals', () => {
    assert.deepEqual(PLATFORM_PRINCIPALS, [
      'arn:aws:iam::*:role/OrganizationAccountAccessRole',
      'arn:aws:iam::*:role/stacksets-exec-*',
      'arn:aws:iam::*:root',
    ]);
    for (const s of guardrails.Content.Statement.filter((s: any) => s.Sid !== 'DenyLeaveOrganization')) {
      assert.equal(s.Effect, 'Deny', s.Sid);
      assert.deepEqual(s.Condition.ArnNotLike, { 'aws:PrincipalArn': PLATFORM_PRINCIPALS }, s.Sid);
    }
  });

  test('roles need the workload boundary of their own account', () => {
    assert.deepEqual(statement(guardrails.Content, 'EnforceWorkloadBoundary').Condition.StringNotEquals, {
      'iam:PermissionsBoundary': `arn:aws:iam::\${aws:PrincipalAccount}:policy/${WORKLOAD_BOUNDARY_NAME}`,
    });
  });

  test('protects platform roles (including look-alike names), the boundary policy, parameters and storage', () => {
    const roles = statement(guardrails.Content, 'ProtectPlatformRoles');
    assert.deepEqual(
      roles.Resource,
      ['cdk-lz-*', 'OrganizationAccountAccessRole', 'aws-reserved/*', 'stacksets-exec-*', 'lz-catalog-*'].map((r) => `arn:aws:iam::*:role/${r}`),
    );
    assert.ok(roles.Action.includes('iam:CreateRole'));
    assert.equal(statement(guardrails.Content, 'ProtectBoundaryPolicy').Resource, `arn:aws:iam::*:policy/${WORKLOAD_BOUNDARY_NAME}`);
    assert.equal(statement(guardrails.Content, 'ProtectBootstrapStack').Resource, 'arn:aws:cloudformation:*:*:stack/StackSet-lz-*');
    assert.deepEqual(statement(guardrails.Content, 'ProtectPlatformParameters').Resource, [
      'arn:aws:ssm:*:*:parameter/cdk-bootstrap/lz/*',
      'arn:aws:ssm:*:*:parameter/lz/*',
    ]);
    const storage = statement(guardrails.Content, 'ProtectPlatformStorage');
    assert.deepEqual(storage.Resource, [
      'arn:aws:s3:::cdk-lz-assets-*',
      'arn:aws:s3:::lz-pipeline-artifacts-*',
      'arn:aws:ecr:*:*:repository/cdk-lz-container-assets-*',
    ]);
    assert.ok(!storage.Action.some((a: string) => /Object|Image$|UploadLayerPart|BatchGet|GetDownload/.test(a)), 'publishing assets and artifacts stays allowed');
  });

  test('in CI/CD-only accounts only Viewer and Deployer may act, and humans cannot assume roles or change IAM', () => {
    assert.deepEqual(CICD_ONLY_PERMISSION_SETS, ['Viewer', 'Deployer']);
    assert.deepEqual(statement(cicdOnly.Content, 'DenyOtherIdentityCenterRoles').Condition, {
      ArnLike: { 'aws:PrincipalArn': identityCenterRoles },
      ArnNotLike: {
        'aws:PrincipalArn': [
          'arn:aws:iam::*:role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_Viewer_*',
          'arn:aws:iam::*:role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_Deployer_*',
        ],
      },
    });
    const humans = statement(cicdOnly.Content, 'DenyHumanRoleAssumptionAndIamChanges');
    assert.deepEqual(humans.Condition, { ArnLike: { 'aws:PrincipalArn': identityCenterRoles } });
    for (const action of ['sts:AssumeRole', 'iam:Create*', 'iam:Put*', 'iam:Attach*', 'iam:Update*', 'iam:PassRole']) {
      assert.ok(humans.Action.includes(action), action);
    }
  });

  // Contract behind lz-cicd-only: an SCP can't say "read-only", so the permission sets allowed there must be.
  test('Viewer and Deployer only read, operate pipelines, push code, use CDK roles (which lz-cicd-only denies) or catalog products', () => {
    const read = /^[a-z0-9-]+:(Describe|Get|List|BatchGet|Scan|Search|View)[A-Za-z]*\*?$/;
    const reviewedOperations = new Set([
      'logs:FilterLogEvents',
      'logs:StartQuery',
      'logs:StopQuery',
      'codepipeline:StartPipelineExecution',
      'codepipeline:StopPipelineExecution',
      'codepipeline:RetryStageExecution',
      'codepipeline:PutApprovalResult',
      'cloudformation:DetectStackDrift',
      'cloudformation:DetectStackResourceDrift',
      'cloudformation:CancelUpdateStack',
      'codecommit:GitPull',
      'codecommit:GitPush',
      'sts:AssumeRole',
      'sts:TagSession',
      // Products run with the launch role; the portfolio decides which products exist.
      'servicecatalog:ProvisionProduct',
      'servicecatalog:UpdateProvisionedProduct',
      'servicecatalog:TerminateProvisionedProduct',
    ]);
    for (const name of CICD_ONLY_PERMISSION_SETS) {
      const definition = PERMISSION_SETS[name];
      assert.deepEqual(
        definition.managedPolicies,
        ['arn:aws:iam::aws:policy/job-function/ViewOnlyAccess', 'arn:aws:iam::aws:policy/AWSBillingReadOnlyAccess'],
        name,
      );
      assert.equal(definition.permissionsBoundary, undefined, name);
      for (const s of (definition.inlineStatements ?? []) as any[]) {
        assert.equal(s.Effect, 'Allow');
        for (const action of [s.Action].flat()) {
          assert.ok(read.test(action) || reviewedOperations.has(action), `${name}: ${action}`);
        }
      }
    }
  });

  test('deploys after the SCP policy type is enabled and cannot be deleted by accident', () => {
    const deps = stacks.serviceControlPolicies.dependencies.map((s) => s.stackName).sort();
    assert.deepEqual(deps, ['lz-organization', 'lz-organization-services']);
    assert.equal(stacks.serviceControlPolicies.terminationProtection, true);
  });
});

describe('accountAssignments validation', () => {
  const withAccess = (access: Record<string, any>) => ({
    ...landingZoneConfig,
    identityCenter: {
      ...landingZoneConfig.identityCenter,
      users: [{ userName: 'u', displayName: 'u', givenName: 'u', familyName: 'u', email: 'u@example.com', access }],
    },
  });

  test('rejects PlatformAdmin in a member account', () => {
    assert.throws(() => accountAssignments(withAccess({ 'team-a-prd': ['PlatformAdmin'] })), /PlatformAdmin is not allowed/);
  });

  test('rejects non-admin access to the management account', () => {
    assert.throws(() => accountAssignments(withAccess({ management: ['Deployer'] })), /Deployer is not allowed/);
  });

  test('rejects unknown accounts', () => {
    assert.throws(() => accountAssignments(withAccess({ 'team-b-dev': ['Viewer'] })), /unknown account/);
  });

  test('allows DevPowerUser only in dev accounts', () => {
    assert.equal(accountAssignments(withAccess({ 'team-a-dev': ['DevPowerUser'] })).length, 1);
    for (const account of ['team-a-stg', 'team-a-prd', 'team-a-tooling', 'management']) {
      assert.throws(() => accountAssignments(withAccess({ [account]: ['DevPowerUser'] })), /DevPowerUser is not allowed/, account);
    }
  });
});
