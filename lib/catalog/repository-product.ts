import { Aws, CfnCondition, CfnOutput, CfnParameter, Fn, RemovalPolicy } from 'aws-cdk-lib';
import { type CfnRepository, Repository } from 'aws-cdk-lib/aws-codecommit';
import type { ProductStackProps } from 'aws-cdk-lib/aws-servicecatalog';
import type { Construct } from 'constructs';
import { PlatformProductStack } from './platform-product-stack';

/** Shared by both products so a repository name is always a valid pipeline, project and log group name. */
export const REPOSITORY_NAME_PATTERN = '^[a-z][a-z0-9-]{1,62}$';
export const REPOSITORY_NAME_CONSTRAINT = '2-63 characters: lowercase letters, digits and hyphens, starting with a letter';

/** Self-service CodeCommit repository. It is retained when the provisioned product is terminated. */
export class RepositoryProduct extends PlatformProductStack {
  constructor(scope: Construct, id: string, props?: ProductStackProps) {
    super(scope, id, props);

    const name = new CfnParameter(this, 'RepositoryName', {
      type: 'String',
      description: 'Name of the new repository (cannot be changed later)',
      allowedPattern: REPOSITORY_NAME_PATTERN,
      constraintDescription: REPOSITORY_NAME_CONSTRAINT,
    });
    const description = new CfnParameter(this, 'RepositoryDescription', {
      type: 'String',
      description: 'Optional description',
      default: '',
      maxLength: 1000,
    });
    const hasDescription = new CfnCondition(this, 'HasDescription', {
      expression: Fn.conditionNot(Fn.conditionEquals(description.valueAsString, '')),
    });

    const repository = new Repository(this, 'Repository', {
      repositoryName: name.valueAsString,
      description: Fn.conditionIf(hasDescription.logicalId, description.valueAsString, Aws.NO_VALUE).toString(),
    });
    repository.applyRemovalPolicy(RemovalPolicy.RETAIN);
    (repository.node.defaultChild as CfnRepository).overrideLogicalId('Repository');

    new CfnOutput(this, 'CloneUrlHttp', { value: repository.repositoryCloneUrlHttp });
    new CfnOutput(this, 'CloneUrlGrc', { value: repository.repositoryCloneUrlGrc });
    new CfnOutput(this, 'RepositoryArn', { value: repository.repositoryArn });
  }
}
