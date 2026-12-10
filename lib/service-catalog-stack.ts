import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AssetStaging, CustomResource, Duration, FileAssetPackaging, Names, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import { AnyPrincipal, PolicyStatement, type IRole } from 'aws-cdk-lib/aws-iam';
import { Architecture, Code, Function, Runtime } from 'aws-cdk-lib/aws-lambda';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { BlockPublicAccess, Bucket, BucketEncryption, ObjectOwnership } from 'aws-cdk-lib/aws-s3';
import {
  CfnPortfolioPrincipalAssociation,
  CloudFormationProduct,
  CloudFormationTemplate,
  Portfolio,
  ProductStackHistory,
  type ProductStack,
} from 'aws-cdk-lib/aws-servicecatalog';
import { Provider } from 'aws-cdk-lib/custom-resources';
import type { Construct } from 'constructs';
import {
  ACCOUNT_SERVICES_PORTFOLIO_NAME,
  CATALOG_LAUNCH_ROLE_NAME,
  CATALOG_PORTFOLIO_NAME,
  ENDPOINTS_LAUNCH_ROLE_NAME,
  catalogSeedBucketName,
  type LandingZoneConfig,
} from '../config/landing-zone';
import { AgentCoreStarterProduct } from './catalog/agentcore-starter-product';
import { ContainerPipelineProduct, PipelineProduct } from './catalog/pipeline-product';
import { RepositoryProduct } from './catalog/repository-product';
import { VpcEndpointProduct } from './catalog/vpc-endpoint-product';

/** Committed product templates: a released version can't change, a template change needs a new version name. */
export const PRODUCT_SNAPSHOT_DIRECTORY = join(__dirname, '..', 'product-stack-snapshots');

/** Principal name sharing: every account the portfolio is shared with grants its Deployer role (Identity Center). */
export const CATALOG_PROVISIONER_PATTERN = 'arn:aws:iam:::role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_Deployer_*';

export const CATALOG_PRODUCTS = {
  repository: {
    name: 'lz-repository',
    version: 'v2',
    previousVersions: ['v1'],
    description: 'CodeCommit repository for a team application. Terminating the product keeps the repository.',
  },
  pipeline: {
    name: 'lz-pipeline',
    version: 'v4',
    previousVersions: ['v1', 'v2', 'v3'],
    description:
      'CI/CD for a repository with a CDK app: Dev on push, Stg and Prd after approval, optional check stages. ' +
      'Terminating the product deletes the pipeline only.',
  },
  containerPipeline: {
    name: 'lz-container-pipeline',
    version: 'v2',
    previousVersions: ['v1'],
    description: 'AgentCore CI/CD for apps with CDK Docker image assets. Dev on push, Stg and Prd after approval.',
  },
  governedMcp: {
    name: 'lz-governed-mcp',
    version: 'v5',
    previousVersions: ['v1', 'v2', 'v3', 'v4'],
    description:
      'AgentCore P1 starter (Governed MCP service): seeds a retained repository consuming @lz/agentcore-constructs from ' +
      'CodeArtifact and wires a validated Dev/Stg/Prd pipeline.',
  },
  userContextAgent: {
    name: 'lz-user-context-agent',
    version: 'v5',
    previousVersions: ['v1', 'v2', 'v3', 'v4'],
    description:
      'AgentCore P2 starter (Interactive user-context agent): seeds a retained repository consuming @lz/agentcore-constructs ' +
      'from CodeArtifact and wires a ZIP-packaging Dev/Stg/Prd pipeline. Needs bedrock-runtime and bedrock-agentcore.gateway endpoints.',
  },
  eventDrivenAgent: {
    name: 'lz-event-driven-agent',
    version: 'v5',
    previousVersions: ['v1', 'v2', 'v3', 'v4'],
    description:
      'AgentCore P3 starter (Event-driven agent with DLQ & idempotency): seeds a retained repository consuming @lz/agentcore-constructs ' +
      'from CodeArtifact and wires a ZIP-packaging Dev/Stg/Prd pipeline. Needs bedrock-runtime and bedrock-agentcore.gateway endpoints.',
  },
  approvalAgent: {
    name: 'lz-approval-agent',
    version: 'v5',
    previousVersions: ['v1', 'v2', 'v3', 'v4'],
    description:
      'AgentCore P4 starter (Human-approval workflow): seeds a retained repository with separated proposal, Cognito approver ' +
      'decision, and single-use ACID executor on @lz/agentcore-constructs, plus a ZIP-packaging Dev/Stg/Prd pipeline.',
  },
  vpcEndpoint: {
    name: 'lz-vpc-endpoint',
    version: 'v2',
    previousVersions: ['v1'],
    description:
      'Single configurable interface VPC endpoint in the account VPC (Service parameter, ~$7.20/month per AZ). ' +
      'Provision one per required service; terminating removes the endpoint.',
  },
} as const;

