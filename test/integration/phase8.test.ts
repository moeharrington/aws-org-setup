import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import { GetRoleCommand, IAMClient } from '@aws-sdk/client-iam';
import {
  ListAWSServiceAccessForOrganizationCommand,
  ListRootsCommand,
  OrganizationsClient,
  paginateListAccounts,
  paginateListOrganizationalUnitsForParent,
} from '@aws-sdk/client-organizations';
import {
  GetBucketEncryptionCommand,
  GetBucketLifecycleConfigurationCommand,
  GetBucketPolicyCommand,
  GetPublicAccessBlockCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import {
  DescribeConstraintCommand,
  DescribePortfolioSharesCommand,
  DescribeProvisioningParametersCommand,
  GetAWSOrganizationsAccessStatusCommand,
  ListConstraintsForPortfolioCommand,
  ListLaunchPathsCommand,
  ListPortfoliosCommand,
  ListPrincipalsForPortfolioCommand,
  ListProvisioningArtifactsCommand,
  ProvisionProductCommand,
  SearchProductsAsAdminCommand,
  SearchProductsCommand,
  ServiceCatalogClient,
} from '@aws-sdk/client-service-catalog';
import { GetParametersCommand, SSMClient } from '@aws-sdk/client-ssm';
import {
  CATALOG_LAUNCH_ROLE_NAME,
  CATALOG_PORTFOLIO_NAME,
  PIPELINE_ARTIFACT_BUCKET_PREFIX,
  PIPELINE_ENVIRONMENTS,
  WORKLOAD_BOUNDARY_NAME,
  landingZoneConfig as config,
  platformParameterName,
} from '../../config/landing-zone';
import { ORGANIZATION_ACCESS_ROLE_NAME } from '../../lib/accounts-stack';
import { ACCOUNT_SERVICES, CATALOG_PRODUCTS, CATALOG_PROVISIONER_PATTERN } from '../../lib/service-catalog-stack';
import { assumeRole, errorName, ssoRoleCredentials, type Credentials } from './helpers';

// Phase 8 deployed state (read-only): the self-service portfolio in the management account, its share to every
// team's tooling OU, the tooling baseline (launch role, parameters, artifact bucket) and who can see the products.
// Provisioning and the pipeline run are exercised by test/e2e/catalog-pipeline.test.ts.

const region = config.homeRegion;
const team = config.teams[0].name;
const toolingCatalogEntries = (Object.entries(CATALOG_PRODUCTS) as [keyof typeof CATALOG_PRODUCTS, (typeof CATALOG_PRODUCTS)[keyof typeof CATALOG_PRODUCTS]][]).filter(
  ([key]) => !ACCOUNT_SERVICES.includes(key),
);
const productNames = toolingCatalogEntries.map(([, p]) => p.name).sort();

describe('phase 8: self-service catalog (deployed)', () => {
  const organizations = new OrganizationsClient({ region });
  const servicecatalog = new ServiceCatalogClient({ region });
  const accounts = new Map<string, string>(); // `${team}-${env}` -> id
  const accountId = (env: string) => accounts.get(`${team}-${env}`)!;
  let portfolioId: string;
  let toolingAdmin: Credentials;

  async function ouId(path: string) {
    const { Roots } = await organizations.send(new ListRootsCommand({}));
    let parent = Roots![0].Id!;
    for (const name of path.split('/')) {
      let found: string | undefined;
      for await (const page of paginateListOrganizationalUnitsForParent({ client: organizations }, { ParentId: parent })) {
        found ??= page.OrganizationalUnits?.find((ou) => ou.Name === name)?.Id;
      }
      assert.ok(found, `OU ${path}`);
      parent = found;
    }
    return parent;
  }

  before(async () => {
    for await (const page of paginateListAccounts({ client: organizations }, {})) {
      for (const account of page.Accounts ?? []) accounts.set(account.Name!, account.Id!);
    }
    const { PortfolioDetails } = await servicecatalog.send(new ListPortfoliosCommand({}));
    portfolioId = PortfolioDetails!.find((p) => p.DisplayName === CATALOG_PORTFOLIO_NAME)!.Id!;
    toolingAdmin = await assumeRole({ RoleArn: `arn:aws:iam::${accountId('tooling')}:role/${ORGANIZATION_ACCESS_ROLE_NAME}` });
  });

  describe('management account', () => {
    test('Service Catalog has AWS Organizations access', async () => {
      const { AccessStatus } = await servicecatalog.send(new GetAWSOrganizationsAccessStatusCommand({}));
      assert.equal(AccessStatus, 'ENABLED');
      const { EnabledServicePrincipals } = await organizations.send(new ListAWSServiceAccessForOrganizationCommand({}));
      assert.ok(EnabledServicePrincipals!.some((p) => p.ServicePrincipal === 'servicecatalog.amazonaws.com'));
    });

    test('the portfolio holds exactly the platform products, each with its locked version active', async () => {
      const { ProductViewDetails } = await servicecatalog.send(new SearchProductsAsAdminCommand({ PortfolioId: portfolioId }));
      const products = ProductViewDetails!.map((d) => d.ProductViewSummary!);
      assert.deepEqual(products.map((p) => p.Name).sort(), productNames);
      for (const [, definition] of toolingCatalogEntries) {
        const product = products.find((p) => p.Name === definition.name)!;
        const { ProvisioningArtifactDetails } = await servicecatalog.send(new ListProvisioningArtifactsCommand({ ProductId: product.ProductId }));
        const active = ProvisioningArtifactDetails!.filter((a) => a.Active).map((a) => a.Name);
        assert.ok(active.includes(definition.version), `${definition.name} ${definition.version} active (have ${active})`);
      }
    });

    test(`every product launches with the local role ${CATALOG_LAUNCH_ROLE_NAME}`, async () => {
      const { ProductViewDetails } = await servicecatalog.send(new SearchProductsAsAdminCommand({ PortfolioId: portfolioId }));
      for (const { ProductViewSummary } of ProductViewDetails!) {
        const { ConstraintDetails } = await servicecatalog.send(
          new ListConstraintsForPortfolioCommand({ PortfolioId: portfolioId, ProductId: ProductViewSummary!.ProductId }),
        );
        const launch = ConstraintDetails!.filter((c) => c.Type === 'LAUNCH');
        assert.equal(launch.length, 1, ProductViewSummary!.Name);
        const { ConstraintParameters } = await servicecatalog.send(new DescribeConstraintCommand({ Id: launch[0].ConstraintId }));
        assert.deepEqual(JSON.parse(ConstraintParameters!), { LocalRoleName: CATALOG_LAUNCH_ROLE_NAME });
      }
    });

    test('only Deployer sessions are portfolio principals', async () => {
      const { Principals } = await servicecatalog.send(new ListPrincipalsForPortfolioCommand({ PortfolioId: portfolioId }));
      assert.deepEqual(
        Principals!.map((p) => [p.PrincipalType, p.PrincipalARN]),
        [['IAM_PATTERN', CATALOG_PROVISIONER_PATTERN]],
      );
    });

    test('the portfolio is shared, with principals, to every team tooling OU and nothing else', async () => {
      const expected = await Promise.all(config.teams.map((t) => ouId(`Workloads/${t.name}/tooling`)));
      for (const type of ['ACCOUNT', 'ORGANIZATION', 'ORGANIZATIONAL_UNIT'] as const) {
        const { PortfolioShareDetails } = await servicecatalog.send(new DescribePortfolioSharesCommand({ PortfolioId: portfolioId, Type: type }));
        const shares = PortfolioShareDetails ?? [];
        if (type !== 'ORGANIZATIONAL_UNIT') {
          assert.deepEqual(shares, [], `${type} shares`);
          continue;
        }
        assert.deepEqual(shares.map((s) => s.PrincipalId).sort(), expected.sort());
        for (const share of shares) {
          assert.equal(share.Accepted, true);
          assert.equal(share.SharePrincipals, true);
        }
      }
    });
  });

  describe('tooling baseline', () => {
    test(`${CATALOG_LAUNCH_ROLE_NAME}: bounded, assumable by Service Catalog in this account only`, async () => {
      const { Role } = await new IAMClient({ region, credentials: toolingAdmin }).send(new GetRoleCommand({ RoleName: CATALOG_LAUNCH_ROLE_NAME }));
      assert.equal(Role!.PermissionsBoundary?.PermissionsBoundaryArn, `arn:aws:iam::${accountId('tooling')}:policy/${WORKLOAD_BOUNDARY_NAME}`);
      const trust = JSON.parse(decodeURIComponent(Role!.AssumeRolePolicyDocument!));
      assert.deepEqual(trust.Statement, [
        {
          Effect: 'Allow',
          Principal: { Service: 'servicecatalog.amazonaws.com' },
          Action: 'sts:AssumeRole',
          Condition: {
            StringEquals: { 'aws:SourceAccount': accountId('tooling') },
            ArnLike: { 'aws:SourceArn': `arn:aws:servicecatalog:${region}:${accountId('tooling')}:*` },
          },
        },
      ]);
    });

    test('platform parameters name the team and its environment accounts', async () => {
      const names = [platformParameterName('team'), ...PIPELINE_ENVIRONMENTS.map((env) => platformParameterName(`accounts/${env}`))];
      const { Parameters, InvalidParameters } = await new SSMClient({ region, credentials: toolingAdmin }).send(
        new GetParametersCommand({ Names: names }),
      );
      assert.deepEqual(InvalidParameters, []);
      const values = Object.fromEntries(Parameters!.map((p) => [p.Name, p.Value]));
      assert.deepEqual(values, {
        [platformParameterName('team')]: team,
        ...Object.fromEntries(PIPELINE_ENVIRONMENTS.map((env) => [platformParameterName(`accounts/${env}`), accountId(env)])),
      });
    });

    test('artifact bucket: encrypted, private, TLS only, artifacts expire after 7 days', async () => {
      const s3 = new S3Client({ region, credentials: toolingAdmin });
      const Bucket = `${PIPELINE_ARTIFACT_BUCKET_PREFIX}${accountId('tooling')}-${region}`;
      const encryption = await s3.send(new GetBucketEncryptionCommand({ Bucket }));
      assert.equal(encryption.ServerSideEncryptionConfiguration!.Rules![0].ApplyServerSideEncryptionByDefault!.SSEAlgorithm, 'AES256');
      const { PublicAccessBlockConfiguration } = await s3.send(new GetPublicAccessBlockCommand({ Bucket }));
      assert.deepEqual(PublicAccessBlockConfiguration, {
        BlockPublicAcls: true,
        IgnorePublicAcls: true,
        BlockPublicPolicy: true,
        RestrictPublicBuckets: true,
      });
      const { Rules } = await s3.send(new GetBucketLifecycleConfigurationCommand({ Bucket }));
      assert.equal(Rules![0].Expiration!.Days, 7);
      const { Policy } = await s3.send(new GetBucketPolicyCommand({ Bucket }));
      const deny = JSON.parse(Policy!).Statement.find((s: any) => s.Sid === 'DenyInsecureTransport');
      assert.deepEqual(deny.Condition, { Bool: { 'aws:SecureTransport': 'false' } });
    });
  });

  describe('who sees the catalog', () => {
    test('Deployer in tooling sees the tooling products and the account endpoints product', async () => {
      const sc = new ServiceCatalogClient({ region, credentials: ssoRoleCredentials(accountId('tooling'), 'Deployer') });
      const { ProductViewSummaries } = await sc.send(new SearchProductsCommand({}));
      assert.deepEqual(
        ProductViewSummaries!.map((p) => p.Name).sort(),
        Object.values(CATALOG_PRODUCTS).map((p) => p.name).sort(),
      );
      const pipelineParams = {
        RepositoryName: '',
        BranchName: 'main',
        PreDeployChecksBuildspec: '',
        PostDevChecksBuildspec: '',
      };
      const expectedParameters: Record<string, Record<string, string>> = {
        [CATALOG_PRODUCTS.repository.name]: { RepositoryName: '', RepositoryDescription: '' },
        [CATALOG_PRODUCTS.pipeline.name]: pipelineParams,
        [CATALOG_PRODUCTS.governedMcp.name]: pipelineParams,
        [CATALOG_PRODUCTS.userContextAgent.name]: { ...pipelineParams, AvailabilityMode: 'single-az' },
        [CATALOG_PRODUCTS.eventDrivenAgent.name]: { ...pipelineParams, AvailabilityMode: 'single-az' },
        [CATALOG_PRODUCTS.approvalAgent.name]: { ...pipelineParams, AvailabilityMode: 'single-az' },
      };
      for (const product of ProductViewSummaries!.filter((p) => p.Name! in expectedParameters)) {
        const { LaunchPathSummaries } = await sc.send(new ListLaunchPathsCommand({ ProductId: product.ProductId }));
        assert.equal(LaunchPathSummaries!.length, 1);
        const [, def] = toolingCatalogEntries.find(([, d]) => d.name === product.Name)!;
        const { ProvisioningArtifactParameters } = await sc.send(
          new DescribeProvisioningParametersCommand({
            ProductId: product.ProductId,
            ProvisioningArtifactName: def.version,
            PathId: LaunchPathSummaries![0].Id,
          }),
        );
        assert.deepEqual(
          Object.fromEntries(ProvisioningArtifactParameters!.map((p) => [p.ParameterKey, p.DefaultValue ?? ''])),
          expectedParameters[product.Name!],
        );
      }
    });

    test('Viewer in tooling sees no products and cannot provision', async () => {
      const sc = new ServiceCatalogClient({ region, credentials: ssoRoleCredentials(accountId('tooling'), 'Viewer') });
      const { ProductViewSummaries } = await sc.send(new SearchProductsCommand({}));
      assert.deepEqual(ProductViewSummaries, []);
      const call = () =>
        sc.send(
          new ProvisionProductCommand({
            ProductName: CATALOG_PRODUCTS.repository.name,
            ProvisioningArtifactName: CATALOG_PRODUCTS.repository.version,
            ProvisionedProductName: 'lz-viewer-denied',
            ProvisioningParameters: [{ Key: 'RepositoryName', Value: 'lz-viewer-denied' }],
          }),
        );
      assert.equal(await errorName(call), 'AccessDeniedException');
    });

    for (const env of PIPELINE_ENVIRONMENTS) {
      test(`Deployer in ${env} sees only the account-services products`, async () => {
        const sc = new ServiceCatalogClient({ region, credentials: ssoRoleCredentials(accountId(env), 'Deployer') });
        const { ProductViewSummaries } = await sc.send(new SearchProductsCommand({}));
        assert.deepEqual(
          ProductViewSummaries!.map((p) => p.Name).sort(),
          ACCOUNT_SERVICES.map((k) => CATALOG_PRODUCTS[k].name).sort(),
        );
      });
    }

    test(`Deployer cannot assume ${CATALOG_LAUNCH_ROLE_NAME} directly`, async () => {
      const call = () =>
        assumeRole(
          { RoleArn: `arn:aws:iam::${accountId('tooling')}:role/${CATALOG_LAUNCH_ROLE_NAME}` },
          ssoRoleCredentials(accountId('tooling'), 'Deployer'),
        );
      assert.equal(await errorName(call), 'AccessDenied');
    });
  });
});
