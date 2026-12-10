// Checks that must pass before a deploy: irreversible settings, upstream drift, size limits and config logic.
// Deployed behavior is covered by the live suites in test/integration, test/e2e and the verify:agentcore:* commands.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { App, DefaultStackSynthesizer, Stack } from 'aws-cdk-lib';
import { Annotations, Match, Template } from 'aws-cdk-lib/assertions';
import * as registry from 'aws-cdk-lib/aws-agentregistry';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import { parse as parseYaml } from 'yaml';
import { agentCoreConfig } from '../../config/agentcore';
import { ACCOUNT_NETWORK, CDK_QUALIFIER, accountAssignments, landingZoneConfig } from '../../config/landing-zone';
import { CHECKS } from '../../lib/agentcore-evaluator/handler';
import {
  AGENTCORE_CONTAINER_DEPLOY_BUILDSPEC,
  AGENTCORE_DEPLOY_BUILDSPEC,
  AGENTCORE_ZIP_PACKAGE_BUILDSPEC,
} from '../../lib/catalog/pipeline-product';
import { PERMISSION_SETS } from '../../lib/identity-center-stack';
import { buildLandingZone } from '../../lib/landing-zone';
import { CATALOG_PRODUCTS, PRODUCT_SNAPSHOT_DIRECTORY } from '../../lib/service-catalog-stack';
import { CICD_ONLY_PERMISSION_SETS } from '../../lib/service-control-policies-stack';
import { CDK_BOOTSTRAP_TEMPLATE_PATH } from '../../lib/workload-baseline-stack';
import {
  AgentCoreCodeInterpreterBaseline,
  AgentCoreEvaluatorBaseline,
  AgentCoreGatewayBaseline,
  AgentCoreMemoryBaseline,
  AgentCoreOAuth2CredentialProviderBaseline,
  AgentCoreRegistryBaseline,
  AgentCoreRuntimeBaseline,
} from '../../packages/agentcore-constructs/src';

// Same feature flags and bootstrap qualifier as `cdk synth`.
const { context } = JSON.parse(readFileSync('cdk.json', 'utf8'));
const build = (agentCore?: Parameters<typeof buildLandingZone>[2]) => buildLandingZone(new App({ context }), landingZoneConfig, agentCore);
const stacks = build(agentCoreConfig);
const resources = (stack: keyof typeof stacks, type: string) => Object.values(Template.fromStack(stacks[stack]!).findResources(type)) as any[];

test('every stack synthesizes without errors or warnings, with the "lz" bootstrap qualifier', () => {
  assert.equal(CDK_QUALIFIER, context['@aws-cdk/core:bootstrapQualifier']);
  for (const stack of Object.values(stacks)) {
    Annotations.fromStack(stack).hasNoError('*', Match.anyValue());
    Annotations.fromStack(stack).hasNoWarning('*', Match.anyValue());
    assert.equal(Template.fromStack(stack).toJSON().Parameters.BootstrapVersion.Default, '/cdk-bootstrap/lz/version', stack.stackName);
  }
});

test('the organization, its OUs and accounts are never deleted or replaced, and settings are never undone', () => {
  for (const type of ['AWS::Organizations::Organization', 'AWS::Organizations::OrganizationalUnit']) {
    for (const r of resources('organization', type)) assert.equal(r.DeletionPolicy, 'Retain', type);
  }
  for (const account of resources('accounts', 'AWS::Organizations::Account')) {
    assert.equal(account.DeletionPolicy, 'Retain');
    assert.equal(account.UpdateReplacePolicy, 'Retain');
  }
  for (const { Properties: p } of resources('organizationServices', 'Custom::AWS')) {
    assert.equal(p.Delete, undefined);
    assert.equal(p.Update, undefined);
  }
});

test('the bootstrap StackSet is the CDK CLI template plus only the workload boundary', () => {
  const upstreamYaml = readFileSync('node_modules/aws-cdk/lib/api/bootstrap/bootstrap-template.yaml', 'utf8');
  assert.equal(readFileSync(CDK_BOOTSTRAP_TEMPLATE_PATH, 'utf8'), upstreamYaml, 'vendored template is out of date');
  const upstream = parseYaml(upstreamYaml);
  const stackSet = resources('workloadBaseline', 'AWS::CloudFormation::StackSet').find((r) => r.Properties.StackSetName === 'lz-team-a-workload-baseline');
  const body = JSON.parse(stackSet.Properties.TemplateBody);
  const { WorkloadBoundary, ...rest } = body.Resources;
  assert.ok(WorkloadBoundary);
  const { DependsOn, ...execRole } = rest.CloudFormationExecutionRole;
  assert.deepEqual(DependsOn, ['WorkloadBoundary']);
  assert.deepEqual({ ...rest, CloudFormationExecutionRole: execRole }, upstream.Resources);
  assert.deepEqual(body.Parameters, upstream.Parameters);
});

