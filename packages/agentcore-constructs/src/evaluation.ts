import * as agentregistry from 'aws-cdk-lib/aws-agentregistry';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import type { Construct } from 'constructs';

export interface AgentCoreEvaluatorBaselineProps {
  readonly evaluatorName: string;
  readonly description?: string;
  /** @default EvaluationLevel.TRACE */
  readonly level?: agentcore.EvaluationLevel;
  readonly evaluatorConfig: agentcore.EvaluatorConfig;
}

/**
 * Custom AgentCore Evaluator (LLM-as-a-Judge on approved Bedrock models or Lambda code-based) for quality/regression
 * monitoring. Evaluations are observational telemetry, never an invocation authorization boundary.
 */
export class AgentCoreEvaluatorBaseline extends agentcore.Evaluator {

  constructor(scope: Construct, id: string, props: AgentCoreEvaluatorBaselineProps) {
    super(scope, id, {
      evaluatorName: props.evaluatorName.replace(/-/g, '_'),
      description: props.description,
      level: props.level ?? agentcore.EvaluationLevel.TRACE,
      evaluatorConfig: props.evaluatorConfig,
    });
  }

  /** Attaches sampled online evaluation to the Runtime's default endpoint. */
  monitorRuntime(
    id: string,
    runtime: agentcore.IBedrockAgentRuntime,
    options: {
      evaluationName?: string;
      extraEvaluators?: agentcore.EvaluatorSelector[];
      samplingPercentage?: number;
      executionRole?: agentcore.OnlineEvaluationConfigProps['executionRole'];
      executionStatus?: agentcore.ExecutionStatus;
    } = {},
  ): agentcore.OnlineEvaluationConfig {
    return new agentcore.OnlineEvaluationConfig(this, id, {
      onlineEvaluationConfigName: (options.evaluationName ?? `${this.evaluatorName}_online`).replace(/-/g, '_'),
      evaluators: [agentcore.EvaluatorSelector.custom(this), ...(options.extraEvaluators ?? [])],
      dataSource: agentcore.DataSourceConfig.fromAgentRuntimeEndpoint(runtime),
      samplingPercentage: options.samplingPercentage ?? 5,
      executionRole: options.executionRole,
      executionStatus: options.executionStatus,
    });
  }
}

export interface AgentCoreRegistryBaselineProps {
  readonly registryName: string;
  readonly description?: string;
  /**
   * Enables account-scoped or organization-scoped auto-detection of Runtimes and Gateways.
   * Note: deleting a registry requires disabling auto-detection in a stack update before deletion.
   */
  readonly autoDetectionScope?: 'ACCOUNT' | 'ORGANIZATION';
  /** Set to false to stop detection before deleting a registry. Defaults to true when a scope is set. */
  readonly autoDetectionEnabled?: boolean;
}

/**
 * IAM-authorized AWS Agent Registry (`AWS::AgentRegistry::Registry`) for discovering Runtimes, Gateways, and MCP
 * records. Inventory discovery is informational and never grants runtime invocation permissions.
 */
export class AgentCoreRegistryBaseline extends agentregistry.CfnRegistry {

  constructor(scope: Construct, id: string, props: AgentCoreRegistryBaselineProps) {
    // L1: aws-cdk-lib/aws-agentregistry has only Cfn* constructs in 2.276.0.
    super(scope, id, {
      name: props.registryName,
      description: props.description,
      authorizerType: 'AWS_IAM',
      ...(props.autoDetectionScope
        ? { autoDetectionScope: props.autoDetectionScope, autoDetectionEnabled: props.autoDetectionEnabled ?? true }
        : {}),
    });
  }
}
