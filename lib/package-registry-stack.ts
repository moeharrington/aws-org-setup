import { RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import { CfnDomain, CfnRepository } from 'aws-cdk-lib/aws-codeartifact';
import type { Construct } from 'constructs';
import { CODEARTIFACT_DOMAIN_NAME, CODEARTIFACT_REPOSITORY_NAME } from '../config/landing-zone';

export interface PackageRegistryStackProps extends StackProps {
  readonly organizationId: string;
}

/**
 * Organization-wide CodeArtifact domain and npm repository in the management account for shared `@lz/*` CDK packages.
 * Uses the default AWS-managed KMS key (CodeArtifact decrypts under the domain owner account, supporting cross-account reads).
 */
export class PackageRegistryStack extends Stack {
  public readonly domain: CfnDomain;
  public readonly repository: CfnRepository;

  constructor(scope: Construct, id: string, props: PackageRegistryStackProps) {
    super(scope, id, props);
    const { organizationId } = props;
    const fromThisOrganization = { StringEquals: { 'aws:PrincipalOrgID': organizationId } };

    // L1: aws-cdk-lib/aws-codeartifact has no L2 constructs.
    this.domain = new CfnDomain(this, 'Domain', {
      domainName: CODEARTIFACT_DOMAIN_NAME,
      permissionsPolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Sid: 'AllowOrganizationGetAuthToken',
            Effect: 'Allow',
            Principal: '*',
            Action: [
              'codeartifact:DescribeDomain',
              'codeartifact:GetAuthorizationToken',
              'codeartifact:ListRepositoriesInDomain',
            ],
            Resource: '*',
            Condition: fromThisOrganization,
          },
        ],
      },
    });
    this.domain.applyRemovalPolicy(RemovalPolicy.RETAIN);

    // L1: aws-cdk-lib/aws-codeartifact has no L2 constructs.
    this.repository = new CfnRepository(this, 'Repository', {
      domainName: this.domain.attrName,
      repositoryName: CODEARTIFACT_REPOSITORY_NAME,
      description: 'Landing zone shared npm packages (@lz/*)',
      permissionsPolicyDocument: {
        Version: '2012-10-17',
        Statement: [
          {
            Sid: 'AllowOrganizationReadPackages',
            Effect: 'Allow',
            Principal: '*',
            Action: [
              'codeartifact:DescribePackageVersion',
              'codeartifact:DescribeRepository',
              'codeartifact:GetPackageVersionReadme',
              'codeartifact:GetRepositoryEndpoint',
              'codeartifact:ListPackages',
              'codeartifact:ListPackageVersionAssets',
              'codeartifact:ListPackageVersionDependencies',
              'codeartifact:ListPackageVersions',
              'codeartifact:ReadFromRepository',
            ],
            Resource: '*',
            Condition: fromThisOrganization,
          },
        ],
      },
    });
    this.repository.applyRemovalPolicy(RemovalPolicy.RETAIN);
  }
}
