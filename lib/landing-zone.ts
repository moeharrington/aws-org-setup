import type { App, Environment } from 'aws-cdk-lib';
import type { AgentCoreConfig } from '../config/agentcore';
import type { LandingZoneConfig } from '../config/landing-zone';
import { AccountsStack } from './accounts-stack';
import { AgentCoreBaselineStack } from './agentcore-baseline-stack';
import { AgentCoreComplianceStack } from './agentcore-compliance-stack';
import { CostAlertsStack } from './cost-alerts-stack';
import { IdentityCenterAccessStack, IdentityCenterStack } from './identity-center-stack';
import { OrganizationServicesStack } from './organization-services-stack';
import { OrganizationStack } from './organization-stack';
import { PackageRegistryStack } from './package-registry-stack';
import { SecurityBaselineStack } from './security-baseline-stack';
import { ServiceCatalogStack } from './service-catalog-stack';
import { ServiceControlPoliciesStack } from './service-control-policies-stack';
import { RegionalWorkloadBaselineStack, WorkloadBaselineStack } from './workload-baseline-stack';

export function buildLandingZone(app: App, config: LandingZoneConfig, agentCore?: AgentCoreConfig) {
  const env: Environment = { account: config.managementAccountId, region: config.homeRegion };
  const tags = { 'lz:managed-by': 'cdk' };

  const organization = new OrganizationStack(app, 'lz-organization', {
    env,
    tags,
    config,
    terminationProtection: true,
    description: 'Landing zone: AWS Organization and OU tree',
  });

  const organizationServices = new OrganizationServicesStack(app, 'lz-organization-services', {
    env,
    tags,
    rootId: organization.organization.attrRootId,
    description: 'Landing zone: SCP policy type, organization trusted service access and centralized root access',
  });
  organizationServices.addStackDependency(organization);

  const costAlerts = new CostAlertsStack(app, 'lz-cost-alerts', {
    env,
    tags,
    config,
    organizationId: organization.organization.attrId,
    description: 'Landing zone: alerts topic, organization budget, cost anomaly detection',
  });
  costAlerts.addStackDependency(organization);

  const accounts = new AccountsStack(app, 'lz-accounts', {
    env,
    tags,
    config,
    ouIds: organization.ouIds,
    alertsTopicArn: costAlerts.alertsTopic.topicArn,
    terminationProtection: true,
    description: 'Landing zone: member accounts and per-account budgets',
  });

  const identityCenter = new IdentityCenterStack(app, 'lz-identity-center', {
    env,
    tags,
    config,
    description: 'Landing zone: Identity Center permission sets',
  });

  const identityCenterAccess = new IdentityCenterAccessStack(app, 'lz-identity-center-access', {
    env,
    tags,
    config,
    permissionSetArns: identityCenter.permissionSetArns,
    accountIds: accounts.accountIds,
    description: 'Landing zone: Identity Center user access per account',
  });

  const securityBaseline = new SecurityBaselineStack(app, 'lz-security-baseline', {
    env,
    tags,
    config,
    organizationId: organization.organization.attrId,
    terminationProtection: true,
    description: 'Landing zone: organization trail, log bucket, access analyzer and security alerts',
  });
  securityBaseline.addStackDependency(organizationServices);
  securityBaseline.addStackDependency(costAlerts);

  const workloadBaseline = new WorkloadBaselineStack(app, 'lz-workload-baseline', {
    env,
    tags,
    config,
    ouIds: organization.ouIds,
    accountIds: accounts.accountIds,
    terminationProtection: true,
    description: 'Landing zone: per-team StackSets with CDK bootstrap and workload permissions boundary',
  });
  // Service-managed StackSets need StackSets trusted access (organization services stack).
  workloadBaseline.addStackDependency(organizationServices);

  const regionalWorkloadBaseline = config.regionalWorkloads?.length
    ? new RegionalWorkloadBaselineStack(app, 'lz-regional-workload-baseline', {
        env, tags, config, ouIds: organization.ouIds, accountIds: accounts.accountIds,
        description: 'Landing zone: opt-in workload bootstrap and private networks in additional Regions',
      })
    : undefined;
  regionalWorkloadBaseline?.addStackDependency(workloadBaseline);

  const serviceControlPolicies = new ServiceControlPoliciesStack(app, 'lz-service-control-policies', {
    env,
    tags,
    config,
    agentCore,
    ouIds: organization.ouIds,
    terminationProtection: true,
    description: 'Landing zone: service control policies for workload accounts',
  });
  // SCPs can only be created once the policy type is enabled on the root.
  serviceControlPolicies.addStackDependency(organizationServices);

  const packageRegistry = new PackageRegistryStack(app, 'lz-package-registry', {
    env,
    tags,
    organizationId: organization.organization.attrId,
    terminationProtection: true,
    description: 'Landing zone: organization-wide CodeArtifact npm registry for shared @lz/* packages',
  });
  packageRegistry.addStackDependency(organization);

  const serviceCatalog = new ServiceCatalogStack(app, 'lz-service-catalog', {
    env,
    tags,
    config,
    ouIds: organization.ouIds,
    organizationId: organization.organization.attrId,
    description: 'Landing zone: self-service portfolio (repository, pipeline, AgentCore starter and endpoint products)',
  });
  // OU shares need Service Catalog organizations access; provisioning needs the tooling baseline and package registry.
  serviceCatalog.addStackDependency(organizationServices);
  serviceCatalog.addStackDependency(workloadBaseline);
  serviceCatalog.addStackDependency(packageRegistry);

  // Opt-in: no AgentCore prerequisites anywhere unless environments are configured.
  let agentCoreBaseline: AgentCoreBaselineStack | undefined;
  let agentCoreCompliance: AgentCoreComplianceStack | undefined;
  if (agentCore?.teams.some((team) => team.environments.length > 0)) {
    agentCoreBaseline = new AgentCoreBaselineStack(app, 'lz-agentcore-baseline', {
      env,
      tags,
      config,
      agentCore,
      ouIds: organization.ouIds,
      organizationId: organization.organization.attrId,
      terminationProtection: true,
      description: 'Landing zone: AWS Config prerequisites in AgentCore-enabled accounts',
    });
    // Service-managed StackSets need StackSets trusted access; event forwarder needs the workload boundary and bus policy.
    agentCoreBaseline.addStackDependency(organizationServices);
    agentCoreBaseline.addStackDependency(workloadBaseline);
    agentCoreBaseline.addStackDependency(securityBaseline);
    serviceCatalog.addStackDependency(agentCoreBaseline);

    agentCoreCompliance = new AgentCoreComplianceStack(app, 'lz-agentcore-compliance', {
      env,
      tags,
      config,
      agentCore,
      accountIds: accounts.accountIds,
      description: 'Landing zone: AWS Config organization rules for AgentCore and their evaluator Lambda',
    });
    // The rules need the member recorders, and the custom rules the member evaluator role.
    agentCoreCompliance.addStackDependency(agentCoreBaseline);
  }

  return {
    organization,
    organizationServices,
    costAlerts,
    accounts,
    identityCenter,
    identityCenterAccess,
    securityBaseline,
    workloadBaseline,
    ...(regionalWorkloadBaseline && { regionalWorkloadBaseline }),
    serviceControlPolicies,
    packageRegistry,
    serviceCatalog,
    ...(agentCoreBaseline && { agentCoreBaseline }),
    ...(agentCoreCompliance && { agentCoreCompliance }),
  };
}