test('configured workload networks extend the home Region and target one OU in an additional Region', () => {
  assert.equal(stacks.regionalWorkloadBaseline, undefined);
  const secondHomeSubnet = { availabilityZoneId: 'use1-az2', cidr: '10.0.2.0/24' };
  const regional = buildLandingZone(new App({ context }), {
    ...landingZoneConfig,
    homeNetwork: { ...ACCOUNT_NETWORK, subnets: [...ACCOUNT_NETWORK.subnets, secondHomeSubnet] },
    regionalWorkloads: [{
      team: 'team-a', environment: 'dev', region: 'us-west-2',
      network: { cidr: '10.10.0.0/16', subnets: [
        { availabilityZoneId: 'usw2-az1', cidr: '10.10.0.0/24' },
        { availabilityZoneId: 'usw2-az2', cidr: '10.10.1.0/24' },
      ] },
    }],
  });
  const defaultNetwork = stacks.workloadBaseline.networkStackSets.get('team-a')!;
  const expandedNetwork = regional.workloadBaseline.networkStackSets.get('team-a')!;
  const homeResources = JSON.parse(expandedNetwork.templateBody!).Resources;
  assert.deepEqual(homeResources.Subnet0, JSON.parse(defaultNetwork.templateBody!).Resources.Subnet0);
  assert.equal(homeResources.Subnet1.Properties.AvailabilityZoneId, secondHomeSubnet.availabilityZoneId);
  assert.ok(homeResources.EndpointsLaunchRole);
  const devOu = regional.organization.ouIds.get('Workloads/team-a/dev');
  const [stackSet] = Object.values(Template.fromStack(regional.regionalWorkloadBaseline!).findResources('AWS::CloudFormation::StackSet'));
  assert.deepEqual(stackSet.Properties.StackInstancesGroup, [{
    DeploymentTargets: { OrganizationalUnitIds: [regional.regionalWorkloadBaseline!.resolve(devOu)] }, Regions: ['us-west-2'],
  }]);
  const { Resources } = JSON.parse(stackSet.Properties.TemplateBody);
  assert.equal(Resources.WorkloadBoundary, undefined);
  assert.equal(Resources.EndpointsLaunchRole, undefined);
  assert.equal(Resources.CloudFormationExecutionRole.Properties.PermissionsBoundary['Fn::If'][1]['Fn::Sub'].includes('InputPermissionsBoundary'), true);
  assert.equal(Resources.Subnet0.Properties.AvailabilityZoneId, 'usw2-az1');
  assert.equal(Resources.Subnet1.Properties.AvailabilityZoneId, 'usw2-az2');
  assert.deepEqual(Resources.SubnetIdsParameter.Properties.Value, { 'Fn::Join': [',', [{ Ref: 'Subnet0' }, { Ref: 'Subnet1' }]] });
  assert.deepEqual(Resources.Subnet0RouteTable.Properties.RouteTableId, Resources.S3Endpoint.Properties.RouteTableIds[0]);
  assert.deepEqual(Resources.Subnet1RouteTable.Properties.RouteTableId, Resources.S3Endpoint.Properties.RouteTableIds[0]);
});

test('StackSet templates and SCPs fit their size limits', () => {
  for (const stack of ['workloadBaseline', 'agentCoreBaseline'] as const) {
    for (const { Properties: p } of resources(stack, 'AWS::CloudFormation::StackSet')) {
      assert.ok(Buffer.byteLength(p.TemplateBody) <= 51_200, p.StackSetName);
    }
  }
  for (const { Properties: p } of resources('serviceControlPolicies', 'AWS::Organizations::Policy')) {
    assert.ok(JSON.stringify(p.Content, null, 2).length <= 10_240, p.Name);
  }
});

