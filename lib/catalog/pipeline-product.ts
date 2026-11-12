import { Aws, CfnCondition, CfnOutput, CfnParameter, CfnResource, Fn, RemovalPolicy } from 'aws-cdk-lib';
import { CfnProject } from 'aws-cdk-lib/aws-codebuild';
import { CfnRule } from 'aws-cdk-lib/aws-events';
import { ManagedPolicy, PermissionsBoundary, PolicyDocument, PolicyStatement, Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { CfnLogGroup } from 'aws-cdk-lib/aws-logs';
import type { ProductStackProps } from 'aws-cdk-lib/aws-servicecatalog';
import type { Construct } from 'constructs';
import { stringify } from 'yaml';
import {
  CDK_QUALIFIER,
  PIPELINE_ARTIFACT_BUCKET_NAME,
  PIPELINE_ENVIRONMENTS,
  PLATFORM_PARAMETER_PREFIX,
  WORKLOAD_BOUNDARY_NAME,
  platformParameterName,
} from '../../config/landing-zone';
import { PlatformProductStack } from './platform-product-stack';
import { REPOSITORY_NAME_CONSTRAINT, REPOSITORY_NAME_PATTERN } from './repository-product';

export const BUILD_IMAGE = 'aws/codebuild/amazonlinux-aarch64-standard:3.0';
export const NODE_VERSION = 24;
export const BUILD_LOG_RETENTION_DAYS = 7;

/** Deploy stages run the repository's CDK app; the app takes its target from LZ_TARGET_ACCOUNT and LZ_REGION. */
export const DEPLOY_BUILDSPEC = {
  version: 0.2,
  phases: {
    install: { 'runtime-versions': { nodejs: NODE_VERSION }, commands: ['npm ci'] },
    build: { commands: ['npx cdk deploy --all --require-approval never --progress events'] },
  },
};

/** Optional, team-defined steps (e.g. SAST before Dev, integration tests after Dev); empty skips the stage. */
export const CHECK_STAGES = [
  { stage: 'PreDeployChecks', parameter: 'PreDeployChecksBuildspec', after: 'Source', project: 'pre-deploy-checks' },
  { stage: 'PostDevChecks', parameter: 'PostDevChecksBuildspec', after: 'Dev', project: 'post-dev-checks' },
] as const;

const capitalize = (value: string) => `${value[0].toUpperCase()}${value.slice(1)}`;
const resolveSsm = (name: string) => `{{resolve:ssm:${name}}}`;

/**
 * Platform-owned CI/CD for a team repository: Source -> [PreDeployChecks] -> Dev -> [PostDevChecks] ->
 * Stg (approval) -> Prd (approval). Each stage builds with its own role; a deploy role can only use the CDK
 * roles of its own stage account, and nothing in the pipeline can change the pipeline.
 */
export class PipelineProduct extends PlatformProductStack {
  constructor(scope: Construct, id: string, props?: ProductStackProps) {
    super(scope, id, props);
    PermissionsBoundary.of(this).apply(ManagedPolicy.fromManagedPolicyName(this, 'WorkloadBoundary', WORKLOAD_BOUNDARY_NAME));

    const repositoryName = new CfnParameter(this, 'RepositoryName', {
      type: 'String',
      description: 'Existing repository in this account; also the pipeline name',
      allowedPattern: REPOSITORY_NAME_PATTERN,
      constraintDescription: REPOSITORY_NAME_CONSTRAINT,
    }).valueAsString;
    const branchName = new CfnParameter(this, 'BranchName', {
      type: 'String',
      description: 'Pushes to this branch start the pipeline',
      default: 'main',
      allowedPattern: '^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$',
    }).valueAsString;

    const partition = Aws.PARTITION;
    const regional = (service: string, resource: string) => `arn:${partition}:${service}:${Aws.REGION}:${Aws.ACCOUNT_ID}:${resource}`;
    const bucketName = Fn.sub(PIPELINE_ARTIFACT_BUCKET_NAME);
    const bucketArn = `arn:${partition}:s3:::${bucketName}`;
    const projectName = (suffix: string) => `${repositoryName}-${suffix}`;

    const logGroup = new CfnLogGroup(this, 'BuildLogs', {
      logGroupName: `${PLATFORM_PARAMETER_PREFIX}/pipelines/${repositoryName}`,
      retentionInDays: BUILD_LOG_RETENTION_DAYS,
    });
    logGroup.applyRemovalPolicy(RemovalPolicy.DESTROY);

    const buildRole = (id: string, description: string, extra: PolicyStatement[] = []) =>
      new Role(this, id, {
        description,
        assumedBy: new ServicePrincipal('codebuild.amazonaws.com'),
        inlinePolicies: {
          build: new PolicyDocument({
            statements: [
              new PolicyStatement({ actions: ['logs:CreateLogStream', 'logs:PutLogEvents'], resources: [logGroup.attrArn] }),
              new PolicyStatement({ actions: ['s3:GetObject', 's3:GetObjectVersion'], resources: [`${bucketArn}/*`] }),
              ...extra,
            ],
          }),
        },
      });

    const project = (id: string, suffix: string, role: Role, buildSpec: string, variables: Record<string, string>) =>
      new CfnProject(this, id, {
        name: projectName(suffix),
        serviceRole: role.roleArn,
        source: { type: 'CODEPIPELINE', buildSpec },
        artifacts: { type: 'CODEPIPELINE' },
        environment: {
          type: 'ARM_CONTAINER',
          image: BUILD_IMAGE,
          computeType: 'BUILD_GENERAL1_SMALL',
          environmentVariables: Object.entries(variables).map(([name, value]) => ({ name, value, type: 'PLAINTEXT' })),
        },
        logsConfig: { cloudWatchLogs: { status: 'ENABLED', groupName: logGroup.ref, streamName: suffix } },
        timeoutInMinutes: 30,
      });

    const buildAction = (name: string, projectRef: string, runOrder: number) => ({
      Name: name,
      ActionTypeId: { Category: 'Build', Owner: 'AWS', Provider: 'CodeBuild', Version: '1' },
      Configuration: {
        ProjectName: projectRef,
        EnvironmentVariables: JSON.stringify([{ name: 'COMMIT_ID', value: '#{SourceVariables.CommitId}', type: 'PLAINTEXT' }]),
      },
      InputArtifacts: [{ Name: 'Source' }],
      RunOrder: runOrder,
    });

    // Checks get the source and no AWS access beyond their logs: they can't reach any workload account.
    const checksRole = buildRole('ChecksRole', 'Pipeline checks: build logs and source artifacts only');
    const checkStages = new Map<string, unknown>();
    for (const check of CHECK_STAGES) {
      const buildspec = new CfnParameter(this, check.parameter, {
        type: 'String',
        description: `Optional buildspec path in the repository for ${check.stage} (e.g. checks/${check.project}.yml); empty skips the stage`,
        default: '',
        allowedPattern: '^$|^[A-Za-z0-9._/-]+[.]ya?ml$',
      }).valueAsString;
      const enabled = new CfnCondition(this, `Has${check.stage}`, {
        expression: Fn.conditionNot(Fn.conditionEquals(buildspec, '')),
      });
      const checkProject = project(`${check.stage}Project`, check.project, checksRole, buildspec, { LZ_STAGE: check.project });
      checkProject.cfnOptions.condition = enabled;
      checkStages.set(
        check.after,
        Fn.conditionIf(enabled.logicalId, { Name: check.stage, Actions: [buildAction('Checks', checkProject.ref, 1)] }, Aws.NO_VALUE),
      );
    }

    const stages: unknown[] = [];
    const addStage = (stage: { Name: string; Actions: object[] }) => {
      stages.push(stage);
      if (checkStages.has(stage.Name)) stages.push(checkStages.get(stage.Name));
    };
    addStage({
      Name: 'Source',
      Actions: [
        {
          Name: 'Source',
          Namespace: 'SourceVariables',
          ActionTypeId: { Category: 'Source', Owner: 'AWS', Provider: 'CodeCommit', Version: '1' },
          Configuration: {
            RepositoryName: repositoryName,
            BranchName: branchName,
            PollForSourceChanges: false,
            OutputArtifactFormat: 'CODE_ZIP',
          },
          OutputArtifacts: [{ Name: 'Source' }],
          RunOrder: 1,
        },
      ],
    });
    const deployProjects: string[] = [];
    for (const env of PIPELINE_ENVIRONMENTS) {
      const targetAccount = resolveSsm(platformParameterName(`accounts/${env}`));
      const role = buildRole(`Deploy${capitalize(env)}Role`, `Pipeline ${env} deployment: only the CDK roles of the ${env} account`, [
        new PolicyStatement({
          actions: ['sts:AssumeRole', 'sts:TagSession'],
          resources: [`arn:${partition}:iam::${targetAccount}:role/cdk-${CDK_QUALIFIER}-*`],
        }),
      ]);
      const deploy = project(`Deploy${capitalize(env)}Project`, `deploy-${env}`, role, stringify(DEPLOY_BUILDSPEC), {
        LZ_STAGE: env,
        LZ_TARGET_ACCOUNT: targetAccount,
        LZ_REGION: Aws.REGION,
      });
      deployProjects.push(projectName(`deploy-${env}`));
      const approval = {
        Name: 'Approve',
        ActionTypeId: { Category: 'Approval', Owner: 'AWS', Provider: 'Manual', Version: '1' },
        Configuration: { CustomData: `Deploy this commit to ${env}?` },
        RunOrder: 1,
      };
      addStage({
        Name: capitalize(env),
        Actions: env === PIPELINE_ENVIRONMENTS[0] ? [buildAction('Deploy', deploy.ref, 1)] : [approval, buildAction('Deploy', deploy.ref, 2)],
      });
    }

    const pipelineRole = new Role(this, 'PipelineRole', {
      description: 'Pipeline: source, artifacts and starting its own builds',
      assumedBy: new ServicePrincipal('codepipeline.amazonaws.com'),
      inlinePolicies: {
        pipeline: new PolicyDocument({
          statements: [
            new PolicyStatement({
              actions: ['s3:GetObject', 's3:GetObjectVersion', 's3:PutObject', 's3:GetBucketVersioning', 's3:GetBucketLocation', 's3:ListBucket'],
              resources: [bucketArn, `${bucketArn}/*`],
            }),
            new PolicyStatement({
              actions: [
                'codecommit:GetBranch',
                'codecommit:GetCommit',
                'codecommit:GetRepository',
                'codecommit:UploadArchive',
                'codecommit:GetUploadArchiveStatus',
                'codecommit:CancelUploadArchive',
              ],
              resources: [regional('codecommit', repositoryName)],
            }),
            new PolicyStatement({
              actions: ['codebuild:StartBuild', 'codebuild:BatchGetBuilds'],
              resources: [...CHECK_STAGES.map((c) => projectName(c.project)), ...deployProjects].map((name) =>
                regional('codebuild', `project/${name}`),
              ),
            }),
          ],
        }),
      },
    });

    const pipeline = new CfnResource(this, 'Pipeline', {
      type: 'AWS::CodePipeline::Pipeline',
      properties: {
        Name: repositoryName,
        PipelineType: 'V2',
        RoleArn: pipelineRole.roleArn,
        ArtifactStore: { Type: 'S3', Location: bucketName },
        Stages: stages,
      },
    });
    const pipelineArn = regional('codepipeline', pipeline.ref);

    const triggerRole = new Role(this, 'TriggerRole', {
      description: 'Starts the pipeline on pushes',
      assumedBy: new ServicePrincipal('events.amazonaws.com'),
      inlinePolicies: {
        start: new PolicyDocument({
          statements: [new PolicyStatement({ actions: ['codepipeline:StartPipelineExecution'], resources: [pipelineArn] })],
        }),
      },
    });
    new CfnRule(this, 'Trigger', {
      description: 'Starts the pipeline when the branch changes',
      eventPattern: {
        source: ['aws.codecommit'],
        'detail-type': ['CodeCommit Repository State Change'],
        resources: [regional('codecommit', repositoryName)],
        detail: { event: ['referenceCreated', 'referenceUpdated'], referenceType: ['branch'], referenceName: [branchName] },
      },
      targets: [{ id: 'Pipeline', arn: pipelineArn, roleArn: triggerRole.roleArn }],
    });

    new CfnOutput(this, 'PipelineName', { value: pipeline.ref });
    new CfnOutput(this, 'PipelineUrl', {
      value: `https://${Aws.REGION}.console.aws.amazon.com/codesuite/codepipeline/pipelines/${pipeline.ref}/view?region=${Aws.REGION}`,
    });
    new CfnOutput(this, 'BuildLogGroup', { value: logGroup.ref });
  }
}
