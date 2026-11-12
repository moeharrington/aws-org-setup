import { join } from 'node:path';
import { App, CfnOutput, RemovalPolicy, Stack } from 'aws-cdk-lib';
import { Code, Function, Runtime } from 'aws-cdk-lib/aws-lambda';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { WORKLOAD_BOUNDARY_NAME } from '../../config/landing-zone';

// Smoke-test workload app for test/e2e/cdk-smoke.test.ts. Real workload apps put the boundary context in cdk.json;
// it is set here so the negative test (LZ_SMOKE_UNBOUNDED=true) can leave it out.
const unbounded = process.env.LZ_SMOKE_UNBOUNDED === 'true';
const app = new App({
  context: unbounded ? {} : { '@aws-cdk/core:permissionsBoundary': { name: WORKLOAD_BOUNDARY_NAME } },
});

const stack = new Stack(app, unbounded ? 'lz-smoke-unbounded' : 'lz-smoke', {
  env: { account: process.env.LZ_SMOKE_ACCOUNT, region: process.env.LZ_SMOKE_REGION },
});

const fn = new Function(stack, 'Fn', {
  runtime: Runtime.NODEJS_22_X,
  handler: 'index.handler',
  code: Code.fromAsset(join(__dirname, 'handler')),
  logGroup: new LogGroup(stack, 'Logs', { retention: RetentionDays.ONE_DAY, removalPolicy: RemovalPolicy.DESTROY }),
});
new CfnOutput(stack, 'FunctionName', { value: fn.functionName });
