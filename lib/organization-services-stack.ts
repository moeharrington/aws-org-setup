import { RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import { PolicyStatement } from 'aws-cdk-lib/aws-iam';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { AwsCustomResource, AwsCustomResourcePolicy, PhysicalResourceId } from 'aws-cdk-lib/custom-resources';
import type { Construct } from 'constructs';

export interface OrganizationServicesStackProps extends StackProps {
  readonly rootId: string;
}

/** Services whose organization-wide features (org trail, org analyzer, root access, Config organization rules) need trusted access when created through the API. */
export const TRUSTED_SERVICE_PRINCIPALS = [
  'cloudtrail.amazonaws.com',
  'access-analyzer.amazonaws.com',
  'iam.amazonaws.com',
  'config-multiaccountsetup.amazonaws.com',
];

/** Centralized root access: member accounts have no root credentials or password recovery; root tasks go through sts:AssumeRoot. */
export const ROOT_ACCESS_FEATURES = ['RootCredentialsManagement', 'RootSessions'];

/** Organization-wide settings that have no native CloudFormation resource. */
export class OrganizationServicesStack extends Stack {
  constructor(scope: Construct, id: string, props: OrganizationServicesStackProps) {
    super(scope, id, props);

    const logGroup = new LogGroup(this, 'CustomResourceLogs', {
      retention: RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    // CloudFormation-created organizations don't enable SCPs on the root. No onDelete: SCPs must outlive this stack.
    new AwsCustomResource(this, 'ScpPolicyType', {
      onCreate: {
        service: 'Organizations',
        action: 'enablePolicyType',
        parameters: { RootId: props.rootId, PolicyType: 'SERVICE_CONTROL_POLICY' },
        physicalResourceId: PhysicalResourceId.of('service-control-policy-type'),
        ignoreErrorCodesMatching: 'PolicyTypeAlreadyEnabledException',
      },
      policy: AwsCustomResourcePolicy.fromStatements([
        new PolicyStatement({
          actions: ['organizations:EnablePolicyType'],
          resources: [this.formatArn({ service: 'organizations', region: '', resource: 'root', resourceName: '*' })],
        }),
      ]),
      logGroup,
    });

    // Required for service-managed StackSets; no onDelete so removing the stack never breaks deployed StackSets.
    new AwsCustomResource(this, 'StackSetsTrustedAccess', {
      onCreate: {
        service: 'CloudFormation',
        action: 'activateOrganizationsAccess',
        parameters: {},
        physicalResourceId: PhysicalResourceId.of('stacksets-organizations-access'),
      },
      policy: AwsCustomResourcePolicy.fromStatements([
        // StackSets makes these calls with the caller's credentials (forward access sessions).
        new PolicyStatement({
          actions: [
            'cloudformation:ActivateOrganizationsAccess',
            'cloudformation:DescribeOrganizationsAccess',
            'organizations:Describe*',
            'organizations:List*',
            'organizations:EnableAWSServiceAccess',
          ],
          resources: ['*'],
        }),
        // Before the service-linked role exists IAM evaluates the path-less ARN, so allow both forms.
        new PolicyStatement({
          actions: ['iam:GetRole', 'iam:CreateServiceLinkedRole'],
          resources: [
            this.formatArn({
              service: 'iam',
              region: '',
              resource: 'role',
              resourceName: 'AWSServiceRoleForCloudFormationStackSetsOrgAdmin',
            }),
            this.formatArn({
              service: 'iam',
              region: '',
              resource: 'role',
              resourceName: 'aws-service-role/stacksets.cloudformation.amazonaws.com/*',
            }),
          ],
        }),
      ]),
      logGroup,
    });

    // Lets the self-service portfolio be shared with OUs. No onDelete: disabling it removes every organization share.
    new AwsCustomResource(this, 'ServiceCatalogOrganizationsAccess', {
      onCreate: {
        service: 'ServiceCatalog',
        action: 'enableAWSOrganizationsAccess',
        parameters: {},
        physicalResourceId: PhysicalResourceId.of('servicecatalog-organizations-access'),
      },
      policy: AwsCustomResourcePolicy.fromStatements([
        // Service Catalog enables its trusted access with the caller's credentials.
        new PolicyStatement({
          actions: [
            'servicecatalog:EnableAWSOrganizationsAccess',
            'servicecatalog:GetAWSOrganizationsAccessStatus',
            'organizations:Describe*',
            'organizations:List*',
            'organizations:EnableAWSServiceAccess',
          ],
          resources: ['*'],
        }),
        // It creates its service-linked role with the caller's credentials too.
        new PolicyStatement({
          actions: ['iam:GetRole', 'iam:CreateServiceLinkedRole'],
          resources: [
            this.formatArn({
              service: 'iam',
              region: '',
              resource: 'role',
              resourceName: 'AWSServiceRoleForServiceCatalogOrgsDataSync',
            }),
            this.formatArn({
              service: 'iam',
              region: '',
              resource: 'role',
              resourceName: 'aws-service-role/orgsdatasync.servicecatalog.amazonaws.com/*',
            }),
          ],
        }),
      ]),
      logGroup,
    });

    // No onDelete: disabling trusted access would break the org trail, org analyzer, centralized root access and org Config rules.
    const trustedAccess = new Map<string, AwsCustomResource>();
    for (const servicePrincipal of TRUSTED_SERVICE_PRINCIPALS) {
      const resource = new AwsCustomResource(this, `TrustedAccess-${servicePrincipal.split('.')[0]}`, {
        onCreate: {
          service: 'Organizations',
          action: 'enableAWSServiceAccess',
          parameters: { ServicePrincipal: servicePrincipal },
          physicalResourceId: PhysicalResourceId.of(`trusted-access-${servicePrincipal}`),
        },
        policy: AwsCustomResourcePolicy.fromStatements([
          new PolicyStatement({ actions: ['organizations:EnableAWSServiceAccess'], resources: ['*'] }),
        ]),
        logGroup,
      });
      trustedAccess.set(servicePrincipal, resource);
    }

    // No onDelete: disabling would let member accounts recover root passwords again.
    for (const feature of ROOT_ACCESS_FEATURES) {
      const resource = new AwsCustomResource(this, `Organizations${feature}`, {
        onCreate: {
          service: 'IAM',
          action: `enableOrganizations${feature}`,
          parameters: {},
          physicalResourceId: PhysicalResourceId.of(`iam-organizations-${feature}`),
        },
        policy: AwsCustomResourcePolicy.fromStatements([
          new PolicyStatement({ actions: [`iam:EnableOrganizations${feature}`], resources: ['*'] }),
        ]),
        logGroup,
      });
      resource.node.addDependency(trustedAccess.get('iam.amazonaws.com')!);
    }
  }
}