// Contract behind lz-cicd-only: an SCP can't say "read-only", so the permission sets allowed there must be.
test('Viewer and Deployer only read, operate pipelines, push code, use CDK roles (which lz-cicd-only denies) or catalog products', () => {
  const read = /^[a-z0-9-]+:(Describe|Get|List|BatchGet|Scan|Search|View)[A-Za-z]*\*?$/;
  const reviewedOperations = new Set([
    'logs:FilterLogEvents',
    'logs:StartQuery',
    'logs:StopQuery',
    'codepipeline:StartPipelineExecution',
    'codepipeline:StopPipelineExecution',
    'codepipeline:RetryStageExecution',
    'codepipeline:PutApprovalResult',
    'cloudformation:DetectStackDrift',
    'cloudformation:DetectStackResourceDrift',
    'cloudformation:CancelUpdateStack',
    'codecommit:GitPull',
    'codecommit:GitPush',
    'codeartifact:ReadFromRepository',
    'sts:AssumeRole',
    'sts:TagSession',
    // Products run with the launch role; the portfolio decides which products exist.
    'servicecatalog:ProvisionProduct',
    'servicecatalog:UpdateProvisionedProduct',
    'servicecatalog:TerminateProvisionedProduct',
  ]);
  for (const name of CICD_ONLY_PERMISSION_SETS) {
    const definition = PERMISSION_SETS[name];
    assert.deepEqual(
      definition.managedPolicies,
      ['arn:aws:iam::aws:policy/job-function/ViewOnlyAccess', 'arn:aws:iam::aws:policy/AWSBillingReadOnlyAccess'],
      name,
    );
    assert.equal(definition.permissionsBoundary, undefined, name);
    for (const s of (definition.inlineStatements ?? []) as any[]) {
      assert.equal(s.Effect, 'Allow');
      for (const action of [s.Action].flat()) assert.ok(read.test(action) || reviewedOperations.has(action), `${name}: ${action}`);
    }
  }
});

describe('config validation', () => {
  const withAccess = (access: Record<string, any>) => ({
    ...landingZoneConfig,
    identityCenter: {
      ...landingZoneConfig.identityCenter,
      users: [{ userName: 'u', displayName: 'u', givenName: 'u', familyName: 'u', email: 'u@example.com', access }],
    },
  });

  test('account assignments: PlatformAdmin only in management, DevPowerUser only in dev, known accounts only', () => {
    assert.throws(() => accountAssignments(withAccess({ 'team-a-prd': ['PlatformAdmin'] })), /PlatformAdmin is not allowed/);
    assert.throws(() => accountAssignments(withAccess({ management: ['Deployer'] })), /Deployer is not allowed/);
    assert.throws(() => accountAssignments(withAccess({ 'team-b-dev': ['Viewer'] })), /unknown account/);
    assert.equal(accountAssignments(withAccess({ 'team-a-dev': ['DevPowerUser'] })).length, 1);
    for (const account of ['team-a-stg', 'team-a-prd', 'team-a-tooling', 'management']) {
      assert.throws(() => accountAssignments(withAccess({ [account]: ['DevPowerUser'] })), /DevPowerUser is not allowed/, account);
    }
  });

  test('AgentCore stacks exist only for configured environments of landing-zone accounts', () => {
    const none = build();
    assert.equal(none.agentCoreBaseline, undefined);
    assert.equal(none.agentCoreCompliance, undefined);
    assert.equal(build({ teams: [{ name: 'team-a', environments: [] }] }).agentCoreBaseline, undefined);
    assert.throws(() => build({ teams: [{ name: 'team-b', environments: ['dev'] }] }), /no team-b-dev account/);
  });

  test('every evaluator rule names a check the evaluator implements', () => {
    for (const { Properties: p } of resources('agentCoreCompliance', 'AWS::Config::OrganizationConfigRule')) {
      const metadata = p.OrganizationCustomRuleMetadata;
      if (metadata) assert.ok(CHECKS[JSON.parse(metadata.InputParameters).check], p.OrganizationConfigRuleName);
    }
  });
});

test('locked catalog product versions have snapshots without synthesis metadata', () => {
  for (const key of Object.keys(CATALOG_PRODUCTS) as (keyof typeof CATALOG_PRODUCTS)[]) {
    const suffix = `.${stacks.serviceCatalog.productStacks[key].artifactId}.${CATALOG_PRODUCTS[key].version}.product.template.json`;
    const [file] = readdirSync(PRODUCT_SNAPSHOT_DIRECTORY).filter((f) => f.endsWith(suffix));
    assert.ok(file, `snapshot for ${key}`);
    assert.doesNotMatch(readFileSync(join(PRODUCT_SNAPSHOT_DIRECTORY, file), 'utf8'), /aws:cdk:path|CDKMetadata/, key);
  }
});

