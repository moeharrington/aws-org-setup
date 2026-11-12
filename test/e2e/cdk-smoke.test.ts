import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import {
  CloudFormationClient,
  DeleteStackCommand,
  DescribeStackEventsCommand,
  DescribeStacksCommand,
  waitUntilStackDeleteComplete,
} from '@aws-sdk/client-cloudformation';
import { GetRoleCommand, IAMClient } from '@aws-sdk/client-iam';
import { GetFunctionConfigurationCommand, InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { OrganizationsClient, paginateListAccounts } from '@aws-sdk/client-organizations';
import { AssumeRoleCommand, GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { CDK_QUALIFIER, WORKLOAD_BOUNDARY_NAME, landingZoneConfig as config } from '../../config/landing-zone';
import { ORGANIZATION_ACCESS_ROLE_NAME } from '../../lib/accounts-stack';

// End-to-end: the real CDK CLI, running with team-a-tooling credentials only (as the catalog pipeline's deploy builds do),
// deploys a workload app with a Lambda file asset into team-a-dev through the lz bootstrap roles.

type Credentials = { accessKeyId: string; secretAccessKey: string; sessionToken: string };

const region = config.homeRegion;
const smokeDir = join(__dirname, '..', 'smoke');
const cdkBin = join(__dirname, '..', '..', 'node_modules', '.bin', 'cdk');
const sts = new STSClient({ region });

async function adminCredentials(accountId: string): Promise<Credentials> {
  const { Credentials } = await sts.send(
    new AssumeRoleCommand({
      RoleArn: `arn:aws:iam::${accountId}:role/${ORGANIZATION_ACCESS_ROLE_NAME}`,
      RoleSessionName: 'lz-verify-phase4-smoke',
    }),
  );
  return {
    accessKeyId: Credentials!.AccessKeyId!,
    secretAccessKey: Credentials!.SecretAccessKey!,
    sessionToken: Credentials!.SessionToken!,
  };
}

describe('phase 4: CDK deploy from tooling into dev (end to end)', () => {
  let devId: string;
  let tooling: Credentials;
  let cloudformation: CloudFormationClient;
  let iam: IAMClient;
  let lambda: LambdaClient;

  /** Runs the CDK CLI in test/smoke with tooling credentials only (no profile). */
  function cdk(args: string[], env: Record<string, string> = {}) {
    const { AWS_PROFILE: _p, AWS_DEFAULT_PROFILE: _d, ...inherited } = process.env;
    const result = spawnSync(cdkBin, [...args, '--require-approval', 'never', '--no-notices'], {
      cwd: smokeDir,
      encoding: 'utf8',
      env: {
        ...inherited,
        AWS_ACCESS_KEY_ID: tooling.accessKeyId,
        AWS_SECRET_ACCESS_KEY: tooling.secretAccessKey,
        AWS_SESSION_TOKEN: tooling.sessionToken,
        AWS_REGION: region,
        AWS_DEFAULT_REGION: region,
        LZ_SMOKE_ACCOUNT: devId,
        LZ_SMOKE_REGION: region,
        ...env,
      },
    });
    return { status: result.status, output: `${result.stdout}\n${result.stderr}` };
  }

  async function stackExists(stackName: string) {
    try {
      const { Stacks } = await cloudformation.send(new DescribeStacksCommand({ StackName: stackName }));
      return Stacks![0].StackStatus !== 'DELETE_COMPLETE';
    } catch (e: any) {
      if (/does not exist/.test(e.message)) return false;
      throw e;
    }
  }

  async function deleteStack(stackName: string) {
    if (!(await stackExists(stackName))) return;
    await cloudformation.send(new DeleteStackCommand({ StackName: stackName }));
    await waitUntilStackDeleteComplete({ client: cloudformation, maxWaitTime: 600 }, { StackName: stackName });
  }

  before(async () => {
    const ids = new Map<string, string>();
    for await (const page of paginateListAccounts({ client: new OrganizationsClient({ region }) }, {})) {
      for (const account of page.Accounts ?? []) ids.set(account.Name!, account.Id!);
    }
    devId = ids.get('team-a-dev')!;
    tooling = await adminCredentials(ids.get('team-a-tooling')!);
    const dev = await adminCredentials(devId);
    cloudformation = new CloudFormationClient({ region, credentials: dev });
    iam = new IAMClient({ region, credentials: dev });
    lambda = new LambdaClient({ region, credentials: dev });

    const { Account } = await new STSClient({ region, credentials: tooling }).send(new GetCallerIdentityCommand({}));
    assert.equal(Account, ids.get('team-a-tooling'), 'CLI runs as the tooling account');
    for (const stackName of ['lz-smoke', 'lz-smoke-unbounded']) {
      assert.equal(await stackExists(stackName), false, `${stackName} left over from a previous run`);
    }
  });

  after(async () => {
    // Safety net if a test failed half way.
    for (const stackName of ['lz-smoke', 'lz-smoke-unbounded']) await deleteStack(stackName);
  });

  test('tooling deploys a stack with a Lambda asset into dev', async () => {
    const { status, output } = cdk(['deploy', 'lz-smoke']);
    assert.equal(status, 0, output);
    const { Stacks } = await cloudformation.send(new DescribeStacksCommand({ StackName: 'lz-smoke' }));
    assert.equal(Stacks![0].StackStatus, 'CREATE_COMPLETE');
    assert.equal(Stacks![0].RoleARN, `arn:aws:iam::${devId}:role/cdk-${CDK_QUALIFIER}-cfn-exec-role-${devId}-${region}`);
  });

  test('the function role carries the workload boundary and the function runs', async () => {
    const { Stacks } = await cloudformation.send(new DescribeStacksCommand({ StackName: 'lz-smoke' }));
    const functionName = Stacks![0].Outputs!.find((o) => o.OutputKey === 'FunctionName')!.OutputValue!;
    const { Role } = await lambda.send(new GetFunctionConfigurationCommand({ FunctionName: functionName }));
    const { Role: role } = await iam.send(new GetRoleCommand({ RoleName: Role!.split('/').pop()! }));
    assert.equal(role!.PermissionsBoundary?.PermissionsBoundaryArn, `arn:aws:iam::${devId}:policy/${WORKLOAD_BOUNDARY_NAME}`);

    const { StatusCode, FunctionError, Payload } = await lambda.send(new InvokeCommand({ FunctionName: functionName }));
    assert.equal(StatusCode, 200);
    assert.equal(FunctionError, undefined);
    assert.deepEqual(JSON.parse(Buffer.from(Payload!).toString()), { ok: true });
  });

  test('a stack whose role has no permissions boundary is rejected', async () => {
    const { status, output } = cdk(['deploy', 'lz-smoke-unbounded'], { LZ_SMOKE_UNBOUNDED: 'true' });
    assert.notEqual(status, 0, output);
    const { StackEvents } = await cloudformation.send(new DescribeStackEventsCommand({ StackName: 'lz-smoke-unbounded' }));
    const roleFailure = StackEvents!.find((e) => e.ResourceType === 'AWS::IAM::Role' && e.ResourceStatus === 'CREATE_FAILED');
    assert.ok(roleFailure, 'role creation failed');
    assert.match(roleFailure.ResourceStatusReason!, /iam:CreateRole.*explicit deny in a permissions boundary/);
    const { Stacks } = await cloudformation.send(new DescribeStacksCommand({ StackName: 'lz-smoke-unbounded' }));
    assert.equal(Stacks![0].StackStatus, 'ROLLBACK_COMPLETE');
  });

  test('cleanup: tooling destroys the smoke stack', async () => {
    const { status, output } = cdk(['destroy', 'lz-smoke', '--force']);
    assert.equal(status, 0, output);
    assert.equal(await stackExists('lz-smoke'), false);
    await deleteStack('lz-smoke-unbounded');
    assert.equal(await stackExists('lz-smoke-unbounded'), false);
  });
});
