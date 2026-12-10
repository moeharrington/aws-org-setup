export type EnvironmentName = 'dev' | 'stg' | 'prd' | 'tooling';

export interface TeamConfig {
  readonly name: string;
  readonly environments: readonly EnvironmentName[];
}

export type PermissionSetName = 'Viewer' | 'Deployer' | 'DevPowerUser' | 'PlatformAdmin';

export const MANAGEMENT_ACCOUNT_KEY = 'management';

export interface UserAccess {
  /** Sign-in name in the Identity Center directory. Changing it or `email` replaces the user. */
  readonly userName: string;
  readonly displayName: string;
  readonly givenName: string;
  readonly familyName: string;
  readonly email: string;
  /** Keyed by member account name, or MANAGEMENT_ACCOUNT_KEY. */
  readonly access: Readonly<Record<string, readonly PermissionSetName[]>>;
}

export interface IdentityCenterConfig {
  /** Enabled in the console: organization instances can't be created through the API. */
  readonly instanceArn: string;
  readonly identityStoreId: string;
  readonly users: readonly UserAccess[];
}

export interface LoggingConfig {
  /** Log objects (CloudTrail logs and digests) are deleted this many days after delivery. */
  readonly retentionDays: number;
  /** Compliance-mode Object Lock: nobody, not even root, can delete or alter a log object for this long. */
  readonly objectLockDays: number;
}

export interface AccountNetworkConfig {
  readonly cidr: string;
  readonly subnets: readonly { readonly availabilityZoneId: string; readonly cidr: string }[];
}

export interface RegionalWorkloadConfig {
  readonly team: string;
  readonly environment: Exclude<EnvironmentName, 'tooling'>;
  readonly region: string;
  readonly network: AccountNetworkConfig;
}

export interface LandingZoneConfig {
  readonly managementAccountId: string;
  readonly homeRegion: string;
  readonly homeNetwork?: AccountNetworkConfig;
  readonly regionalWorkloads?: readonly RegionalWorkloadConfig[];
  readonly alertEmail: string;
  /** `{name}` is replaced by the account name; each AWS account needs a unique root email. */
  readonly memberAccountEmailTemplate: string;
  readonly organizationMonthlyBudgetUsd: number;
  readonly memberAccountMonthlyBudgetUsd: number;
  /** Per-account budget, keyed by member account name; overrides memberAccountMonthlyBudgetUsd. */
  readonly memberAccountBudgetOverridesUsd?: Readonly<Record<string, number>>;
  readonly costAnomalyAlertThresholdUsd: number;
  /** AWS auto-creates one AWS-services monitor per account and allows only one, so we subscribe to it. */
  readonly servicesAnomalyMonitorArn: string;
  readonly teams: readonly TeamConfig[];
  readonly identityCenter: IdentityCenterConfig;
  readonly logging: LoggingConfig;
}

export const landingZoneConfig: LandingZoneConfig = {
  managementAccountId: '537184156408',
  homeRegion: 'us-east-1',
  alertEmail: 'mr.behbooei@icloud.com',
  memberAccountEmailTemplate: 'behbooei+lz-{name}@gmail.com',
  organizationMonthlyBudgetUsd: 50,
  memberAccountMonthlyBudgetUsd: 10,
  // AgentCore probe: VPC interface endpoints are about $7.30/month each.
  memberAccountBudgetOverridesUsd: { 'team-a-dev': 40 },
  costAnomalyAlertThresholdUsd: 5,
  servicesAnomalyMonitorArn: 'arn:aws:ce::537184156408:anomalymonitor/92d93871-c62e-4676-96e6-b5bb3ae84811',
  teams: [{ name: 'team-a', environments: ['dev', 'stg', 'prd', 'tooling'] }],
  identityCenter: {
    instanceArn: 'arn:aws:sso:::instance/ssoins-7223f1bfc4c59d86',
    identityStoreId: 'd-9066647fd4',
    users: [
      {
        userName: 'behbooei@gmail.com',
        displayName: 'mobehar',
        givenName: 'Moe',
        familyName: 'Harrington',
        email: 'behbooei@gmail.com',
        access: {
          [MANAGEMENT_ACCOUNT_KEY]: ['PlatformAdmin'],
          'team-a-dev': ['Viewer', 'Deployer', 'DevPowerUser'],
          'team-a-stg': ['Viewer', 'Deployer'],
          'team-a-prd': ['Viewer', 'Deployer'],
          'team-a-tooling': ['Viewer', 'Deployer'],
        },
      },
    ],
  },
  // PoC: keep logs just long enough to investigate; CloudTrail event history still keeps 90 days for free.
  logging: { retentionDays: 3, objectLockDays: 1 },
};

