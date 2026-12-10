import { join } from 'node:path';
import { CfnOutput, CfnParameter, RemovalPolicy } from 'aws-cdk-lib';
import { type CfnRepository, Repository } from 'aws-cdk-lib/aws-codecommit';
import { Asset } from 'aws-cdk-lib/aws-s3-assets';
import type { ProductStackProps } from 'aws-cdk-lib/aws-servicecatalog';
import type { Construct } from 'constructs';
import { AGENTCORE_STARTER_RELEASE } from '../../config/agentcore';
import { AGENTCORE_ZIP_PACKAGE_BUILDSPEC, BRANCH_NAME_PATTERN, addDeliveryPipeline } from './pipeline-product';
import { PlatformProductStack } from './platform-product-stack';
import { REPOSITORY_NAME_CONSTRAINT, REPOSITORY_NAME_PATTERN } from './repository-product';

export const AGENTCORE_STARTER_PATTERNS = ['governed-mcp', 'user-context-agent', 'event-driven-agent', 'approval-agent'] as const;
export type AgentCoreStarterPattern = (typeof AGENTCORE_STARTER_PATTERNS)[number];
export const STARTER_RELEASE_DIR = join(__dirname, '..', '..', 'starters', 'releases', AGENTCORE_STARTER_RELEASE);

export interface AgentCoreStarterProductProps extends ProductStackProps {
  readonly pattern: AgentCoreStarterPattern;
}

/**
 * Self-service AgentCore pattern starter: seeds a retained CodeCommit repository from its platform-owned pattern ZIP on
 * initial creation (never overwriting team commits on update) and wires its ZIP-packaging CI/CD pipeline.
 */
export class AgentCoreStarterProduct extends PlatformProductStack {
  constructor(scope: Construct, id: string, props: AgentCoreStarterProductProps) {
    super(scope, id, props);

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
    const availabilityMode = props.pattern === 'governed-mcp' ? undefined : new CfnParameter(this, 'AvailabilityMode', {
      type: 'String',
      default: 'single-az',
      allowedValues: ['single-az', 'multi-az'],
      description: 'Runtime subnet placement. Multi-AZ requires two supported isolated subnets in the deployment Region.',
    }).valueAsString;

    const seed = new Asset(this, 'Seed', { path: join(STARTER_RELEASE_DIR, `${props.pattern}.zip`) });

    const repository = new Repository(this, 'Repository', {
      repositoryName,
      description: `AgentCore ${props.pattern} starter repository`,
    });
    repository.applyRemovalPolicy(RemovalPolicy.RETAIN);
    const cfnRepository = repository.node.defaultChild as CfnRepository;
    cfnRepository.overrideLogicalId('Repository');
    // Code.S3 is only read by CodeCommit on initial creation; stack updates never touch team commits.
    cfnRepository.code = {
      branchName,
      s3: { bucket: seed.s3BucketName, key: seed.s3ObjectKey },
    };

    addDeliveryPipeline(this, {
      repositoryName,
      branchName,
      availabilityMode,
      packageBuildSpec: AGENTCORE_ZIP_PACKAGE_BUILDSPEC,
      dependsOn: [cfnRepository],
    });

    new CfnOutput(this, 'CloneUrlHttp', { value: repository.repositoryCloneUrlHttp });
    new CfnOutput(this, 'CloneUrlGrc', { value: repository.repositoryCloneUrlGrc });
    new CfnOutput(this, 'RepositoryArn', { value: repository.repositoryArn });
  }
}
