import { join } from 'node:path';
import { CfnMapping, CfnOutput, CfnParameter, Fn, RemovalPolicy } from 'aws-cdk-lib';
import { type CfnRepository, Repository } from 'aws-cdk-lib/aws-codecommit';
import { Asset } from 'aws-cdk-lib/aws-s3-assets';
import type { ProductStackProps } from 'aws-cdk-lib/aws-servicecatalog';
import type { Construct } from 'constructs';
import { AGENTCORE_ZIP_PACKAGE_BUILDSPEC, BRANCH_NAME_PATTERN, addDeliveryPipeline } from './pipeline-product';
import { PlatformProductStack } from './platform-product-stack';
import { REPOSITORY_NAME_CONSTRAINT, REPOSITORY_NAME_PATTERN } from './repository-product';

export const AGENTCORE_STARTER_PATTERNS = ['governed-mcp', 'user-context-agent', 'event-driven-agent'] as const;
export const STARTER_RELEASE_VERSION = 'v2';
export const STARTER_RELEASE_DIR = join(__dirname, '..', '..', 'starters', 'releases', STARTER_RELEASE_VERSION);

/**
 * Self-service AgentCore starter: seeds a retained CodeCommit repository from a finite, platform-owned pattern ZIP on
 * initial creation (never overwriting team commits on update) and wires its ZIP-packaging CI/CD pipeline.
 */
export class AgentCoreStarterProduct extends PlatformProductStack {
  constructor(scope: Construct, id: string, props: ProductStackProps) {
    super(scope, id, props);

    const pattern = new CfnParameter(this, 'Pattern', {
      type: 'String',
      allowedValues: [...AGENTCORE_STARTER_PATTERNS],
      description: 'AgentCore reference pattern to seed on initial repository creation',
    }).valueAsString;
    const repositoryName = new CfnParameter(this, 'RepositoryName', {
      type: 'String',
      description: 'Name of the new repository and its delivery pipeline (cannot be changed later)',
      allowedPattern: REPOSITORY_NAME_PATTERN,
      constraintDescription: REPOSITORY_NAME_CONSTRAINT,
    }).valueAsString;
    const branchName = new CfnParameter(this, 'BranchName', {
      type: 'String',
      description: 'Initial seeded branch and pipeline source branch',
      default: 'main',
      allowedPattern: BRANCH_NAME_PATTERN,
    }).valueAsString;

    const starters = new CfnMapping(this, 'Starters', {
      mapping: Object.fromEntries(
        AGENTCORE_STARTER_PATTERNS.map((name) => {
          const seed = new Asset(this, `Seed-${name}`, { path: join(STARTER_RELEASE_DIR, `${name}.zip`) });
          return [name, { Bucket: seed.s3BucketName, Key: seed.s3ObjectKey }];
        }),
      ),
    });

    const repository = new Repository(this, 'Repository', {
      repositoryName,
      description: Fn.sub('AgentCore ${Pattern} starter repository'),
    });
    repository.applyRemovalPolicy(RemovalPolicy.RETAIN);
    const cfnRepository = repository.node.defaultChild as CfnRepository;
    cfnRepository.overrideLogicalId('Repository');
    // Code.S3 is only read by CodeCommit on initial creation; stack updates never touch team commits.
    cfnRepository.code = {
      branchName,
      s3: { bucket: starters.findInMap(pattern, 'Bucket'), key: starters.findInMap(pattern, 'Key') },
    };

    addDeliveryPipeline(this, {
      repositoryName,
      branchName,
      packageBuildSpec: AGENTCORE_ZIP_PACKAGE_BUILDSPEC,
      dependsOn: [cfnRepository],
    });

    new CfnOutput(this, 'CloneUrlHttp', { value: repository.repositoryCloneUrlHttp });
    new CfnOutput(this, 'CloneUrlGrc', { value: repository.repositoryCloneUrlGrc });
    new CfnOutput(this, 'RepositoryArn', { value: repository.repositoryArn });
  }
}