export const ALERTS_TOPIC_NAME = 'lz-alerts';
export const ORGANIZATION_BUDGET_NAME = 'lz-organization-monthly';
export const COST_ANOMALY_SUBSCRIPTION_NAME = 'lz-cost-anomalies';
export const ORGANIZATION_TRAIL_NAME = 'lz-organization-trail';
export const ACCESS_ANALYZER_NAME = 'lz-organization';
/** CDK bootstrap qualifier in every account; must match `@aws-cdk/core:bootstrapQualifier` in cdk.json. */
export const CDK_QUALIFIER = 'lz';
/** Permissions boundary for every role created in workload accounts and for DevPowerUser. */
export const WORKLOAD_BOUNDARY_NAME = 'lz-workload-boundary';
export const WORKLOAD_GUARDRAILS_SCP_NAME = 'lz-workload-guardrails';
export const CICD_ONLY_SCP_NAME = 'lz-cicd-only';
/** Environments where humans only read and operate pipelines; every change goes through CI/CD. */
export const CICD_ONLY_ENVIRONMENTS: readonly EnvironmentName[] = ['stg', 'prd', 'tooling'];

export const workloadBaselineStackSetName = (team: string) => `lz-${team}-workload-baseline`;
export const toolingBaselineStackSetName = (team: string) => `lz-${team}-tooling-baseline`;
export const networkStackSetName = (team: string) => `lz-${team}-network`;
export const NETWORK_GUARDRAILS_SCP_NAME = 'lz-network-guardrails';

/**
 * The one VPC in every team account, created by the platform: isolated subnets, no internet or NAT gateway. Agent
 * Runtimes in VPC mode support only some AZ IDs (use1-az1, -az2, -az4, -az6).
 */
export const ACCOUNT_NETWORK: AccountNetworkConfig = {
  cidr: '10.0.0.0/16',
  subnets: [{ availabilityZoneId: 'use1-az1', cidr: '10.0.0.0/24' }],
};
/** Launch role of the lz-vpc-endpoint product, in every team account; the only non-platform role that may manage endpoints. */
export const ENDPOINTS_LAUNCH_ROLE_NAME = 'lz-catalog-endpoints-launch';
export const ACCOUNT_SERVICES_PORTFOLIO_NAME = 'lz-account-services';

/** Organization-wide CodeArtifact registry in the management account for shared `@lz/*` CDK packages. */
export const CODEARTIFACT_DOMAIN_NAME = 'lz';
export const CODEARTIFACT_REPOSITORY_NAME = 'packages';
export const CODEARTIFACT_NPM_SCOPE = '@lz';
export const codeArtifactNpmHost = (owner: string, region: string) =>
  `${CODEARTIFACT_DOMAIN_NAME}-${owner}.d.codeartifact.${region}.amazonaws.com/npm/${CODEARTIFACT_REPOSITORY_NAME}/`;
export const codeArtifactNpmEndpoint = (config: LandingZoneConfig) =>
  `https://${codeArtifactNpmHost(config.managementAccountId, config.homeRegion)}`;

