import { Aws, CfnCondition, CfnOutput, CfnParameter, type CfnResource, Duration, Fn, RemovalPolicy, type Stack } from 'aws-cdk-lib';
import { BuildSpec, CfnProject, ComputeType, LinuxArmBuildImage, PipelineProject } from 'aws-cdk-lib/aws-codebuild';
import { CfnPipeline } from 'aws-cdk-lib/aws-codepipeline';
import { type CfnRule, Rule } from 'aws-cdk-lib/aws-events';
import { CodePipeline } from 'aws-cdk-lib/aws-events-targets';
import { ManagedPolicy, PermissionsBoundary, PolicyDocument, PolicyStatement, Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { type CfnLogGroup, LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import type { ProductStackProps } from 'aws-cdk-lib/aws-servicecatalog';
import type { Construct } from 'constructs';
import {
  CDK_QUALIFIER,
  CODEARTIFACT_DOMAIN_NAME,
  CODEARTIFACT_NPM_SCOPE,
  CODEARTIFACT_REPOSITORY_NAME,
  PIPELINE_ARTIFACT_BUCKET_NAME,
  PIPELINE_ENVIRONMENTS,
  PLATFORM_PARAMETER_PREFIX,
  WORKLOAD_BOUNDARY_NAME,
  codeArtifactNpmHost,
  landingZoneConfig,
  platformParameterName,
} from '../../config/landing-zone';
import { PlatformProductStack } from './platform-product-stack';
import { REPOSITORY_NAME_CONSTRAINT, REPOSITORY_NAME_PATTERN } from './repository-product';

export const BUILD_IMAGE = 'aws/codebuild/amazonlinux-aarch64-standard:3.0';
export const NODE_VERSION = 24;
export const BUILD_LOG_RETENTION_DAYS = 7;
export const BRANCH_NAME_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$';

const CODEARTIFACT_HOST = codeArtifactNpmHost(landingZoneConfig.managementAccountId, '${AWS_REGION}');
const NPM_INSTALL_COMMANDS = [
  `CA_TOKEN=$(aws codeartifact get-authorization-token --domain ${CODEARTIFACT_DOMAIN_NAME} --domain-owner ${landingZoneConfig.managementAccountId} --query authorizationToken --output text) && npm config set ${CODEARTIFACT_NPM_SCOPE}:registry=https://${CODEARTIFACT_HOST} && npm config set //${CODEARTIFACT_HOST}:_authToken=$CA_TOKEN`,
  'npm ci --no-progress',
];

/** Deploy stages run the repository's CDK app; the app takes its target from LZ_TARGET_ACCOUNT and LZ_REGION. */
export const DEPLOY_BUILDSPEC = {
  version: 0.2,
  phases: {
    install: { 'runtime-versions': { nodejs: NODE_VERSION }, commands: NPM_INSTALL_COMMANDS },
    build: { commands: ['npx cdk deploy --all --require-approval never --progress events'] },
  },
};

const BUNDLE_HASH_EXPRESSION =
  "const fs=require('fs'),crypto=require('crypto');const h=crypto.createHash('sha256');if(fs.existsSync('agent/_bundle')){const walk=d=>{for(const e of fs.readdirSync(d,{withFileTypes:true}).sort((a,b)=>a.name.localeCompare(b.name))){const p=d+'/'+e.name;e.isDirectory()?walk(p):h.update(p+'\\0').update(fs.readFileSync(p));}};walk('agent/_bundle');}";

const CDK_JSON_CHECK_CMD =
  "node -e \"const c=JSON.parse(require('fs').readFileSync('cdk.json','utf8')).context||{};if(c['@aws-cdk/core:bootstrapQualifier']!=='lz'||c['@aws-cdk/core:permissionsBoundary']?.name!=='lz-workload-boundary')throw new Error('cdk.json must keep qualifier lz and boundary lz-workload-boundary');\"";

const TEMPLATE_CHECK_CMD =
  "node -e \"const fs=require('fs'),vpcTypes=new Set(['AWS::BedrockAgentCore::Runtime','AWS::BedrockAgentCore::CodeInterpreterCustom','AWS::BedrockAgentCore::BrowserCustom']);for(const f of fs.readdirSync('cdk.out').filter(n=>n.endsWith('.template.json'))){const r=Object.values(JSON.parse(fs.readFileSync('cdk.out/'+f,'utf8')).Resources||{});for(const x of r){if(x.Type==='AWS::EC2::VPC')throw new Error('Workloads must use accountVpc(), not create VPCs');if(vpcTypes.has(x.Type)&&x.Properties?.NetworkConfiguration?.NetworkMode!=='VPC')throw new Error(x.Type+' must use VPC mode');if(x.Type==='AWS::BedrockAgentCore::Gateway'&&!x.Properties?.PolicyEngineConfiguration)throw new Error('Gateways must attach a PolicyEngine');}}\"";

/**
 * Unprivileged AgentCore ZIP packaging and mandatory platform contract validation stage: runs outside editable team
 * buildspecs, validates `cdk.json` boundary/qualifier and synthesizes templates to reject non-compliant resources before
 * Dev, and pre-packages Python Runtime wheels once per commit (`agent/_bundle`) with a SHA-256 manifest.
 */
export const AGENTCORE_ZIP_PACKAGE_BUILDSPEC = {
  version: 0.2,
  phases: {
    install: { 'runtime-versions': { nodejs: NODE_VERSION }, commands: NPM_INSTALL_COMMANDS },
    build: {
      commands: [
        'npm run typecheck',
        CDK_JSON_CHECK_CMD,
        'if [ -f agent/requirements.txt ]; then python3 -m pip install --quiet --disable-pip-version-check --no-compile --platform manylinux2014_aarch64 --python-version 3.13 --implementation cp --only-binary=:all: --target agent/_bundle -r agent/requirements.txt && cp agent/*.py agent/_bundle/ && find agent/_bundle -exec touch -d 1980-01-01T00:00:00Z {} +; fi',
        'LZ_TARGET_ACCOUNT=000000000000 LZ_REGION=us-east-1 LZ_STAGE=validate npx cdk synth --quiet',
        TEMPLATE_CHECK_CMD,
        `node -e "${BUNDLE_HASH_EXPRESSION}const m={commitId:process.env.COMMIT_ID||'unknown',agentBundleSha256:fs.existsSync('agent/_bundle')?h.digest('hex'):null};fs.writeFileSync('release-manifest.json',JSON.stringify(m,null,2)+'\\n');console.log(JSON.stringify(m));"`,
        'rm -rf node_modules cdk.out',
      ],
    },
  },
  artifacts: { files: ['**/*'] },
};

/** Deploy buildspec for packaged AgentCore releases: verifies `release-manifest.json` commit and `agent/_bundle` SHA-256 before deploying. */
export const AGENTCORE_DEPLOY_BUILDSPEC = {
  version: 0.2,
  phases: {
    install: { 'runtime-versions': { nodejs: NODE_VERSION }, commands: NPM_INSTALL_COMMANDS },
    build: {
      commands: [
        `node -e "${BUNDLE_HASH_EXPRESSION}const m=JSON.parse(fs.readFileSync('release-manifest.json','utf8'));const actual=fs.existsSync('agent/_bundle')?h.digest('hex'):null;if(m.commitId!==(process.env.COMMIT_ID||'unknown')||m.agentBundleSha256!==actual)throw new Error('Release manifest mismatch: '+JSON.stringify({expected:m,actual}));console.log('Verified release-manifest:',JSON.stringify(m));"`,
        'npx cdk deploy --all --require-approval never --progress events',
      ],
    },
  },
};

/** Validate and deploy the same assembly. CDK builds and publishes the app's Docker image assets. */
export const AGENTCORE_CONTAINER_DEPLOY_BUILDSPEC = {
  version: 0.2,
  phases: {
    install: { 'runtime-versions': { nodejs: NODE_VERSION }, commands: NPM_INSTALL_COMMANDS },
    build: {
      commands: [
        'npm run typecheck',
        CDK_JSON_CHECK_CMD,
        'rm -rf cdk.out',
        'npx cdk synth --quiet',
        TEMPLATE_CHECK_CMD,
        'npx cdk deploy --app cdk.out --all --require-approval never --progress events',
      ],
    },
  },
};

/** Optional, team-defined steps (e.g. SAST before Dev, integration tests after Dev); empty skips the stage. */
export const CHECK_STAGES = [
  { stage: 'PreDeployChecks', parameter: 'PreDeployChecksBuildspec', after: 'Source', project: 'pre-deploy-checks' },
  { stage: 'PostDevChecks', parameter: 'PostDevChecksBuildspec', after: 'Dev', project: 'post-dev-checks' },
] as const;

const capitalize = (value: string) => `${value[0].toUpperCase()}${value.slice(1)}`;
const resolveSsm = (name: string) => `{{resolve:ssm:${name}}}`;

export interface DeliveryPipelineOptions {
  readonly repositoryName: string;
  readonly branchName: string;
  /** Placement selected on the Runtime starter product. Passed to CDK in packaging and deployment. */
  readonly availabilityMode?: string;
  /** Optional packaging buildspec run once before Dev; its output artifact feeds Dev, Stg and Prd. */
  readonly packageBuildSpec?: Record<string, any>;
  /** Optional override for the deploy buildspec. */
  readonly deployBuildSpec?: Record<string, any>;
  /** Enables Docker on the deploy projects for CDK image assets. */
  readonly privilegedDeploy?: boolean;
  /** Resources (e.g. a newly seeded repository) that must finish creating before the pipeline starts its first run. */
  readonly dependsOn?: CfnResource[];
}

export function addDeliveryPipeline(stack: Stack, options: DeliveryPipelineOptions) {
  PermissionsBoundary.of(stack).apply(ManagedPolicy.fromManagedPolicyName(stack, 'WorkloadBoundary', WORKLOAD_BOUNDARY_NAME));

  const { repositoryName, branchName } = options;
  const patternEnvironment: Record<string, string> = options.availabilityMode === undefined
    ? {}
    : { LZ_AVAILABILITY_MODE: options.availabilityMode };
  const partition = Aws.PARTITION;
  const regional = (service: string, resource: string) => `arn:${partition}:${service}:${Aws.REGION}:${Aws.ACCOUNT_ID}:${resource}`;
  const bucketName = Fn.sub(PIPELINE_ARTIFACT_BUCKET_NAME);
  const bucketArn = `arn:${partition}:s3:::${bucketName}`;
  const projectName = (suffix: string) => `${repositoryName}-${suffix}`;

  const logGroup = new LogGroup(stack, 'BuildLogs', {
    logGroupName: `${PLATFORM_PARAMETER_PREFIX}/pipelines/${repositoryName}`,
    retention: RetentionDays.ONE_WEEK,
    removalPolicy: RemovalPolicy.DESTROY,
  });
  (logGroup.node.defaultChild as CfnLogGroup).overrideLogicalId('BuildLogs');

  const buildRole = (id: string, description: string, extra: PolicyStatement[] = []) => {
    const role = new Role(stack, id, {
      description,
      assumedBy: new ServicePrincipal('codebuild.amazonaws.com'),
    });
    role.addToPolicy(new PolicyStatement({ actions: ['s3:GetObject', 's3:GetObjectVersion'], resources: [`${bucketArn}/*`] }));
    role.addToPolicy(
      new PolicyStatement({
        actions: [
          'codeartifact:GetAuthorizationToken',
          'codeartifact:GetRepositoryEndpoint',
          'codeartifact:ReadFromRepository',
        ],
        resources: [
          `arn:${partition}:codeartifact:${Aws.REGION}:${landingZoneConfig.managementAccountId}:domain/${CODEARTIFACT_DOMAIN_NAME}`,
          `arn:${partition}:codeartifact:${Aws.REGION}:${landingZoneConfig.managementAccountId}:repository/${CODEARTIFACT_DOMAIN_NAME}/${CODEARTIFACT_REPOSITORY_NAME}`,
        ],
      }),
    );
    role.addToPolicy(
      new PolicyStatement({
        actions: ['sts:GetServiceBearerToken'],
        resources: ['*'],
        conditions: { StringEquals: { 'sts:AWSServiceName': 'codeartifact.amazonaws.com' } },
      }),
    );
    for (const statement of extra) role.addToPolicy(statement);
    return role;
  };

  const pipelineProject = (
    id: string,
    suffix: string,
    role: Role,
    buildSpec: Record<string, any>,
    variables: Record<string, string>,
    privileged = false,
  ) => {
    const project = new PipelineProject(stack, id, {
      projectName: projectName(suffix),
      role,
      buildSpec: BuildSpec.fromObjectToYaml(buildSpec),
      environment: {
        buildImage: LinuxArmBuildImage.AMAZON_LINUX_2023_STANDARD_3_0,
        computeType: ComputeType.SMALL,
        ...(privileged ? { privileged: true } : {}),
        environmentVariables: Object.fromEntries(Object.entries(variables).map(([k, value]) => [k, { value }])),
      },
      logging: { cloudWatch: { logGroup, prefix: suffix } },
      timeout: Duration.minutes(30),
      grantReportGroupPermissions: false,
    });
    (project.node.defaultChild as CfnProject).overrideLogicalId(id);
    return project;
  };

  const buildAction = (name: string, projectRef: string, runOrder: number, inputArtifact = 'Source', outputArtifact?: string) => ({
    name,
    actionTypeId: { category: 'Build', owner: 'AWS', provider: 'CodeBuild', version: '1' },
    configuration: {
      ProjectName: projectRef,
      EnvironmentVariables: JSON.stringify([{ name: 'COMMIT_ID', value: '#{SourceVariables.CommitId}', type: 'PLAINTEXT' }]),
    },
    inputArtifacts: [{ name: inputArtifact }],
    ...(outputArtifact ? { outputArtifacts: [{ name: outputArtifact }] } : {}),
    runOrder,
  });

  // Checks get the source and no AWS access beyond their logs: they can't reach any workload account.
  const checksRole = buildRole('ChecksRole', 'Pipeline checks: build logs and source artifacts only');
  logGroup.grantWrite(checksRole);
  const checkStages = new Map<string, unknown>();
  for (const check of CHECK_STAGES) {
    const buildspec = new CfnParameter(stack, check.parameter, {
      type: 'String',
      description: `Optional buildspec path in the repository for ${check.stage} (e.g. checks/${check.project}.yml); empty skips the stage`,
      default: '',
      allowedPattern: '^$|^[A-Za-z0-9._/-]+[.]ya?ml$',
    }).valueAsString;
    const enabled = new CfnCondition(stack, `Has${check.stage}`, {
      expression: Fn.conditionNot(Fn.conditionEquals(buildspec, '')),
    });
    // L1: conditional on a template parameter; PipelineProject adds unconditional DefaultPolicy statements.
    const checkProject = new CfnProject(stack, `${check.stage}Project`, {
      name: projectName(check.project),
      serviceRole: checksRole.roleArn,
      source: { type: 'CODEPIPELINE', buildSpec: buildspec },
      artifacts: { type: 'CODEPIPELINE' },
      environment: {
        type: 'ARM_CONTAINER',
        image: BUILD_IMAGE,
        computeType: 'BUILD_GENERAL1_SMALL',
        environmentVariables: [{ name: 'LZ_STAGE', value: check.project, type: 'PLAINTEXT' }],
      },
      logsConfig: { cloudWatchLogs: { status: 'ENABLED', groupName: logGroup.logGroupName, streamName: check.project } },
      timeoutInMinutes: 30,
    });
    checkProject.cfnOptions.condition = enabled;
    checkStages.set(
      check.after,
      Fn.conditionIf(enabled.logicalId, { name: check.stage, actions: [buildAction('Checks', checkProject.ref, 1)] }, Aws.NO_VALUE),
    );
  }

  const stages: unknown[] = [];
  const addStage = (stage: { name: string; actions: object[] }) => {
    stages.push(stage);
    if (checkStages.has(stage.name)) stages.push(checkStages.get(stage.name));
  };
  addStage({
    name: 'Source',
    actions: [
      {
        name: 'Source',
        namespace: 'SourceVariables',
        actionTypeId: { category: 'Source', owner: 'AWS', provider: 'CodeCommit', version: '1' },
        configuration: {
          RepositoryName: repositoryName,
          BranchName: branchName,
          PollForSourceChanges: false,
          OutputArtifactFormat: 'CODE_ZIP',
        },
        outputArtifacts: [{ name: 'Source' }],
        runOrder: 1,
      },
    ],
  });

  const startedProjects = CHECK_STAGES.map((c) => projectName(c.project));
  const buildRoles: Role[] = [checksRole];
  let deployInputArtifact = 'Source';
  if (options.packageBuildSpec) {
    const packageRole = buildRole('PackageRole', 'Pipeline packaging: unprivileged build and packaged artifact output', [
      new PolicyStatement({ actions: ['s3:PutObject'], resources: [`${bucketArn}/*`] }),
    ]);
    buildRoles.push(packageRole);
    const pkg = pipelineProject('PackageProject', 'package', packageRole, options.packageBuildSpec,
      { LZ_STAGE: 'package', ...patternEnvironment });
    startedProjects.push(projectName('package'));
    deployInputArtifact = 'Packaged';
    stages.push({ name: 'Package', actions: [buildAction('Package', pkg.projectName, 1, 'Source', 'Packaged')] });
  }

  const deploySpec = options.deployBuildSpec ?? (options.packageBuildSpec ? AGENTCORE_DEPLOY_BUILDSPEC : DEPLOY_BUILDSPEC);
  for (const env of PIPELINE_ENVIRONMENTS) {
    const targetAccount = resolveSsm(platformParameterName(`accounts/${env}`));
    const role = buildRole(`Deploy${capitalize(env)}Role`, `Pipeline ${env} deployment: only the CDK roles of the ${env} account`, [
      new PolicyStatement({
        actions: ['sts:AssumeRole', 'sts:TagSession'],
        resources: [`arn:${partition}:iam::${targetAccount}:role/cdk-${CDK_QUALIFIER}-*`],
      }),
    ]);
    buildRoles.push(role);
    const deploy = pipelineProject(`Deploy${capitalize(env)}Project`, `deploy-${env}`, role, deploySpec, {
      LZ_STAGE: env,
      LZ_TARGET_ACCOUNT: targetAccount,
      LZ_REGION: Aws.REGION,
      ...patternEnvironment,
    }, options.privilegedDeploy);
    startedProjects.push(projectName(`deploy-${env}`));
    const approval = {
      name: 'Approve',
      actionTypeId: { category: 'Approval', owner: 'AWS', provider: 'Manual', version: '1' },
      configuration: { CustomData: `Deploy #{SourceVariables.CommitId} to ${env}?` },
      runOrder: 1,
    };
    addStage({
      name: capitalize(env),
      actions:
        env === PIPELINE_ENVIRONMENTS[0]
          ? [buildAction('Deploy', deploy.projectName, 1, deployInputArtifact)]
          : [approval, buildAction('Deploy', deploy.projectName, 2, deployInputArtifact)],
    });
  }

  const pipelineRole = new Role(stack, 'PipelineRole', {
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
            resources: startedProjects.map((name) => regional('codebuild', `project/${name}`)),
          }),
        ],
      }),
    },
  });

  // L1: conditional check stages (Fn::If) cannot be modeled by the Pipeline L2.
  const pipeline = new CfnPipeline(stack, 'Pipeline', {
    name: repositoryName,
    pipelineType: 'V2',
    roleArn: pipelineRole.roleArn,
    artifactStore: { type: 'S3', location: bucketName },
    stages: stages as CfnPipeline.StageDeclarationProperty[],
  });
  for (const dep of options.dependsOn ?? []) pipeline.addResourceDependency(dep);
  // Wait for every build role's DefaultPolicy before V2 Pipeline auto-triggers its initial run on create.
  for (const role of buildRoles) pipeline.node.addDependency(role);

  const triggerRole = new Role(stack, 'TriggerRole', {
    description: 'Starts the pipeline on pushes',
    assumedBy: new ServicePrincipal('events.amazonaws.com'),
  });
  const trigger = new Rule(stack, 'Trigger', {
    description: 'Starts the pipeline when the branch changes',
    eventPattern: {
      source: ['aws.codecommit'],
      detailType: ['CodeCommit Repository State Change'],
      resources: [regional('codecommit', repositoryName)],
      detail: { event: ['referenceCreated', 'referenceUpdated'], referenceType: ['branch'], referenceName: [branchName] },
    },
    targets: [new CodePipeline(pipeline, { eventRole: triggerRole })],
  });
  (trigger.node.defaultChild as CfnRule).overrideLogicalId('Trigger');

  new CfnOutput(stack, 'PipelineName', { value: pipeline.ref });
  new CfnOutput(stack, 'PipelineUrl', {
    value: `https://${Aws.REGION}.console.aws.amazon.com/codesuite/codepipeline/pipelines/${pipeline.ref}/view?region=${Aws.REGION}`,
  });
  new CfnOutput(stack, 'BuildLogGroup', { value: logGroup.logGroupName });
  return { pipeline, logGroup };
}