/** Products of the account-services portfolio, which every team account sees; the rest are for tooling accounts. */
export const ACCOUNT_SERVICES: readonly (keyof typeof CATALOG_PRODUCTS)[] = ['vpcEndpoint'];

/** CloudFormation has no OU share resource; Service Catalog runs one share operation per portfolio at a time. */
const SHARE_HANDLER = `
const sc = require('@aws-sdk/client-service-catalog');
const client = new sc.ServiceCatalogClient({});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function send(command) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await client.send(command);
    } catch (error) {
      if (error.name !== 'InvalidStateException' || attempt === 30) throw error;
      await sleep(10000);
    }
  }
}

async function waitFor(token) {
  for (;;) {
    const status = await client.send(new sc.DescribePortfolioShareStatusCommand({ PortfolioShareToken: token }));
    if (status.Status === 'COMPLETED') return;
    if (status.Status === 'ERROR' || status.Status === 'COMPLETED_WITH_ERRORS') {
      throw new Error('Portfolio share ' + status.Status + ': ' + JSON.stringify(status.ShareDetails));
    }
    await sleep(5000);
  }
}

exports.handler = async (event) => {
  const { PortfolioId, OrganizationalUnitId } = event.ResourceProperties;
  const id = PortfolioId + '/' + OrganizationalUnitId;
  if (event.RequestType === 'Delete') {
    const [portfolioId, ouId] = event.PhysicalResourceId.split('/');
    try {
      const { PortfolioShareToken } = await send(new sc.DeletePortfolioShareCommand({
        PortfolioId: portfolioId,
        OrganizationNode: { Type: 'ORGANIZATIONAL_UNIT', Value: ouId },
      }));
      await waitFor(PortfolioShareToken);
    } catch (error) {
      if (error.name !== 'ResourceNotFoundException') throw error;
    }
    return { PhysicalResourceId: event.PhysicalResourceId };
  }
  // A changed portfolio or OU is a new share; CloudFormation then deletes the old one.
  if (event.RequestType === 'Update' && event.PhysicalResourceId === id) return { PhysicalResourceId: id };
  const { PortfolioShareToken } = await send(new sc.CreatePortfolioShareCommand({
    PortfolioId,
    OrganizationNode: { Type: 'ORGANIZATIONAL_UNIT', Value: OrganizationalUnitId },
    SharePrincipals: true,
  }));
  await waitFor(PortfolioShareToken);
  return { PhysicalResourceId: id };
};
`;

export interface ServiceCatalogStackProps extends StackProps {
  readonly config: LandingZoneConfig;
  readonly ouIds: ReadonlyMap<string, string>;
  readonly organizationId: string;
}

/**
 * Two portfolios in the management account. The self-service portfolio, shared with every team's tooling OU: Deployers
 * provision a repository and a platform-owned pipeline with the tooling account's lz-catalog-launch role. The account
 * services portfolio, shared with every team OU: Deployers add interface endpoints to the account VPC with
 * lz-catalog-endpoints-launch.
 */
export class ServiceCatalogStack extends Stack {
  readonly portfolio: Portfolio;
  readonly accountServicesPortfolio: Portfolio;
  readonly seedBucket: Bucket;
  readonly productStacks: Record<keyof typeof CATALOG_PRODUCTS, ProductStack>;

