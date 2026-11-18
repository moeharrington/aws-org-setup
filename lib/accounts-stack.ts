import { RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import { CfnBudget } from 'aws-cdk-lib/aws-budgets';
import { CfnAccount } from 'aws-cdk-lib/aws-organizations';
import type { Construct } from 'constructs';
import { memberAccountBudgetUsd, memberAccounts, type LandingZoneConfig } from '../config/landing-zone';

export interface AccountsStackProps extends StackProps {
  readonly config: LandingZoneConfig;
  readonly ouIds: ReadonlyMap<string, string>;
  readonly alertsTopicArn: string;
}

export const ORGANIZATION_ACCESS_ROLE_NAME = 'OrganizationAccountAccessRole';

export function memberAccountBudgetName(accountName: string): string {
  return `lz-account-${accountName}-monthly`;
}

/** Member accounts plus a monthly budget per account (budgets live in the management account). */
export class AccountsStack extends Stack {
  /** Account id keyed by account name. */
  public readonly accountIds = new Map<string, string>();

  constructor(scope: Construct, id: string, props: AccountsStackProps) {
    super(scope, id, props);
    const { config } = props;

    let previous: CfnAccount | undefined;
    for (const member of memberAccounts(config)) {
      const account = new CfnAccount(this, `Account-${member.name}`, {
        accountName: member.name,
        email: member.email,
        parentIds: [props.ouIds.get(member.ouPath)!],
        roleName: ORGANIZATION_ACCESS_ROLE_NAME,
        tags: [
          { key: 'lz:managed-by', value: 'cdk' },
          { key: 'lz:team', value: member.team },
          { key: 'lz:environment', value: member.environment },
        ],
      });
      // Retained so a template change can never close an account.
      account.applyRemovalPolicy(RemovalPolicy.RETAIN);
      // One at a time: Organizations limits concurrent account creation.
      if (previous) account.node.addDependency(previous);
      previous = account;
      this.accountIds.set(member.name, account.attrAccountId);

      new CfnBudget(this, `Budget-${member.name}`, {
        budget: {
          budgetName: memberAccountBudgetName(member.name),
          budgetType: 'COST',
          timeUnit: 'MONTHLY',
          budgetLimit: { amount: memberAccountBudgetUsd(config, member.name), unit: 'USD' },
          costFilters: { LinkedAccount: [account.attrAccountId] },
        },
        notificationsWithSubscribers: [
          { type: 'ACTUAL', percent: 80 },
          { type: 'ACTUAL', percent: 100 },
          { type: 'FORECASTED', percent: 100 },
        ].map(({ type, percent }) => ({
          notification: {
            notificationType: type,
            comparisonOperator: 'GREATER_THAN',
            threshold: percent,
            thresholdType: 'PERCENTAGE',
          },
          subscribers: [{ subscriptionType: 'SNS', address: props.alertsTopicArn }],
        })),
      });
    }
  }
}
