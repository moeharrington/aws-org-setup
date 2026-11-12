import { join } from 'node:path';
import { App, CfnOutput, RemovalPolicy, Stack } from 'aws-cdk-lib';
import { Architecture, Code, Function, Runtime } from 'aws-cdk-lib/aws-lambda';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';

// Fixture team app for test/e2e/catalog-pipeline.test.ts, pushed as the whole repository. The catalog pipeline runs
// `npx cdk deploy --all` once per stage with LZ_TARGET_ACCOUNT, LZ_REGION, LZ_STAGE and COMMIT_ID set.
const APP_STACK_NAME = 'e2e-catalog-app';

const app = new App();
const stack = new Stack(app, 'App', {
  stackName: APP_STACK_NAME,
  env: { account: process.env.LZ_TARGET_ACCOUNT, region: process.env.LZ_REGION },
});
const fn = new Function(stack, 'Handler', {
  runtime: Runtime.NODEJS_22_X,
  architecture: Architecture.ARM_64,
  handler: 'index.handler',
  code: Code.fromAsset(join(__dirname, '..', 'handler')),
  environment: { STAGE: process.env.LZ_STAGE ?? 'local', COMMIT_ID: process.env.COMMIT_ID ?? 'local' },
  logGroup: new LogGroup(stack, 'Logs', { retention: RetentionDays.ONE_DAY, removalPolicy: RemovalPolicy.DESTROY }),
});
new CfnOutput(stack, 'FunctionName', { value: fn.functionName });
