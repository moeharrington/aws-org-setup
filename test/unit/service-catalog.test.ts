import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { App } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { landingZoneConfig } from '../../config/landing-zone';
import { BUILD_IMAGE, DEPLOY_BUILDSPEC } from '../../lib/catalog/pipeline-product';
import { buildLandingZone } from '../../lib/landing-zone';
import {
  CATALOG_PRODUCTS,
  CATALOG_PROVISIONER_PATTERN,
  PRODUCT_SNAPSHOT_DIRECTORY,
} from '../../lib/service-catalog-stack';

const { context } = JSON.parse(readFileSync('cdk.json', 'utf8'));
const stacks = buildLandingZone(new App({ context }), landingZoneConfig);
const catalog = stacks.serviceCatalog;
const template = Template.fromStack(catalog);
const resources = (type: string) => Object.values(template.findResources(type)) as any[];

/** Released product versions are committed; synthesis fails if a locked version's template changes. */
const productTemplate = (key: keyof typeof CATALOG_PRODUCTS) => {
  const suffix = `.${catalog.productStacks[key].artifactId}.${CATALOG_PRODUCTS[key].version}.product.template.json`;
  const [file] = readdirSync(PRODUCT_SNAPSHOT_DIRECTORY).filter((f) => f.endsWith(suffix));
  assert.ok(file, `snapshot for ${key}`);
  return JSON.parse(readFileSync(join(PRODUCT_SNAPSHOT_DIRECTORY, file), 'utf8'));
};
const join$ = (value: any): string =>
  typeof value === 'string'
    ? value
    : value['Fn::Join']
      ? value['Fn::Join'][1].map(join$).join('')
      : value.Ref
        ? `\${${value.Ref}}`
        : value['Fn::Sub'] ?? JSON.stringify(value);

