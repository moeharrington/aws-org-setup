import { Stack, type StackProps } from 'aws-cdk-lib';
import { CfnBudget } from 'aws-cdk-lib/aws-budgets';
import { CfnAnomalySubscription } from 'aws-cdk-lib/aws-ce';
import { PolicyStatement, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { Topic } from 'aws-cdk-lib/aws-sns';
import { EmailSubscription } from 'aws-cdk-lib/aws-sns-subscriptions';
import type { Construct } from 'constructs';
import {
  ALERTS_TOPIC_NAME,
  COST_ANOMALY_SUBSCRIPTION_NAME,
  ORGANIZATION_BUDGET_NAME,
  type LandingZoneConfig,
} from '../config/landing-zone';

export interface CostAlertsStackProps extends StackProps {
  readonly config: LandingZoneConfig;
  readonly organizationId: string;
}

/** Shared alerts topic (cost and security alerts), organization-wide monthly budget and cost anomaly detection. */
export class CostAlertsStack extends Stack {
  public readonly alertsTopic: Topic;

  constructor(scope: Construct, id: string, props: CostAlertsStackProps) {
    super(scope, id, props);
    const { config, organizationId } = props;

    // Budgets and Cost Anomaly Detection can't publish to topics encrypted with the AWS managed SNS key.
    this.alertsTopic = new Topic(this, 'AlertsTopic', {
      topicName: ALERTS_TOPIC_NAME,
      displayName: 'Landing zone alerts',
      enforceSSL: true,
    });
    this.alertsTopic.addSubscription(new EmailSubscription(config.alertEmail));

    for (const service of ['budgets.amazonaws.com', 'costalerts.amazonaws.com']) {
      this.alertsTopic.addToResourcePolicy(
        new PolicyStatement({
          sid: `Allow-${service.split('.')[0]}`,
          principals: [new ServicePrincipal(service)],
          actions: ['sns:Publish'],
          resources: [this.alertsTopic.topicArn],
          conditions: { StringEquals: { 'aws:SourceAccount': this.account } },
        }),
      );
    }
    this.alertsTopic.addToResourcePolicy(
      new PolicyStatement({
        sid: 'Allow-events',
        principals: [new ServicePrincipal('events.amazonaws.com')],
        actions: ['sns:Publish'],
        resources: [this.alertsTopic.topicArn],
        conditions: { StringEquals: { 'aws:SourceOrgID': organizationId } },
      }),
    );

    const thresholds: Array<{ type: 'ACTUAL' | 'FORECASTED'; percent: number }> = [
      { type: 'ACTUAL', percent: 50 },
      { type: 'ACTUAL', percent: 80 },
      { type: 'ACTUAL', percent: 100 },
      { type: 'FORECASTED', percent: 100 },
    ];
    new CfnBudget(this, 'OrganizationBudget', {
      budget: {
        budgetName: ORGANIZATION_BUDGET_NAME,
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: { amount: config.organizationMonthlyBudgetUsd, unit: 'USD' },
      },
      notificationsWithSubscribers: thresholds.map(({ type, percent }) => ({
        notification: {
          notificationType: type,
          comparisonOperator: 'GREATER_THAN',
          threshold: percent,
          thresholdType: 'PERCENTAGE',
        },
        subscribers: [{ subscriptionType: 'SNS', address: this.alertsTopic.topicArn }],
      })),
    }).node.addDependency(this.alertsTopic);

    new CfnAnomalySubscription(this, 'AnomalySubscription', {
      subscriptionName: COST_ANOMALY_SUBSCRIPTION_NAME,
      frequency: 'IMMEDIATE',
      monitorArnList: [config.servicesAnomalyMonitorArn],
      subscribers: [{ type: 'SNS', address: this.alertsTopic.topicArn }],
      thresholdExpression: JSON.stringify({
        Dimensions: {
          Key: 'ANOMALY_TOTAL_IMPACT_ABSOLUTE',
          MatchOptions: ['GREATER_THAN_OR_EQUAL'],
          Values: [String(config.costAnomalyAlertThresholdUsd)],
        },
      }),
    }).node.addDependency(this.alertsTopic);
  }
}
