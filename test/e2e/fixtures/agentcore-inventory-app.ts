import { App, CfnOutput, DefaultStackSynthesizer, Stack } from 'aws-cdk-lib';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import { ManagedPolicy, PermissionsBoundary } from 'aws-cdk-lib/aws-iam';
import { APPROVED_BEDROCK_MODELS } from '../../../config/agentcore';
import { AgentCoreEvaluatorBaseline, AgentCoreGatewayBaseline, AgentCoreRegistryBaseline } from '../../../packages/agentcore-constructs/src';

const account = process.env.LZ_TARGET_ACCOUNT;
const region = process.env.LZ_REGION;
if (!account || !region) throw new Error('Set LZ_TARGET_ACCOUNT and LZ_REGION');

const app = new App();
const fixture = (name: string) => {
  const stack = new Stack(app, name, { env: { account, region }, synthesizer: new DefaultStackSynthesizer({ qualifier: 'lz' }) });
  PermissionsBoundary.of(stack).apply(ManagedPolicy.fromManagedPolicyName(stack, 'Boundary', 'lz-workload-boundary'));
  return stack;
};

const registryStack = fixture('agentcore-e2e-registry');
const registry = new AgentCoreRegistryBaseline(registryStack, 'Registry', {
  registryName: 'agentcore-e2e-registry',
  autoDetectionScope: 'ACCOUNT',
  autoDetectionEnabled: process.env.LZ_REGISTRY_AUTODETECTION === 'account',
});
new CfnOutput(registryStack, 'RegistryId', { value: registry.attrRegistryId });

if (process.env.LZ_ORG_REGISTRY_PROBE) {
  const name = 'agentcore-e2e-org-discovery';
  const stack = fixture(name);
  const gateway = new AgentCoreGatewayBaseline(stack, 'Probe', { gatewayName: name, protocol: 'mcp' });
  new CfnOutput(stack, 'GatewayArn', { value: gateway.gatewayArn });
}

const runtimeArn = process.env.LZ_EVALUATION_RUNTIME_ARN;
const runtimeRoleArn = process.env.LZ_EVALUATION_RUNTIME_ROLE_ARN;
if (runtimeArn && runtimeRoleArn) {
  const stack = fixture('agentcore-e2e-evaluation');
  const runtimeId = runtimeArn.split('/').at(-1)!;
  const runtime = agentcore.Runtime.fromAgentRuntimeAttributes(stack, 'DevRuntime', {
    agentRuntimeArn: runtimeArn,
    agentRuntimeId: runtimeId,
    agentRuntimeName: runtimeId.slice(0, runtimeId.lastIndexOf('-')),
    roleArn: runtimeRoleArn,
  });
  const judge = new AgentCoreEvaluatorBaseline(stack, 'Judge', {
    evaluatorName: 'e2e_approval_agent_judge',
    evaluatorConfig: agentcore.EvaluatorConfig.llmAsAJudge({
      instructions: 'Rate whether the agent response is relevant to the user request. Trace: {context}',
      modelId: APPROVED_BEDROCK_MODELS[0],
      ratingScale: agentcore.EvaluatorRatingScale.categorical([
        { label: 'Relevant', definition: 'The response addresses the user request.' },
        { label: 'Irrelevant', definition: 'The response fails to address the user request.' },
      ]),
      inferenceConfig: { maxTokens: 512, temperature: 0 },
    }),
  });
  const config = judge.monitorRuntime('Sample', runtime, {
    samplingPercentage: 0.01,
    executionStatus: agentcore.ExecutionStatus.DISABLED,
  });
  new CfnOutput(stack, 'EvaluatorId', { value: judge.evaluatorId });
  new CfnOutput(stack, 'OnlineEvaluationId', { value: config.onlineEvaluationConfigId });
}