describe('lz-service-catalog', () => {
  test('one portfolio with exactly the repository and pipeline products, one locked version each', () => {
    template.resourceCountIs('AWS::ServiceCatalog::Portfolio', 1);
    template.hasResourceProperties('AWS::ServiceCatalog::Portfolio', { DisplayName: 'lz-self-service', ProviderName: 'Platform team' });
    const products = resources('AWS::ServiceCatalog::CloudFormationProduct').map((r) => r.Properties);
    assert.deepEqual(products.map((p) => p.Name).sort(), ['lz-pipeline', 'lz-repository']);
    for (const product of products) {
      assert.deepEqual(product.ProvisioningArtifactParameters.map((v: any) => v.Name), ['v1'], product.Name);
    }
    template.resourceCountIs('AWS::ServiceCatalog::PortfolioProductAssociation', 2);
  });

  test('every product launches with the tooling account launch role, by name', () => {
    const constraints = resources('AWS::ServiceCatalog::LaunchRoleConstraint').map((r) => r.Properties);
    assert.equal(constraints.length, 2);
    // Service Catalog needs the name to exist in the portfolio account as well; that role gets no permissions.
    const [[roleId, role]] = Object.entries(template.findResources('AWS::IAM::Role')).filter(
      ([, r]) => r.Properties.RoleName === 'lz-catalog-launch',
    );
    for (const c of constraints) assert.deepEqual(c.LocalRoleName, { Ref: roleId });
    assert.equal(role.Properties.Policies, undefined);
    assert.equal(role.Properties.ManagedPolicyArns, undefined);
    assert.equal(resources('AWS::IAM::Policy').filter((p) => JSON.stringify(p.Properties.Roles).includes('LaunchRole')).length, 0);
  });

  test('only Deployer roles (in any account the portfolio is shared with) can provision', () => {
    assert.equal(CATALOG_PROVISIONER_PATTERN, 'arn:aws:iam:::role/aws-reserved/sso.amazonaws.com/AWSReservedSSO_Deployer_*');
    const associations = resources('AWS::ServiceCatalog::PortfolioPrincipalAssociation').map((r) => r.Properties);
    assert.deepEqual(
      associations.map((a) => [a.PrincipalType, a.PrincipalARN]),
      [['IAM_PATTERN', CATALOG_PROVISIONER_PATTERN]],
    );
  });

  test('is shared with every team tooling OU (with principal sharing), after the portfolio is complete', () => {
    const shares = Object.entries(template.findResources('Custom::PortfolioOrganizationShare')) as [string, any][];
    assert.equal(shares.length, landingZoneConfig.teams.length);
    const [[, share]] = shares;
    const ou = share.Properties.OrganizationalUnitId['Fn::GetStackOutput'];
    assert.equal(ou.StackName, 'lz-organization');
    assert.match(ou.OutputName, /^PublishOutputFnGetAttOuWorkloadsteamatoolingId/);
    for (const type of [
      'AWS::ServiceCatalog::PortfolioPrincipalAssociation',
      'AWS::ServiceCatalog::LaunchRoleConstraint',
      'AWS::ServiceCatalog::PortfolioProductAssociation',
    ]) {
      for (const id of Object.keys(template.findResources(type))) assert.ok(share.DependsOn.includes(id), `${type} ${id}`);
    }
  });

  test('share handler shares with OUs including principals, and can only share this portfolio', () => {
    const [handler] = resources('AWS::Lambda::Function').filter((f) => f.Properties.Description?.includes('shares'));
    const code: string = handler.Properties.Code.ZipFile;
    assert.match(code, /ORGANIZATIONAL_UNIT/);
    assert.match(code, /SharePrincipals: true/);
    assert.match(code, /InvalidStateException/);
    const statements = resources('AWS::IAM::Policy').flatMap((p) => p.Properties.PolicyDocument.Statement);
    const share = statements.find((s) => [s.Action].flat().includes('servicecatalog:CreatePortfolioShare'));
    assert.deepEqual(share.Action, ['servicecatalog:CreatePortfolioShare', 'servicecatalog:DeletePortfolioShare']);
    assert.match(JSON.stringify(share.Resource), /Portfolio856A4190/);
    const writesOnStar = statements.filter(
      (s) => s.Resource === '*' && [s.Action].flat().some((a: string) => !/:(Describe|List|Get)/.test(a)),
    );
    assert.deepEqual(writesOnStar, []);
  });

  test('custom resource logs are kept for a week', () => {
    for (const group of resources('AWS::Logs::LogGroup')) assert.equal(group.Properties.RetentionInDays, 7);
  });

  test('deploys after Service Catalog organizations access and the tooling baseline', () => {
    const deps = catalog.dependencies.map((s) => s.stackName).sort();
    assert.deepEqual(deps, ['lz-organization', 'lz-organization-services', 'lz-workload-baseline']);
  });

  test('product templates do not depend on how the app is synthesized (CLI vs tests)', () => {
    for (const key of Object.keys(CATALOG_PRODUCTS) as (keyof typeof CATALOG_PRODUCTS)[]) {
      assert.doesNotMatch(JSON.stringify(productTemplate(key)), /aws:cdk:path|CDKMetadata/, key);
    }
  });
});

describe('lz-repository product', () => {
  const product = productTemplate('repository');

  test('creates one repository named by the user and keeps it on terminate', () => {
    const repositories = Object.values(product.Resources).filter((r: any) => r.Type === 'AWS::CodeCommit::Repository') as any[];
    assert.equal(repositories.length, 1);
    assert.equal(Object.keys(product.Resources).length, 1);
    assert.deepEqual(repositories[0].Properties.RepositoryName, { Ref: 'RepositoryName' });
    assert.equal(repositories[0].DeletionPolicy, 'Retain');
    assert.equal(repositories[0].UpdateReplacePolicy, 'Retain');
  });

  test('validates the repository name', () => {
    const pattern = new RegExp(product.Parameters.RepositoryName.AllowedPattern);
    for (const valid of ['app', 'my-service-2']) assert.match(valid, pattern);
    for (const invalid of ['a', 'App', '-app', 'my_app', 'x'.repeat(64), 'app;rm']) assert.doesNotMatch(invalid, pattern);
  });

  test('outputs the clone URLs', () => {
    assert.deepEqual(Object.keys(product.Outputs).sort(), ['CloneUrlGrc', 'CloneUrlHttp', 'RepositoryArn']);
  });
});

