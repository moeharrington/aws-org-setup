import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { CloudFormationClient, DeleteStackCommand, DescribeStacksCommand, waitUntilStackDeleteComplete } from '@aws-sdk/client-cloudformation';
import { CloudWatchLogsClient, DescribeLogGroupsCommand, paginateFilterLogEvents } from '@aws-sdk/client-cloudwatch-logs';
import { BatchGetProjectsCommand, CodeBuildClient, UpdateProjectCommand } from '@aws-sdk/client-codebuild';
import { CodeCommitClient, DeleteRepositoryCommand, GetBranchCommand, GetRepositoryCommand } from '@aws-sdk/client-codecommit';
import {
  CodePipelineClient,
  DeletePipelineCommand,
  GetPipelineCommand,
  GetPipelineStateCommand,
  ListActionExecutionsCommand,
  ListPipelineExecutionsCommand,
  PutApprovalResultCommand,
  StartPipelineExecutionCommand,
  StopPipelineExecutionCommand,
  UpdatePipelineCommand,
  type ActionExecutionDetail,
} from '@aws-sdk/client-codepipeline';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { OrganizationsClient, paginateListAccounts } from '@aws-sdk/client-organizations';
import {
  DescribeProvisionedProductCommand,
  DescribeRecordCommand,
  ProvisionProductCommand,
  ServiceCatalogClient,
  TerminateProvisionedProductCommand,
  UpdateProvisionedProductCommand,
  type RecordDetail,
  type RecordOutput,
  type UpdateProvisioningParameter,
} from '@aws-sdk/client-service-catalog';
import { PIPELINE_ENVIRONMENTS, landingZoneConfig as config, platformParameterName } from '../../config/landing-zone';
import { ORGANIZATION_ACCESS_ROLE_NAME } from '../../lib/accounts-stack';
import { REPOSITORY_NAME_CONSTRAINT } from '../../lib/catalog/repository-product';
import { CATALOG_PRODUCTS } from '../../lib/service-catalog-stack';
import { assumeRole, errorName, ssoRoleCredentials, type Credentials } from '../integration/helpers';

// End-to-end Phase 8, as Deployer in the team's tooling account (your SSO login): provision a repository and its
// pipeline from the catalog, push test/catalog-app, watch it deploy to Dev, show that Viewer cannot approve, approve
// Stg and Prd, then turn on the optional check stages (a failing check blocks Dev; passing checks run around Dev),
// and terminate both products. Cleans up the retained repository and the app stacks afterwards.
// Takes ~25-35 minutes; costs a few cents of CodeBuild/CodePipeline time.

const region = config.homeRegion;
const team = config.teams[0].name;
const fixtureDir = join(__dirname, '..', 'catalog-app');
// Team names stay out of the platform's lz- namespace: roles named lz-catalog-* are SCP-protected.
const APP_STACK_NAME = 'e2e-catalog-app'; // test/catalog-app/bin/app.ts
const repositoryName = 'e2e-catalog-app';
const pipelineName = repositoryName;
const provisioned = {
  repository: `${repositoryName}-repository`,
  pipeline: `${repositoryName}-pipeline`,
  invalid: `${repositoryName}-invalid`,
};
const STAGE_TIMEOUT_MS = 25 * 60_000;

type Env = (typeof PIPELINE_ENVIRONMENTS)[number];