  constructor(scope: Construct, id: string, props: ServiceCatalogStackProps) {
    super(scope, id, props);
    const { config, ouIds, organizationId } = props;

    // Versioned, retained release store for starter seed ZIPs read cross-account by tooling launch roles.
    this.seedBucket = new Bucket(this, 'SeedBucket', {
      bucketName: catalogSeedBucketName(config),
      versioned: true,
      encryption: BucketEncryption.S3_MANAGED,
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      objectOwnership: ObjectOwnership.BUCKET_OWNER_ENFORCED,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    this.seedBucket.addToResourcePolicy(
      new PolicyStatement({
        sid: 'AllowLaunchRoleReadSeeds',
        principals: [new AnyPrincipal()],
        actions: ['s3:GetObject', 's3:GetObjectVersion'],
        resources: [this.seedBucket.arnForObjects('*')],
        conditions: {
          StringEquals: { 'aws:PrincipalOrgID': organizationId },
          ArnLike: { 'aws:PrincipalArn': `arn:${this.partition}:iam::*:role/${CATALOG_LAUNCH_ROLE_NAME}` },
        },
      }),
    );

    this.portfolio = new Portfolio(this, 'Portfolio', {
      displayName: CATALOG_PORTFOLIO_NAME,
      providerName: 'Platform team',
      description: 'Landing zone self-service: repositories and CI/CD pipelines for team tooling accounts',
    });
    this.accountServicesPortfolio = new Portfolio(this, 'AccountServicesPortfolio', {
      displayName: ACCOUNT_SERVICES_PORTFOLIO_NAME,
      providerName: 'Platform team',
      description: 'Landing zone account services: configurable interface endpoints for the account VPC',
    });

    this.productStacks = {
      repository: new RepositoryProduct(this, 'RepositoryProduct'),
      pipeline: new PipelineProduct(this, 'PipelineProduct'),
      containerPipeline: new ContainerPipelineProduct(this, 'ContainerPipelineProduct'),
      governedMcp: new AgentCoreStarterProduct(this, 'GovernedMcpProduct', { assetBucket: this.seedBucket, pattern: 'governed-mcp' }),
      userContextAgent: new AgentCoreStarterProduct(this, 'UserContextAgentProduct', { assetBucket: this.seedBucket, pattern: 'user-context-agent' }),
      eventDrivenAgent: new AgentCoreStarterProduct(this, 'EventDrivenAgentProduct', { assetBucket: this.seedBucket, pattern: 'event-driven-agent' }),
      approvalAgent: new AgentCoreStarterProduct(this, 'ApprovalAgentProduct', { assetBucket: this.seedBucket, pattern: 'approval-agent' }),
      vpcEndpoint: new VpcEndpointProduct(this, 'VpcEndpointProduct'),
    };

    const launchRoles = new Map<Portfolio, IRole>();
    for (const [key, definition] of Object.entries(CATALOG_PRODUCTS) as [keyof typeof CATALOG_PRODUCTS, (typeof CATALOG_PRODUCTS)[keyof typeof CATALOG_PRODUCTS]][]) {
      const productStack = this.productStacks[key];
      const history = new ProductStackHistory(this, `${definition.name}-history`, {
        productStack,
        currentVersionName: definition.version,
        currentVersionLocked: true,
        directory: PRODUCT_SNAPSHOT_DIRECTORY,
      });
      const previousVersions = definition.previousVersions.map((version) => {
        const previous = history.versionFromSnapshot(version);
        const wasCurrentVersion =
          (productStack instanceof AgentCoreStarterProduct && ['v2', 'v3', 'v4'].includes(version)) ||
          ((key === 'containerPipeline' || key === 'vpcEndpoint') && version === 'v1');
        if (!wasCurrentVersion) return previous;

        // Service Catalog matches versions by name and URL. ProductStack published these versions under the raw
        // template SHA-256, while versionFromSnapshot uses the S3 Asset fingerprint of the same bytes.
        const snapshot = join(PRODUCT_SNAPSHOT_DIRECTORY, `${Names.uniqueId(history)}.${productStack.artifactId}.${version}.product.template.json`);
        const staged = new AssetStaging(this, `${definition.name}-${version}-template`, { sourcePath: snapshot });
        const { httpUrl } = this.synthesizer.addFileAsset({
          sourceHash: createHash('sha256').update(readFileSync(snapshot)).digest('hex'),
          fileName: staged.relativeStagedPath(this),
          packaging: FileAssetPackaging.FILE,
          displayName: `${definition.name} ${version} template`,
        });
        return { ...previous, cloudFormationTemplate: CloudFormationTemplate.fromUrl(httpUrl) };
      });
      const product = new CloudFormationProduct(this, definition.name, {
        productName: definition.name,
        owner: 'Platform team',
        description: definition.description,
        productVersions: [
          ...previousVersions,
          history.currentVersion(),
        ],
      });
      const portfolio = ACCOUNT_SERVICES.includes(key) ? this.accountServicesPortfolio : this.portfolio;
      portfolio.addProduct(product);
      // The launch role name must exist in this account too; the first call creates it (without permissions).
      const launchRole = launchRoles.get(portfolio);
      if (launchRole) portfolio.setLocalLaunchRole(product, launchRole);
      else {
        const roleName = portfolio === this.portfolio ? CATALOG_LAUNCH_ROLE_NAME : ENDPOINTS_LAUNCH_ROLE_NAME;
        launchRoles.set(portfolio, portfolio.setLocalLaunchRoleName(product, roleName));
      }
    }

    const provisioners = new CfnPortfolioPrincipalAssociation(this, 'DeployerAccess', {
      portfolioId: this.portfolio.portfolioId,
      principalArn: CATALOG_PROVISIONER_PATTERN,
      principalType: 'IAM_PATTERN',
    });
    const accountServicesProvisioners = new CfnPortfolioPrincipalAssociation(this, 'AccountServicesDeployerAccess', {
      portfolioId: this.accountServicesPortfolio.portfolioId,
      principalArn: CATALOG_PROVISIONER_PATTERN,
      principalType: 'IAM_PATTERN',
    });

    const logGroup = new LogGroup(this, 'CustomResourceLogs', {
      retention: RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const shareHandler = new Function(this, 'PortfolioShareHandler', {
      description: 'Landing zone: shares the self-service portfolio with an OU',
      runtime: Runtime.NODEJS_22_X,
      architecture: Architecture.ARM_64,
      handler: 'index.handler',
      code: Code.fromInline(SHARE_HANDLER),
      timeout: Duration.minutes(10),
      logGroup,
    });
    shareHandler.addToRolePolicy(
      new PolicyStatement({
        actions: ['servicecatalog:CreatePortfolioShare', 'servicecatalog:DeletePortfolioShare'],
        resources: [this.portfolio.portfolioArn, this.accountServicesPortfolio.portfolioArn],
      }),
    );
    // Service Catalog checks the OU with the caller's credentials.
    shareHandler.addToRolePolicy(
      new PolicyStatement({
        actions: ['servicecatalog:DescribePortfolioShareStatus', 'organizations:Describe*', 'organizations:List*'],
        resources: ['*'],
      }),
    );
    const provider = new Provider(this, 'PortfolioShareProvider', { onEventHandler: shareHandler, logGroup });

    let previous: CustomResource | undefined;
    for (const team of config.teams) {
      const ouId = ouIds.get(`Workloads/${team.name}/tooling`);
      if (!ouId) throw new Error(`Team ${team.name} needs a Workloads/${team.name}/tooling OU`);
      const share = new CustomResource(this, `Share-${team.name}`, {
        serviceToken: provider.serviceToken,
        resourceType: 'Custom::PortfolioOrganizationShare',
        properties: { PortfolioId: this.portfolio.portfolioId, OrganizationalUnitId: ouId },
      });
      share.node.addDependency(this.portfolio, provisioners, this.seedBucket);
      // One share operation at a time.
      if (previous) share.node.addDependency(previous);
      previous = share;
    }
    for (const team of config.teams) {
      const ouId = ouIds.get(`Workloads/${team.name}`);
      if (!ouId) throw new Error(`Team ${team.name} needs a Workloads/${team.name} OU`);
      const share = new CustomResource(this, `AccountServicesShare-${team.name}`, {
        serviceToken: provider.serviceToken,
        resourceType: 'Custom::PortfolioOrganizationShare',
        properties: { PortfolioId: this.accountServicesPortfolio.portfolioId, OrganizationalUnitId: ouId },
      });
      share.node.addDependency(this.accountServicesPortfolio, accountServicesProvisioners);
      if (previous) share.node.addDependency(previous);
      previous = share;
    }
  }
}