test('released product templates retain their original catalog URLs when moved into history', () => {
  const products = new Map(resources('serviceCatalog', 'AWS::ServiceCatalog::CloudFormationProduct')
    .map(product => [product.Properties.Name, product.Properties.ProvisioningArtifactParameters]));
  for (const profile of ['governedMcp', 'userContextAgent', 'eventDrivenAgent', 'approvalAgent', 'containerPipeline', 'vpcEndpoint'] as const) {
    const previousVersions = profile === 'containerPipeline' || profile === 'vpcEndpoint' ? ['v1'] : ['v2', 'v3', 'v4'];
    const stack = stacks.serviceCatalog.productStacks[profile];
    const artifacts = products.get(CATALOG_PRODUCTS[profile].name);
    for (const previous of previousVersions) {
      const snapshot = readdirSync(PRODUCT_SNAPSHOT_DIRECTORY)
        .find(file => file.endsWith(`.${stack.artifactId}.${previous}.product.template.json`))!;
      const hash = createHash('sha256').update(readFileSync(join(PRODUCT_SNAPSHOT_DIRECTORY, snapshot))).digest('hex');
      const artifact = artifacts.find((candidate: { Name: string }) => candidate.Name === previous);
      assert.match(JSON.stringify(artifact.Info.LoadTemplateFromURL), new RegExp(`/${hash}\\.json`), `${profile} ${previous}`);
    }
  }
});

test('AgentCore resource baselines extend their native CDK constructs', () => {
  assert(AgentCoreRuntimeBaseline.prototype instanceof agentcore.Runtime);
  assert(AgentCoreGatewayBaseline.prototype instanceof agentcore.Gateway);
  assert(AgentCoreCodeInterpreterBaseline.prototype instanceof agentcore.CodeInterpreterCustom);
  assert(AgentCoreMemoryBaseline.prototype instanceof agentcore.Memory);
  assert(AgentCoreEvaluatorBaseline.prototype instanceof agentcore.Evaluator);
  assert(AgentCoreOAuth2CredentialProviderBaseline.prototype instanceof agentcore.OAuth2CredentialProvider);
  assert(AgentCoreRegistryBaseline.prototype instanceof registry.CfnRegistry);
});

test('Runtime starter catalog availability is carried through packaging and deployment', () => {
  for (const key of ['governedMcp', 'userContextAgent', 'eventDrivenAgent', 'approvalAgent'] as const) {
    const stack = stacks.serviceCatalog.productStacks[key];
    const suffix = `.${stack.artifactId}.${CATALOG_PRODUCTS[key].version}.product.template.json`;
    const snapshot = readdirSync(PRODUCT_SNAPSHOT_DIRECTORY).find(file => file.endsWith(suffix))!;
    const template = Template.fromString(readFileSync(join(PRODUCT_SNAPSHOT_DIRECTORY, snapshot), 'utf8'));
    if (key === 'governedMcp') {
      assert.equal(template.toJSON().Parameters.AvailabilityMode, undefined);
      continue;
    }
    template.hasParameter('AvailabilityMode', { Default: 'single-az', AllowedValues: ['single-az', 'multi-az'] });
    const projects = template.findResources('AWS::CodeBuild::Project');
    for (const project of ['PackageProject', 'DeployDevProject', 'DeployStgProject', 'DeployPrdProject']) {
      assert(projects[project].Properties.Environment.EnvironmentVariables.some(
        (variable: { Name: string; Value: { Ref?: string } }) =>
          variable.Name === 'LZ_AVAILABILITY_MODE' && variable.Value.Ref === 'AvailabilityMode',
      ), `${key} ${project}`);
    }
  }
});