/** Service Catalog launch role: same name in the management account (portfolio owner) and every tooling account. */
export const CATALOG_LAUNCH_ROLE_NAME = 'lz-catalog-launch';
export const CATALOG_PORTFOLIO_NAME = 'lz-self-service';
/** SSM parameters the platform writes into tooling accounts (team name and its account ids) for catalog products. */
export const PLATFORM_PARAMETER_PREFIX = '/lz';
export const platformParameterName = (name: string) => `${PLATFORM_PARAMETER_PREFIX}/${name}`;
/** Environments a catalog pipeline deploys to, in order; their account ids are published as SSM parameters. */
export const PIPELINE_ENVIRONMENTS = ['dev', 'stg', 'prd'] as const satisfies readonly EnvironmentName[];
/** Shared CodePipeline artifact bucket in every tooling account (CloudFormation Fn::Sub syntax). */
export const PIPELINE_ARTIFACT_BUCKET_NAME = 'lz-pipeline-artifacts-${AWS::AccountId}-${AWS::Region}';
export const PIPELINE_ARTIFACT_BUCKET_PREFIX = 'lz-pipeline-artifacts-';

export const memberAccountBudgetUsd = (config: LandingZoneConfig, accountName: string) =>
  config.memberAccountBudgetOverridesUsd?.[accountName] ?? config.memberAccountMonthlyBudgetUsd;

export const logBucketName = (config: LandingZoneConfig) => `lz-logs-${config.managementAccountId}-${config.homeRegion}`;
export const catalogSeedBucketName = (config: LandingZoneConfig) =>
  `lz-catalog-seeds-${config.managementAccountId}-${config.homeRegion}`;

/** OU paths below the root, e.g. "Workloads/team-a/prd". Parents come before children. */
export function organizationalUnitPaths(config: LandingZoneConfig): string[] {
  const paths = ['Workloads', 'Suspended'];
  for (const team of config.teams) {
    paths.push(`Workloads/${team.name}`);
    for (const env of team.environments) {
      paths.push(`Workloads/${team.name}/${env}`);
    }
  }
  return paths;
}

export interface MemberAccount {
  readonly name: string;
  readonly email: string;
  readonly ouPath: string;
  readonly team: string;
  readonly environment: EnvironmentName;
}

export function memberAccounts(config: LandingZoneConfig): MemberAccount[] {
  const email = (name: string) => config.memberAccountEmailTemplate.replace('{name}', name);
  // Log archive and security tooling live in the management account rather than dedicated
  // accounts to keep account count and cost down; the workload accounts are the focus.
  const accounts: MemberAccount[] = [];
  for (const team of config.teams) {
    for (const environment of team.environments) {
      const name = `${team.name}-${environment}`;
      accounts.push({ name, email: email(name), ouPath: `Workloads/${team.name}/${environment}`, team: team.name, environment });
    }
  }
  return accounts;
}

export interface AccountAssignment {
  readonly userName: string;
  readonly accountName: string;
  readonly permissionSet: PermissionSetName;
}

/** Flattens and validates user access: PlatformAdmin only (and alone) in the management account, DevPowerUser only in dev accounts. */
export function accountAssignments(config: LandingZoneConfig): AccountAssignment[] {
  const environments = new Map(memberAccounts(config).map((a) => [a.name, a.environment]));
  const assignments: AccountAssignment[] = [];
  for (const user of config.identityCenter.users) {
    for (const [accountName, permissionSets] of Object.entries(user.access)) {
      if (accountName !== MANAGEMENT_ACCOUNT_KEY && !environments.has(accountName)) {
        throw new Error(`${user.userName}: unknown account '${accountName}'`);
      }
      for (const permissionSet of permissionSets) {
        const allowed =
          accountName === MANAGEMENT_ACCOUNT_KEY
            ? permissionSet === 'PlatformAdmin'
            : permissionSet !== 'PlatformAdmin' && (permissionSet !== 'DevPowerUser' || environments.get(accountName) === 'dev');
        if (!allowed) {
          throw new Error(`${user.userName}: ${permissionSet} is not allowed in '${accountName}'`);
        }
        assignments.push({ userName: user.userName, accountName, permissionSet });
      }
    }
  }
  return assignments;
}