/**
 * Platform-owned CI/CD for a team repository: Source -> [PreDeployChecks] -> Dev -> [PostDevChecks] ->
 * Stg (approval) -> Prd (approval). Each stage builds with its own role; a deploy role can only use the CDK
 * roles of its own stage account, and nothing in the pipeline can change the pipeline.
 */
export class PipelineProduct extends PlatformProductStack {
  constructor(scope: Construct, id: string, props?: ProductStackProps) {
    super(scope, id, props);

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
      allowedPattern: BRANCH_NAME_PATTERN,
    }).valueAsString;

    addDeliveryPipeline(this, { repositoryName, branchName });
  }
}

/** Opt-in AgentCore pipeline for apps that deploy Docker image assets through CDK. */
export class ContainerPipelineProduct extends PlatformProductStack {
  constructor(scope: Construct, id: string, props?: ProductStackProps) {
    super(scope, id, props);

    const repositoryName = new CfnParameter(this, 'RepositoryName', {
      type: 'String',
      description: 'Existing repository in this account with a CDK app that declares Docker image assets; also the pipeline name',
      allowedPattern: REPOSITORY_NAME_PATTERN,
      constraintDescription: REPOSITORY_NAME_CONSTRAINT,
    }).valueAsString;
    const branchName = new CfnParameter(this, 'BranchName', {
      type: 'String',
      description: 'Pushes to this branch start the pipeline',
      default: 'main',
      allowedPattern: BRANCH_NAME_PATTERN,
    }).valueAsString;

    addDeliveryPipeline(this, {
      repositoryName,
      branchName,
      deployBuildSpec: AGENTCORE_CONTAINER_DEPLOY_BUILDSPEC,
      privilegedDeploy: true,
    });
  }
}
