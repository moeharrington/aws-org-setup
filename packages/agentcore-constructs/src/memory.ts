import { Duration } from 'aws-cdk-lib';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import type * as iam from 'aws-cdk-lib/aws-iam';
import type * as kms from 'aws-cdk-lib/aws-kms';
import { Construct } from 'constructs';

export interface AgentMemoryProps {
  readonly memoryName: string;
  readonly description?: string;
  /**
   * Short-term raw event retention (7–365 days).
   * @default Duration.days(7)
   */
  readonly expirationDuration?: Duration;
  readonly memoryStrategies?: agentcore.IMemoryStrategy[];
  readonly kmsKey?: kms.IKey;
}

/** Derives a safe AgentCore Memory `actorId` exclusively from an authenticated subject (`sub`), never caller input. */
export const memoryActorId = (authenticatedSub: string): string => {
  const cleaned = authenticatedSub.trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  if (!cleaned) throw new Error('authenticatedSub must not be empty');
  return `user_${cleaned}`;
};

/**
 * Bounded AgentCore Memory resource (AC-04, AC-10): defaults to 7-day event expiry and grants only data-plane
 * read/write/delete permissions (never control-plane admin). Callers must bind `actorId` from authenticated identity.
 */
export class AgentMemory extends Construct {
  readonly memory: agentcore.Memory;
  private readonly hasLongTermStrategies: boolean;

  constructor(scope: Construct, id: string, props: AgentMemoryProps) {
    super(scope, id);
    const expirationDuration = props.expirationDuration ?? Duration.days(7);
    const days = expirationDuration.toDays();
    if (days < 7 || days > 365) {
      throw new Error(`${this.node.path}: Memory expirationDuration must be between 7 and 365 days (got ${days})`);
    }
    this.hasLongTermStrategies = (props.memoryStrategies?.length ?? 0) > 0;
    this.memory = new agentcore.Memory(this, 'Memory', {
      memoryName: props.memoryName.replace(/-/g, '_'),
      description: props.description,
      expirationDuration,
      memoryStrategies: props.memoryStrategies,
      kmsKey: props.kmsKey,
    });
  }

  get id(): string {
    return this.memory.memoryId;
  }

  get arn(): string {
    return this.memory.memoryArn;
  }

  /** Grants scoped event/record read, write, and delete access on this Memory without control-plane administration. */
  grantSessionAccess(grantee: iam.IGrantable): void {
    this.memory.grantWrite(grantee);
    this.memory.grantReadShortTermMemory(grantee);
    this.memory.grantDeleteShortTermMemory(grantee);
    if (this.hasLongTermStrategies) {
      this.memory.grantReadLongTermMemory(grantee);
      this.memory.grantDeleteLongTermMemory(grantee);
    }
  }
}