describe('phase 8: catalog products give a team a working repository and pipeline', { timeout: 120 * 60_000 }, () => {
  const accounts = new Map<string, string>();
  const accountId = (env: Env | 'tooling') => accounts.get(`${team}-${env}`)!;
  let deployer: Credentials;
  let servicecatalog: ServiceCatalogClient;
  let codepipeline: CodePipelineClient;
  let viewerCodepipeline: CodePipelineClient;
  let workDir: string;
  let commitId: string;

  // Role-chained credentials last at most an hour; this run takes longer, so assume per use.
  const admin = (env: Env | 'tooling') => assumeRole({ RoleArn: `arn:aws:iam::${accountId(env)}:role/${ORGANIZATION_ACCESS_ROLE_NAME}` });

  async function waitForRecord(recordId: string): Promise<{ detail: RecordDetail; outputs: Record<string, string> }> {
    const deadline = Date.now() + 20 * 60_000;
    while (Date.now() < deadline) {
      const { RecordDetail, RecordOutputs } = await servicecatalog.send(new DescribeRecordCommand({ Id: recordId }));
      if (RecordDetail!.Status === 'SUCCEEDED' || RecordDetail!.Status === 'FAILED') {
        return { detail: RecordDetail!, outputs: Object.fromEntries((RecordOutputs ?? []).map((o: RecordOutput) => [o.OutputKey, o.OutputValue])) };
      }
      await sleep(10_000);
    }
    assert.fail(`record ${recordId} did not finish within 20 minutes`);
  }

  const recordFailure = (detail: RecordDetail) => `${detail.Status}: ${(detail.RecordErrors ?? []).map((e) => e.Description).join('; ')}`;

  async function provision(product: keyof typeof CATALOG_PRODUCTS, name: string, parameters: Record<string, string>) {
    const { RecordDetail } = await servicecatalog.send(
      new ProvisionProductCommand({
        ProductName: CATALOG_PRODUCTS[product].name,
        ProvisioningArtifactName: CATALOG_PRODUCTS[product].version,
        ProvisionedProductName: name,
        ProvisioningParameters: Object.entries(parameters).map(([Key, Value]) => ({ Key, Value })),
        ProvisionToken: randomUUID(),
      }),
    );
    return waitForRecord(RecordDetail!.RecordId!);
  }

  async function updatePipelineProduct(parameters: Record<string, string>) {
    const keys = ['RepositoryName', 'BranchName', 'PreDeployChecksBuildspec', 'PostDevChecksBuildspec'];
    const { RecordDetail } = await servicecatalog.send(
      new UpdateProvisionedProductCommand({
        ProvisionedProductName: provisioned.pipeline,
        ProductName: CATALOG_PRODUCTS.pipeline.name,
        ProvisioningArtifactName: CATALOG_PRODUCTS.pipeline.version,
        ProvisioningParameters: keys.map(
          (Key): UpdateProvisioningParameter => (Key in parameters ? { Key, Value: parameters[Key] } : { Key, UsePreviousValue: true }),
        ),
        UpdateToken: randomUUID(),
      }),
    );
    const { detail } = await waitForRecord(RecordDetail!.RecordId!);
    assert.equal(detail.Status, 'SUCCEEDED', recordFailure(detail));
  }

  async function terminate(name: string, client = servicecatalog) {
    try {
      await client.send(new DescribeProvisionedProductCommand({ Name: name }));
    } catch (e: any) {
      if (e.name === 'ResourceNotFoundException') return undefined;
      throw e;
    }
    const { RecordDetail } = await client.send(new TerminateProvisionedProductCommand({ ProvisionedProductName: name, TerminateToken: randomUUID() }));
    return (await waitForRecord(RecordDetail!.RecordId!)).detail;
  }

  /** Leftovers of this test only: its provisioned products, its (retained) repository and its app stacks. */
  async function cleanUp({ appStacks }: { appStacks: boolean }) {
    for (const name of [provisioned.pipeline, provisioned.repository, provisioned.invalid]) await terminate(name);
    const codecommit = new CodeCommitClient({ region, credentials: await admin('tooling') });
    await codecommit.send(new DeleteRepositoryCommand({ repositoryName }));
    if (!appStacks) return;
    for (const env of PIPELINE_ENVIRONMENTS) {
      const cloudformation = new CloudFormationClient({ region, credentials: await admin(env) });
      await cloudformation.send(new DeleteStackCommand({ StackName: APP_STACK_NAME }));
      await waitUntilStackDeleteComplete({ client: cloudformation, maxWaitTime: 600 }, { StackName: APP_STACK_NAME });
    }
  }

  before(async () => {
    for await (const page of paginateListAccounts({ client: new OrganizationsClient({ region }) }, {})) {
      for (const account of page.Accounts ?? []) accounts.set(account.Name!, account.Id!);
    }
    const sso = await ssoRoleCredentials(accountId('tooling'), 'Deployer')();
    deployer = { accessKeyId: sso.accessKeyId, secretAccessKey: sso.secretAccessKey, sessionToken: sso.sessionToken! };
    servicecatalog = new ServiceCatalogClient({ region, credentials: deployer });
    codepipeline = new CodePipelineClient({ region, credentials: deployer });
    viewerCodepipeline = new CodePipelineClient({ region, credentials: ssoRoleCredentials(accountId('tooling'), 'Viewer') });
    workDir = mkdtempSync(join(tmpdir(), 'lz-catalog-'));
    await cleanUp({ appStacks: false });
  });

  after(async () => {
    rmSync(workDir, { recursive: true, force: true });
    await cleanUp({ appStacks: true });
  });

  /** git as Deployer: HTTPS + the AWS CLI credential helper, credentials from the environment only. */
  function git(args: string[], cwd = workDir) {
    const { AWS_PROFILE: _p, AWS_DEFAULT_PROFILE: _d, ...inherited } = process.env;
    const result = spawnSync(
      'git',
      ['-c', 'credential.helper=', '-c', 'credential.helper=!aws codecommit credential-helper $@', '-c', 'credential.UseHttpPath=true', ...args],
      {
        cwd,
        encoding: 'utf8',
        env: {
          ...inherited,
          AWS_ACCESS_KEY_ID: deployer.accessKeyId,
          AWS_SECRET_ACCESS_KEY: deployer.secretAccessKey,
          AWS_SESSION_TOKEN: deployer.sessionToken,
          AWS_REGION: region,
          GIT_TERMINAL_PROMPT: '0',
        },
      },
    );
    assert.equal(result.status, 0, `git ${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
    return result.stdout.trim();
  }

  async function actionStatuses(pipelineExecutionId: string) {
    const details: ActionExecutionDetail[] = [];
    let nextToken: string | undefined;
    do {
      const page = await codepipeline.send(new ListActionExecutionsCommand({ pipelineName, filter: { pipelineExecutionId }, nextToken }));
      details.push(...(page.actionExecutionDetails ?? []));
      nextToken = page.nextToken;
    } while (nextToken);
    return details;
  }

  const failureReasons = (details: ActionExecutionDetail[]) =>
    details
      .filter((a) => a.status === 'Failed')
      .map((a) => `${a.stageName}/${a.actionName}: ${a.output?.executionResult?.externalExecutionSummary ?? ''}`)
      .join('; ');

  /** Executions of the pushed commit; fails fast on a failed one. */
  async function ourExecutions() {
    const { pipelineExecutionSummaries } = await codepipeline.send(new ListPipelineExecutionsCommand({ pipelineName, maxResults: 20 }));
    const ours = (pipelineExecutionSummaries ?? []).filter(
      (e) => e.trigger?.triggerType !== 'StartPipelineExecution' && e.sourceRevisions?.some((r) => r.revisionId === commitId),
    );
    const failed = ours.find((e) => e.status === 'Failed');
    if (failed) assert.fail(`pipeline execution ${failed.pipelineExecutionId} failed: ${failureReasons(await actionStatuses(failed.pipelineExecutionId!))}`);
    return new Set(ours.map((e) => e.pipelineExecutionId));
  }

  async function stageState(stage: string) {
    const { stageStates } = await codepipeline.send(new GetPipelineStateCommand({ name: pipelineName }));
    return stageStates!.find((s) => s.stageName === stage)!;
  }

  async function waitForStage(stage: string) {
    const deadline = Date.now() + STAGE_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const ours = await ourExecutions();
      const latest = (await stageState(stage)).latestExecution;
      if (latest && ours.has(latest.pipelineExecutionId)) {
        if (latest.status === 'Succeeded') return;
        assert.notEqual(latest.status, 'Failed', `${stage} failed`);
      }
      await sleep(20_000);
    }
    assert.fail(`${stage} did not finish within ${STAGE_TIMEOUT_MS / 60_000} minutes`);
  }

  async function approvalToken(stage: string) {
    const deadline = Date.now() + 5 * 60_000;
    while (Date.now() < deadline) {
      const ours = await ourExecutions();
      const state = await stageState(stage);
      const approval = state.actionStates!.find((a) => a.actionName === 'Approve')!.latestExecution;
      if (ours.has(state.latestExecution?.pipelineExecutionId) && state.latestExecution!.status === 'InProgress' && approval?.status === 'InProgress' && approval.token) {
        return approval.token;
      }
      await sleep(10_000);
    }
    assert.fail(`${stage}/Approve is not waiting for approval of ${commitId}`);
  }

  const putApproval = (client: CodePipelineClient, stage: string, token: string, summary: string) =>
    client.send(new PutApprovalResultCommand({ pipelineName, stageName: stage, actionName: 'Approve', token, result: { status: 'Approved', summary } }));

  /** Invokes the app function in an environment; undefined if the app is not deployed there. */
  async function runningApp(env: Env) {
    const credentials = await admin(env);
    let functionName: string;
    try {
      const { Stacks } = await new CloudFormationClient({ region, credentials }).send(new DescribeStacksCommand({ StackName: APP_STACK_NAME }));
      functionName = Stacks![0].Outputs!.find((o) => o.OutputKey === 'FunctionName')!.OutputValue!;
    } catch (e: any) {
      if (/does not exist/.test(e.message)) return undefined;
      throw e;
    }
    const { FunctionError, Payload } = await new LambdaClient({ region, credentials }).send(new InvokeCommand({ FunctionName: functionName }));
    assert.equal(FunctionError, undefined);
    return JSON.parse(Buffer.from(Payload!).toString()) as { stage: string; commitId: string };
  }

  /** Starts a run of the current main and waits until `done` says so (or the run ends). */
  async function runPipeline(done: (details: ActionExecutionDetail[]) => boolean) {
    const { pipelineExecutionId } = await codepipeline.send(new StartPipelineExecutionCommand({ name: pipelineName, clientRequestToken: randomUUID() }));
    const deadline = Date.now() + STAGE_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await sleep(20_000);
      const details = await actionStatuses(pipelineExecutionId!);
      const { pipelineExecutionSummaries } = await codepipeline.send(new ListPipelineExecutionsCommand({ pipelineName, maxResults: 5 }));
      const status = pipelineExecutionSummaries!.find((e) => e.pipelineExecutionId === pipelineExecutionId)?.status;
      if (done(details) || (status && status !== 'InProgress')) {
        return { pipelineExecutionId: pipelineExecutionId!, status, actions: Object.fromEntries(details.map((a) => [`${a.stageName}/${a.actionName}`, a.status])) };
      }
    }
    assert.fail(`pipeline run ${pipelineExecutionId} did not finish within ${STAGE_TIMEOUT_MS / 60_000} minutes`);
  }

  const stageNames = async () => (await codepipeline.send(new GetPipelineCommand({ name: pipelineName }))).pipeline!.stages!.map((s) => s.name);

  test('Deployer provisions a repository from the catalog', async () => {
    const { detail, outputs } = await provision('repository', provisioned.repository, {
      RepositoryName: repositoryName,
      RepositoryDescription: 'lz e2e: catalog pipeline fixture',
    });
    assert.equal(detail.Status, 'SUCCEEDED', recordFailure(detail));
    assert.equal(outputs.CloneUrlHttp, `https://git-codecommit.${region}.amazonaws.com/v1/repos/${repositoryName}`);
    const codecommit = new CodeCommitClient({ region, credentials: deployer });
    const { repositoryMetadata } = await codecommit.send(new GetRepositoryCommand({ repositoryName }));
    assert.equal(repositoryMetadata!.accountId, accountId('tooling'));
  });

  test('a repository name outside the naming rule is rejected', async () => {
    let failure: string;
    try {
      const { detail } = await provision('repository', provisioned.invalid, { RepositoryName: 'Invalid_Name' });
      failure = recordFailure(detail);
    } catch (e: any) {
      failure = `${e.name}: ${e.message}`;
    }
    assert.ok(failure.includes(REPOSITORY_NAME_CONSTRAINT) || /InvalidParameters/.test(failure), failure);
    assert.doesNotMatch(failure, /^SUCCEEDED/);
  });

  test('Deployer provisions the pipeline for the repository: Source, Dev, Stg, Prd', async () => {
    const { detail, outputs } = await provision('pipeline', provisioned.pipeline, { RepositoryName: repositoryName });
    assert.equal(detail.Status, 'SUCCEEDED', recordFailure(detail));
    assert.equal(outputs.PipelineName, pipelineName);
    assert.equal(outputs.BuildLogGroup, `/lz/pipelines/${repositoryName}`);
    assert.deepEqual(await stageNames(), ['Source', 'Dev', 'Stg', 'Prd']);
    // Each deploy project targets its account; the ids come from the platform parameters at provisioning time.
    const { projects } = await new CodeBuildClient({ region, credentials: deployer }).send(
      new BatchGetProjectsCommand({ names: PIPELINE_ENVIRONMENTS.map((env) => `${repositoryName}-deploy-${env}`) }),
    );
    for (const env of PIPELINE_ENVIRONMENTS) {
      const variables = projects!.find((p) => p.name === `${repositoryName}-deploy-${env}`)!.environment!.environmentVariables!;
      assert.equal(variables.find((v) => v.name === 'LZ_TARGET_ACCOUNT')?.value, accountId(env), `${env} (${platformParameterName(`accounts/${env}`)})`);
    }
  });

  test('Deployer cannot change or delete the pipeline, its builds or the repository outside the catalog', async () => {
    const { pipeline } = await codepipeline.send(new GetPipelineCommand({ name: pipelineName }));
    assert.equal(await errorName(() => codepipeline.send(new UpdatePipelineCommand({ pipeline }))), 'AccessDeniedException');
    assert.equal(await errorName(() => codepipeline.send(new DeletePipelineCommand({ name: pipelineName }))), 'AccessDeniedException');
    const codebuild = new CodeBuildClient({ region, credentials: deployer });
    assert.equal(
      await errorName(() => codebuild.send(new UpdateProjectCommand({ name: `${repositoryName}-deploy-prd`, description: 'must be denied' }))),
      'AccessDeniedException',
    );
    const codecommit = new CodeCommitClient({ region, credentials: deployer });
    assert.equal(await errorName(() => codecommit.send(new DeleteRepositoryCommand({ repositoryName }))), 'AccessDeniedException');
  });

  test('Deployer pushes the team app to main', () => {
    git(['clone', '--quiet', `https://git-codecommit.${region}.amazonaws.com/v1/repos/${repositoryName}`, '.']);
    cpSync(fixtureDir, workDir, { recursive: true, filter: (src) => !/[/\\](node_modules|cdk\.out)([/\\]|$)/.test(src) });
    git(['add', '--all']);
    git(['-c', 'user.name=lz-e2e', '-c', 'user.email=lz-e2e@example.invalid', 'commit', '--quiet', '-m', `lz e2e ${new Date().toISOString()}`]);
    git(['push', '--quiet', 'origin', 'HEAD:main']);
    commitId = git(['rev-parse', 'HEAD']);
    assert.match(commitId, /^[0-9a-f]{40}$/);
  });

  test('the push deploys the commit to Dev', async () => {
    assert.ok(commitId, 'pushed');
    await waitForStage('Dev');
    assert.deepEqual(await runningApp('dev'), { stage: 'dev', commitId });
  });

  test('Stg waits for an approval, and Viewer cannot give it', async () => {
    assert.ok(commitId, 'pushed');
    const token = await approvalToken('Stg');
    assert.notEqual((await runningApp('stg'))?.commitId, commitId, 'not in Stg before approval');
    assert.equal(await errorName(() => putApproval(viewerCodepipeline, 'Stg', token, 'must be denied')), 'AccessDeniedException');
  });

  test('Deployer approves Stg and the commit runs in Stg', async () => {
    assert.ok(commitId, 'pushed');
    await putApproval(codepipeline, 'Stg', await approvalToken('Stg'), `lz e2e: promote ${commitId}`);
    await waitForStage('Stg');
    assert.deepEqual(await runningApp('stg'), { stage: 'stg', commitId });
  });

  test('Prd waits for its own approval; Deployer approves and the commit runs in Prd', async () => {
    assert.ok(commitId, 'pushed');
    const token = await approvalToken('Prd');
    assert.notEqual((await runningApp('prd'))?.commitId, commitId, 'not in Prd before approval');
    await putApproval(codepipeline, 'Prd', token, `lz e2e: promote ${commitId}`);
    await waitForStage('Prd');
    assert.deepEqual(await runningApp('prd'), { stage: 'prd', commitId });
  });

  test('a failing pre-deploy check, enabled through the catalog, stops the run before Dev', async () => {
    await updatePipelineProduct({ PreDeployChecksBuildspec: 'checks/fail.yml' });
    assert.deepEqual(await stageNames(), ['Source', 'PreDeployChecks', 'Dev', 'Stg', 'Prd']);
    const run = await runPipeline(() => false);
    assert.equal(run.status, 'Failed');
    assert.deepEqual(run.actions, { 'Source/Source': 'Succeeded', 'PreDeployChecks/Checks': 'Failed' });
  });

  test('passing checks run before and after Dev; Stg still waits for an approval', async () => {
    await updatePipelineProduct({ PreDeployChecksBuildspec: 'checks/pass.yml', PostDevChecksBuildspec: 'checks/pass.yml' });
    assert.deepEqual(await stageNames(), ['Source', 'PreDeployChecks', 'Dev', 'PostDevChecks', 'Stg', 'Prd']);
    const run = await runPipeline((details) => details.some((a) => a.stageName === 'Stg' && a.actionName === 'Approve' && a.status === 'InProgress'));
    await codepipeline.send(new StopPipelineExecutionCommand({ pipelineName, pipelineExecutionId: run.pipelineExecutionId, abandon: true, reason: 'lz e2e done' }));
    assert.deepEqual(run.actions, {
      'Source/Source': 'Succeeded',
      'PreDeployChecks/Checks': 'Succeeded',
      'Dev/Deploy': 'Succeeded',
      'PostDevChecks/Checks': 'Succeeded',
      'Stg/Approve': 'InProgress',
    });
    const logs = new CloudWatchLogsClient({ region, credentials: deployer });
    for (const check of ['pre-deploy-checks', 'post-dev-checks']) {
      let found = 0;
      // FilterLogEvents can return empty pages with a nextToken before the matches.
      for await (const page of paginateFilterLogEvents(
        { client: logs },
        { logGroupName: `/lz/pipelines/${repositoryName}`, logStreamNamePrefix: `${check}/`, filterPattern: `"check ${check} passed for ${commitId}"` },
      )) {
        found += page.events?.length ?? 0;
        if (found) break;
      }
      assert.ok(found > 0, `${check} log`);
    }
  });

  test('terminating the pipeline product removes the pipeline and its build logs', async () => {
    const detail = await terminate(provisioned.pipeline);
    assert.equal(detail?.Status, 'SUCCEEDED', detail && recordFailure(detail));
    assert.equal(await errorName(() => codepipeline.send(new GetPipelineCommand({ name: pipelineName }))), 'PipelineNotFoundException');
    const { logGroups } = await new CloudWatchLogsClient({ region, credentials: deployer }).send(
      new DescribeLogGroupsCommand({ logGroupNamePrefix: `/lz/pipelines/${repositoryName}` }),
    );
    assert.deepEqual(logGroups, []);
  });

  test('terminating the repository product keeps the repository and its history', async () => {
    const detail = await terminate(provisioned.repository);
    assert.equal(detail?.Status, 'SUCCEEDED', detail && recordFailure(detail));
    const { branch } = await new CodeCommitClient({ region, credentials: deployer }).send(new GetBranchCommand({ repositoryName, branchName: 'main' }));
    assert.equal(branch!.commitId, commitId);
  });
});
