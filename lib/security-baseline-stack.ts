import { Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import { CfnAnalyzer } from 'aws-cdk-lib/aws-accessanalyzer';
import { CfnTrail } from 'aws-cdk-lib/aws-cloudtrail';
import { CfnEventBusPolicy, EventBus, Rule, type EventPattern } from 'aws-cdk-lib/aws-events';
import { SnsTopic } from 'aws-cdk-lib/aws-events-targets';
import { PolicyStatement, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { BlockPublicAccess, Bucket, BucketEncryption, ObjectLockRetention, ObjectOwnership } from 'aws-cdk-lib/aws-s3';
import { Topic } from 'aws-cdk-lib/aws-sns';
import type { Construct } from 'constructs';
import { ACCESS_ANALYZER_NAME, ALERTS_TOPIC_NAME, ORGANIZATION_TRAIL_NAME, logBucketName, type LandingZoneConfig } from '../config/landing-zone';

export interface SecurityBaselineStackProps extends StackProps {
  readonly config: LandingZoneConfig;
  readonly organizationId: string;
}

/** Changes that would blind or weaken auditing; the log bucket is matched by name. */
export const AUDIT_TAMPERING_EVENTS = {
  'cloudtrail.amazonaws.com': ['StopLogging', 'DeleteTrail', 'UpdateTrail', 'PutEventSelectors'],
  's3.amazonaws.com': [
    'PutBucketPolicy',
    'DeleteBucketPolicy',
    'PutBucketLifecycle',
    'DeleteBucketLifecycle',
    'PutBucketVersioning',
    'PutObjectLockConfiguration',
    'PutBucketObjectLockConfiguration',
    'DeleteBucket',
  ],
  'access-analyzer.amazonaws.com': ['DeleteAnalyzer', 'CreateArchiveRule', 'UpdateArchiveRule'],
};

export const ORGANIZATION_CHANGE_EVENTS = [
  'CreatePolicy',
  'UpdatePolicy',
  'DeletePolicy',
  'AttachPolicy',
  'DetachPolicy',
  'EnablePolicyType',
  'DisablePolicyType',
  'EnableAWSServiceAccess',
  'DisableAWSServiceAccess',
  'MoveAccount',
  'RemoveAccountFromOrganization',
  'LeaveOrganization',
];

/** The only way into a member account's root user once centralized root access is on, and turning that off. */
export const ROOT_ACCESS_EVENTS = {
  'sts.amazonaws.com': ['AssumeRoot'],
  'iam.amazonaws.com': ['DisableOrganizationsRootCredentialsManagement', 'DisableOrganizationsRootSessions'],
};

/** Organization-wide audit trail with short-lived immutable logs, external access analysis and security alerts. */
export class SecurityBaselineStack extends Stack {
  public readonly logBucket: Bucket;
  public readonly alertRules: Record<
    'rootActivity' | 'rootAccess' | 'auditTampering' | 'organizationChanges' | 'accessAnalyzerFindings' | 'agentCoreChanges',
    Rule
  >;

  constructor(scope: Construct, id: string, props: SecurityBaselineStackProps) {
    super(scope, id, props);
    const { config, organizationId } = props;

    this.logBucket = new Bucket(this, 'LogBucket', {
      bucketName: logBucketName(config),
      encryption: BucketEncryption.S3_MANAGED,
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      objectOwnership: ObjectOwnership.BUCKET_OWNER_ENFORCED,
      enforceSSL: true,
      versioned: true,
      objectLockEnabled: true,
      objectLockDefaultRetention: ObjectLockRetention.compliance(Duration.days(config.logging.objectLockDays)),
      lifecycleRules: [
        {
          id: 'expire-logs',
          expiration: Duration.days(config.logging.retentionDays),
          noncurrentVersionExpiration: Duration.days(1),
          abortIncompleteMultipartUploadAfter: Duration.days(1),
        },
        { id: 'remove-expired-delete-markers', expiredObjectDeleteMarker: true },
      ],
      removalPolicy: RemovalPolicy.RETAIN,
    });

    // Written by hand instead of using the Trail construct, which omits the aws:SourceArn confused-deputy guard.
    const trailArn = this.formatArn({ service: 'cloudtrail', resource: 'trail', resourceName: ORGANIZATION_TRAIL_NAME });
    const cloudtrail = new ServicePrincipal('cloudtrail.amazonaws.com');
    this.logBucket.addToResourcePolicy(
      new PolicyStatement({
        sid: 'CloudTrailAclCheck',
        principals: [cloudtrail],
        actions: ['s3:GetBucketAcl'],
        resources: [this.logBucket.bucketArn],
        conditions: { StringEquals: { 'aws:SourceArn': trailArn } },
      }),
    );
    this.logBucket.addToResourcePolicy(
      new PolicyStatement({
        sid: 'CloudTrailWrite',
        principals: [cloudtrail],
        actions: ['s3:PutObject'],
        resources: [this.logBucket.arnForObjects(`AWSLogs/${this.account}/*`), this.logBucket.arnForObjects(`AWSLogs/${organizationId}/*`)],
        conditions: { StringEquals: { 's3:x-amz-acl': 'bucket-owner-full-control', 'aws:SourceArn': trailArn } },
      }),
    );

    const trail = new CfnTrail(this, 'OrganizationTrail', {
      trailName: ORGANIZATION_TRAIL_NAME,
      s3BucketName: this.logBucket.bucketName,
      isLogging: true,
      isOrganizationTrail: true,
      isMultiRegionTrail: true,
      includeGlobalServiceEvents: true,
      enableLogFileValidation: true,
      // Management events only: the first copy is free; data events are billed per event.
      eventSelectors: [{ readWriteType: 'All', includeManagementEvents: true }],
    });
    trail.node.addDependency(this.logBucket.policy!);

    new CfnAnalyzer(this, 'OrganizationAccessAnalyzer', {
      analyzerName: ACCESS_ANALYZER_NAME,
      type: 'ORGANIZATION',
      archiveRules: [
        {
          // Identity Center's own roles trust its per-account SAML provider; anything else stays active.
          ruleName: 'identity-center-roles',
          filter: [
            { property: 'resourceType', eq: ['AWS::IAM::Role'] },
            { property: 'resource', contains: [':role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_'] },
            { property: 'principal.Federated', contains: [':saml-provider/AWSSSO_'] },
            { property: 'isPublic', eq: ['false'] },
          ],
        },
      ],
    });

    // Imported so the target doesn't add an unconditioned events.amazonaws.com grant; the topic stack owns that policy.
    const alertsTopicArn = `arn:aws:sns:${config.homeRegion}:${config.managementAccountId}:${ALERTS_TOPIC_NAME}`;
    const alerts = new SnsTopic(Topic.fromTopicArn(this, 'AlertsTopic', alertsTopicArn));
    const apiCall = (detail: EventPattern['detail']): EventPattern => ({ detailType: ['AWS API Call via CloudTrail'], detail });
    const rule = (id: string, ruleName: string, description: string, eventPattern: EventPattern) =>
      new Rule(this, id, { ruleName, description, eventPattern, targets: [alerts] });

    this.alertRules = {
      rootActivity: rule('RootActivity', 'lz-root-activity', 'Root user signed in or made a change', {
        detailType: ['AWS API Call via CloudTrail', 'AWS Console Sign In via CloudTrail'],
        detail: { userIdentity: { type: ['Root'], invokedBy: [{ exists: false }] }, eventType: [{ 'anything-but': 'AwsServiceEvent' }] },
      }),
      rootAccess: rule(
        'RootAccess',
        'lz-root-access',
        'Root session started in a member account, or centralized root access turned off',
        apiCall({ $or: Object.entries(ROOT_ACCESS_EVENTS).map(([eventSource, eventName]) => ({ eventSource: [eventSource], eventName })) }),
      ),
      auditTampering: rule(
        'AuditTampering',
        'lz-audit-tampering',
        'Organization trail, log bucket or access analyzer changed',
        apiCall({
          $or: [
            { eventSource: ['cloudtrail.amazonaws.com'], eventName: AUDIT_TAMPERING_EVENTS['cloudtrail.amazonaws.com'] },
            {
              eventSource: ['s3.amazonaws.com'],
              eventName: AUDIT_TAMPERING_EVENTS['s3.amazonaws.com'],
              requestParameters: { bucketName: [logBucketName(config)] },
            },
            { eventSource: ['access-analyzer.amazonaws.com'], eventName: AUDIT_TAMPERING_EVENTS['access-analyzer.amazonaws.com'] },
          ],
        }),
      ),
      organizationChanges: rule(
        'OrganizationChanges',
        'lz-organization-changes',
        'SCPs, trusted access or account membership changed',
        apiCall({ eventSource: ['organizations.amazonaws.com'], eventName: ORGANIZATION_CHANGE_EVENTS }),
      ),
      accessAnalyzerFindings: rule('AccessAnalyzerFindings', 'lz-access-analyzer-findings', 'A resource is shared outside the organization', {
        source: ['aws.access-analyzer'],
        detailType: ['Access Analyzer Finding'],
        detail: { status: ['ACTIVE'] },
      }),
      agentCoreChanges: rule('AgentCoreChanges', 'lz-agentcore-security-changes', 'AgentCore policy, gateway or Runtime mutations and Config recorder tampering', {
        detailType: ['AWS API Call via CloudTrail'],
        detail: {
          $or: [
            {
              eventSource: ['bedrock-agentcore.amazonaws.com'],
              eventName: [
                'CreateGateway',
                'UpdateGateway',
                'DeleteGateway',
                'CreateAgentRuntime',
                'UpdateAgentRuntime',
                'DeleteAgentRuntime',
                'PutResourcePolicy',
                'DeleteResourcePolicy',
                'CreatePolicy',
                'UpdatePolicy',
                'DeletePolicy',
                'DeletePolicyEngine',
              ],
            },
            {
              eventSource: ['config.amazonaws.com'],
              eventName: [
                'StopConfigurationRecorder',
                'DeleteConfigurationRecorder',
                'DeleteDeliveryChannel',
                'PutConfigurationRecorder',
                'PutDeliveryChannel',
              ],
            },
          ],
        },
      }),
    };

    // Member-account EventBridge rules forward AgentCore/Config CloudTrail events to the management default bus.
    const defaultBus = EventBus.fromEventBusName(this, 'DefaultBus', 'default');
    new CfnEventBusPolicy(this, 'AllowMemberEvents', {
      eventBusName: defaultBus.eventBusName,
      statementId: 'AllowOrganizationPutEvents',
      action: 'events:PutEvents',
      principal: '*',
      condition: { type: 'StringEquals', key: 'aws:PrincipalOrgID', value: organizationId },
    });
  }
}