describe('lz-pipeline product', () => {
  const product = productTemplate('pipeline');
  const all = Object.entries(product.Resources) as [string, any][];
  const ofType = (type: string) => all.filter(([, r]) => r.Type === type);
  const pipeline = product.Resources.Pipeline.Properties;
  const roleId = (arn: any) => arn['Fn::GetAtt'][0];
  const roleStatements = (id: string) => product.Resources[id].Properties.Policies.flatMap((p: any) => p.PolicyDocument.Statement);
  const projects = new Map(ofType('AWS::CodeBuild::Project').map(([id, r]) => [id, r]));

  test('stages: Source, optional pre-deploy checks, Dev, optional post-dev checks, Stg and Prd behind approvals', () => {
    const stageNames = pipeline.Stages.map((s: any) => (s['Fn::If'] ? `[${s['Fn::If'][1].Name}]` : s.Name));
    assert.deepEqual(stageNames, ['Source', '[PreDeployChecks]', 'Dev', '[PostDevChecks]', 'Stg', 'Prd']);
    for (const s of pipeline.Stages.filter((s: any) => s['Fn::If'])) assert.deepEqual(s['Fn::If'][2], { Ref: 'AWS::NoValue' });
    const stage = (name: string) => pipeline.Stages.find((s: any) => s.Name === name);
    assert.deepEqual(stage('Dev').Actions.map((a: any) => a.ActionTypeId.Category), ['Build']);
    for (const name of ['Stg', 'Prd']) {
      assert.deepEqual(stage(name).Actions.map((a: any) => [a.ActionTypeId.Category, a.RunOrder]), [['Approval', 1], ['Build', 2]]);
    }
    assert.equal(pipeline.PipelineType, 'V2');
    assert.deepEqual(pipeline.Name, { Ref: 'RepositoryName' });
  });

  test('check stages exist only when a buildspec path is given', () => {
    for (const name of ['PreDeployChecks', 'PostDevChecks']) {
      const parameter = product.Parameters[`${name}Buildspec`];
      assert.equal(parameter.Default, '');
      const pattern = new RegExp(parameter.AllowedPattern);
      for (const valid of ['', 'checks/sast.yml', 'buildspec.yaml']) assert.match(valid, pattern);
      for (const invalid of ['checks/sast.sh', '../x.yml; rm', 'a b.yml']) assert.doesNotMatch(invalid, pattern);
      assert.deepEqual(product.Conditions[`Has${name}`], { 'Fn::Not': [{ 'Fn::Equals': [{ Ref: `${name}Buildspec` }, ''] }] });
      assert.equal(product.Resources[`${name}Project`].Condition, `Has${name}`);
      assert.deepEqual(product.Resources[`${name}Project`].Properties.Source.BuildSpec, { Ref: `${name}Buildspec` });
    }
  });

  test('deploy stages run the fixed platform buildspec on a small ARM image', () => {
    for (const env of ['Dev', 'Stg', 'Prd']) {
      const project = product.Resources[`Deploy${env}Project`].Properties;
      assert.equal(project.Environment.Image, BUILD_IMAGE);
      assert.equal(project.Environment.ComputeType, 'BUILD_GENERAL1_SMALL');
      assert.equal(project.Environment.Type, 'ARM_CONTAINER');
      assert.match(project.Source.BuildSpec, /npx cdk deploy --all --require-approval never/);
      assert.ok(project.Source.BuildSpec.includes(`nodejs: ${DEPLOY_BUILDSPEC.phases.install['runtime-versions'].nodejs}`));
      const vars = Object.fromEntries(project.Environment.EnvironmentVariables.map((v: any) => [v.Name, v.Value]));
      assert.equal(vars.LZ_TARGET_ACCOUNT, `{{resolve:ssm:/lz/accounts/${env.toLowerCase()}}}`);
      assert.equal(vars.LZ_STAGE, env.toLowerCase());
    }
  });

  test('each deploy role can only use the CDK roles of its own stage account', () => {
    for (const env of ['dev', 'stg', 'prd']) {
      const [id] = all.find(([k]) => k === `Deploy${env[0].toUpperCase()}${env.slice(1)}Project`)!;
      const statements = roleStatements(roleId(product.Resources[id].Properties.ServiceRole));
      const sts = statements.filter((s: any) => [s.Action].flat().some((a: string) => a.startsWith('sts:')));
      assert.equal(sts.length, 1, env);
      assert.equal(join$(sts[0].Resource), `arn:\${AWS::Partition}:iam::{{resolve:ssm:/lz/accounts/${env}}}:role/cdk-lz-*`);
    }
  });

  test('check builds run with a role that cannot reach any account', () => {
    const role = roleId(product.Resources.PreDeployChecksProject.Properties.ServiceRole);
    assert.equal(roleId(product.Resources.PostDevChecksProject.Properties.ServiceRole), role);
    const actions = roleStatements(role).flatMap((s: any) => [s.Action].flat());
    assert.deepEqual(actions.sort(), ['logs:CreateLogStream', 'logs:PutLogEvents', 's3:GetObject', 's3:GetObjectVersion']);
  });

  test('every role carries the workload boundary and has no managed policies', () => {
    const roles = ofType('AWS::IAM::Role');
    assert.equal(roles.length, 6);
    for (const [id, role] of roles) {
      assert.equal(join$(role.Properties.PermissionsBoundary), 'arn:${AWS::Partition}:iam::${AWS::AccountId}:policy/lz-workload-boundary', id);
      assert.equal(role.Properties.ManagedPolicyArns, undefined, id);
    }
  });

  test('no role can change IAM, CodePipeline or CodeBuild', () => {
    for (const [id] of ofType('AWS::IAM::Role')) {
      for (const action of roleStatements(id).flatMap((s: any) => [s.Action].flat())) {
        assert.doesNotMatch(action, /^iam:|^codepipeline:(Create|Update|Delete)|^codebuild:(Create|Update|Delete)/, `${id}: ${action}`);
        assert.ok(!action.endsWith('*'), `${id}: ${action}`);
      }
    }
  });

  test('pipeline role can only start its own builds and read its repository', () => {
    const statements = roleStatements(roleId(pipeline.RoleArn));
    const builds = statements.find((s: any) => [s.Action].flat().includes('codebuild:StartBuild'));
    assert.deepEqual(builds.Resource.map(join$).sort(), [
      ...['deploy-dev', 'deploy-prd', 'deploy-stg', 'post-dev-checks', 'pre-deploy-checks'].map(
        (p) => `arn:\${AWS::Partition}:codebuild:\${AWS::Region}:\${AWS::AccountId}:project/\${RepositoryName}-${p}`,
      ),
    ]);
    const source = statements.find((s: any) => [s.Action].flat().includes('codecommit:GitPull') || [s.Action].flat().includes('codecommit:UploadArchive'));
    assert.equal(join$(source.Resource), 'arn:${AWS::Partition}:codecommit:${AWS::Region}:${AWS::AccountId}:${RepositoryName}');
    assert.deepEqual(pipeline.ArtifactStore, { Type: 'S3', Location: { 'Fn::Sub': 'lz-pipeline-artifacts-${AWS::AccountId}-${AWS::Region}' } });
  });

  test('pushes to the configured branch start the pipeline', () => {
    const [[, rule]] = ofType('AWS::Events::Rule');
    assert.deepEqual(rule.Properties.EventPattern.detail.referenceName, [{ Ref: 'BranchName' }]);
    assert.deepEqual(rule.Properties.EventPattern.source, ['aws.codecommit']);
    assert.equal(pipeline.Stages[0].Actions[0].Configuration.PollForSourceChanges, false);
    assert.deepEqual(pipeline.Stages[0].Actions[0].Configuration.BranchName, { Ref: 'BranchName' });
  });

  test('build logs go to one log group per pipeline, kept for a week', () => {
    const [[id, group]] = ofType('AWS::Logs::LogGroup');
    assert.equal(join$(group.Properties.LogGroupName), '/lz/pipelines/${RepositoryName}');
    assert.equal(group.Properties.RetentionInDays, 7);
    for (const [, project] of projects) assert.deepEqual(project.Properties.LogsConfig.CloudWatchLogs.GroupName, { Ref: id });
  });
});
