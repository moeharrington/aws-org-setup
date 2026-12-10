import { App, CfnOutput, DefaultStackSynthesizer, Stack } from 'aws-cdk-lib';
import { AccountPrincipal, ManagedPolicy, PermissionsBoundary, Role } from 'aws-cdk-lib/aws-iam';
import { join } from 'node:path';
import { AgentCoreGatewayBaseline, AgentCoreRuntimeBaseline, INVOKE_AGENT } from '../../../packages/agentcore-constructs/src';

const account = process.env.LZ_TARGET_ACCOUNT;
const region = process.env.LZ_REGION;
if (!account || !region) throw new Error('Set LZ_TARGET_ACCOUNT and LZ_REGION');

const app = new App();
const name = process.env.LZ_CONTAINER_PROBE_STACK ?? 'agentcore-e2e-container';
const suffix = name.split('-').at(-1);
const stack = new Stack(app, name, { env: { account, region }, synthesizer: new DefaultStackSynthesizer({ qualifier: 'lz' }) });
PermissionsBoundary.of(stack).apply(ManagedPolicy.fromManagedPolicyName(stack, 'Boundary', 'lz-workload-boundary'));

const caller = new Role(stack, 'Caller', {
  assumedBy: new AccountPrincipal(account),
});
const runtime = new AgentCoreRuntimeBaseline(stack, 'Agent', {
  runtimeName: `e2e_container_${suffix}`,
  container: { directory: join(__dirname, 'agentcore-container') },
});
const ingress = new AgentCoreGatewayBaseline(stack, 'Ingress', { gatewayName: name, protocol: 'http' });
ingress.addRuntimeTarget('agent', runtime);
ingress.permitRoles('invoke', 'agent', [INVOKE_AGENT], [caller]);
ingress.grantInvoke(caller);

new CfnOutput(stack, 'CallerRoleArn', { value: caller.roleArn });
new CfnOutput(stack, 'GatewayUrl', { value: ingress.gatewayUrl! });
new CfnOutput(stack, 'RuntimeId', { value: runtime.agentRuntimeId });
new CfnOutput(stack, 'RuntimeArn', { value: runtime.agentRuntimeArn });