test('AgentCore Package and Deploy buildspecs block non-compliant templates and tampered artifacts', () => {
  const [, cdkJsonCheck, , , templateCheck, manifestWrite] = AGENTCORE_ZIP_PACKAGE_BUILDSPEC.phases.build.commands;
  const [manifestVerify] = AGENTCORE_DEPLOY_BUILDSPEC.phases.build.commands;
  const sh = (cmd: string, cwd: string, env: Record<string, string> = {}) =>
    spawnSync('/bin/sh', ['-c', cmd], { cwd, encoding: 'utf8', env: { ...process.env, ...env } });

  const dir = mkdtempSync(join(tmpdir(), 'pkg-gate-'));
  try {
    mkdirSync(join(dir, 'cdk.out'), { recursive: true });
    mkdirSync(join(dir, 'agent', '_bundle'), { recursive: true });
    writeFileSync(join(dir, 'cdk.json'), JSON.stringify({ context: { '@aws-cdk/core:bootstrapQualifier': 'lz' } }));
    assert.notEqual(sh(cdkJsonCheck, dir).status, 0, 'missing permissionsBoundary must fail');

    writeFileSync(
      join(dir, 'cdk.json'),
      JSON.stringify({ context: { '@aws-cdk/core:bootstrapQualifier': 'lz', '@aws-cdk/core:permissionsBoundary': { name: 'lz-workload-boundary' } } }),
    );
    assert.equal(sh(cdkJsonCheck, dir).status, 0);

    for (const bad of [
      { Resources: { V: { Type: 'AWS::EC2::VPC' } } },
      { Resources: { R: { Type: 'AWS::BedrockAgentCore::Runtime', Properties: { NetworkConfiguration: { NetworkMode: 'PUBLIC' } } } } },
      { Resources: { C: { Type: 'AWS::BedrockAgentCore::CodeInterpreterCustom', Properties: { NetworkConfiguration: { NetworkMode: 'SANDBOX' } } } } },
      { Resources: { B: { Type: 'AWS::BedrockAgentCore::BrowserCustom', Properties: { NetworkConfiguration: { NetworkMode: 'PUBLIC' } } } } },
      { Resources: { G: { Type: 'AWS::BedrockAgentCore::Gateway', Properties: {} } } },
    ]) {
      writeFileSync(join(dir, 'cdk.out', 'App.template.json'), JSON.stringify(bad));
      assert.notEqual(sh(templateCheck, dir).status, 0);
    }

    writeFileSync(join(dir, 'agent', '_bundle', 'main.py'), 'print(1)\n');
    assert.equal(sh(manifestWrite, dir, { COMMIT_ID: 'abc123' }).status, 0);
    assert.equal(sh(manifestVerify, dir, { COMMIT_ID: 'abc123' }).status, 0);
    writeFileSync(join(dir, 'agent', '_bundle', 'main.py'), 'print(2)\n');
    assert.notEqual(sh(manifestVerify, dir, { COMMIT_ID: 'abc123' }).status, 0, 'tampered bundle must fail deploy');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('only container deploy projects enable Docker and deploy the validated CDK assembly', () => {
  for (const profile of Object.keys(CATALOG_PRODUCTS) as (keyof typeof CATALOG_PRODUCTS)[]) {
    const stack = stacks.serviceCatalog.productStacks[profile];
    const suffix = `.${stack.artifactId}.${CATALOG_PRODUCTS[profile].version}.product.template.json`;
    const snapshot = readdirSync(PRODUCT_SNAPSHOT_DIRECTORY).find(file => file.endsWith(suffix))!;
    const template = Template.fromString(readFileSync(join(PRODUCT_SNAPSHOT_DIRECTORY, snapshot), 'utf8'));
    const projects = Object.values(template.findResources('AWS::CodeBuild::Project'));
    const privileged = projects.filter(project => project.Properties.Environment.PrivilegedMode === true);
    if (profile === 'containerPipeline') {
      assert.deepEqual(Object.keys(template.findResources('AWS::CodeBuild::Project')).filter(key => key.startsWith('Deploy')),
        ['DeployDevProject', 'DeployStgProject', 'DeployPrdProject']);
      assert.equal(privileged.length, 3);
      for (const project of privileged) {
        assert.match(JSON.stringify(project.Properties.Name), /-deploy-(dev|stg|prd)/);
        assert.deepEqual(parseYaml(project.Properties.Source.BuildSpec), AGENTCORE_CONTAINER_DEPLOY_BUILDSPEC);
      }
      const pipeline = template.findResources('AWS::CodePipeline::Pipeline').Pipeline;
      assert.equal(pipeline.Properties.Stages.some((stage: { Name?: string }) => stage.Name === 'Package'), false);
    } else {
      assert.equal(privileged.length, 0, profile);
    }
  }
});

test('AgentCore builds the declared Docker context even if the old pipeline variable is set', () => {
  const legacy = process.env.LZ_AGENT_IMAGE_DIGEST;
  process.env.LZ_AGENT_IMAGE_DIGEST = `sha256:${'a'.repeat(64)}`;
  try {
    const stack = new Stack(new App({ context }), 'ContainerContext', {
      env: { account: '111111111111', region: 'us-east-1' },
      synthesizer: new DefaultStackSynthesizer({ qualifier: CDK_QUALIFIER }),
    });
    new AgentCoreRuntimeBaseline(stack, 'Agent', {
      runtimeName: 'container_context',
      container: { directory: join(__dirname, '..', 'e2e', 'fixtures', 'agentcore-container') },
    });
    const [runtime] = Object.values(Template.fromStack(stack).findResources('AWS::BedrockAgentCore::Runtime'));
    const uri = runtime.Properties.AgentRuntimeArtifact.ContainerConfiguration.ContainerUri;
    assert.match(JSON.stringify(uri), /cdk-lz-container-assets-111111111111-us-east-1:[a-f0-9]{64}/);
  } finally {
    if (legacy === undefined) delete process.env.LZ_AGENT_IMAGE_DIGEST;
    else process.env.LZ_AGENT_IMAGE_DIGEST = legacy;
  }
});

test('VPC endpoints and AgentCore select platform subnets for each availability mode', () => {
  const definition = CATALOG_PRODUCTS.vpcEndpoint;
  const suffix = `.${stacks.serviceCatalog.productStacks.vpcEndpoint.artifactId}.${definition.version}.product.template.json`;
  const snapshot = readdirSync(PRODUCT_SNAPSHOT_DIRECTORY).find(file => file.endsWith(suffix))!;
  const productTemplate = Template.fromString(readFileSync(join(PRODUCT_SNAPSHOT_DIRECTORY, snapshot), 'utf8'));
  productTemplate.hasResourceProperties('AWS::EC2::VPCEndpoint', {
    SubnetIds: { 'Fn::Split': [',', { Ref: Match.stringLikeRegexp('SsmParameterValuelznetworksubnetids') }] },
  });
  for (const [availabilityMode, zoneCount] of [[undefined, 0], ['single-az', 1], ['multi-az', 2]] as const) {
    const stack = new Stack(new App({ context }), 'RegionalWorkload', {
      env: { account: '111111111111', region: 'us-west-2' },
      synthesizer: new DefaultStackSynthesizer({ qualifier: CDK_QUALIFIER }),
    });
    new AgentCoreRuntimeBaseline(stack, 'Agent', {
      runtimeName: 'regional_test',
      availabilityMode,
      container: { directory: join(__dirname, '..', 'e2e', 'fixtures', 'agentcore-container') },
    });
    new AgentCoreCodeInterpreterBaseline(stack, 'Interpreter', { codeInterpreterName: 'regional_test', availabilityMode });
    const workloadTemplate = Template.fromStack(stack);
    const platformSubnets = { 'Fn::Split': [',', { Ref: Match.stringLikeRegexp('SsmParameterValuelznetworksubnetids') }] };
    const vpc = {
      Subnets: availabilityMode
        ? Match.exact(Array.from({ length: zoneCount }, (_, index) => ({ 'Fn::Select': [index, platformSubnets] })))
        : platformSubnets,
      SecurityGroups: [{ Ref: Match.stringLikeRegexp('SsmParameterValuelznetworkruntimesecuritygroupid') }],
    };
    workloadTemplate.hasResourceProperties('AWS::BedrockAgentCore::Runtime', {
      NetworkConfiguration: { NetworkMode: 'VPC', NetworkModeConfig: vpc },
    });
    workloadTemplate.hasResourceProperties('AWS::BedrockAgentCore::CodeInterpreterCustom', {
      NetworkConfiguration: { NetworkMode: 'VPC', VpcConfig: vpc },
    });
    workloadTemplate.resourceCountIs('AWS::EC2::SecurityGroup', 0);
    const parameters: Record<string, { Default?: string }> = workloadTemplate.toJSON().Parameters;
    assert(!Object.values(parameters).some(parameter => parameter.Default === '/lz/network/vpc-id'));
  }
});
