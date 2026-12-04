import * as ec2 from 'aws-cdk-lib/aws-ec2';
import { Construct } from 'constructs';

export interface AgentNetworkProps {
  /** Runtime VPC mode supports only some AZ IDs (use1-az1, -az2, -az4, -az6 in us-east-1). @default ['us-east-1a'] */
  readonly availabilityZones?: string[];
}

/** Isolated subnets without internet egress, and the endpoints an agent Runtime needs. */
export class AgentNetwork extends Construct {
  readonly vpc: ec2.Vpc;

  constructor(scope: Construct, id: string, props: AgentNetworkProps = {}) {
    super(scope, id);
    this.vpc = new ec2.Vpc(this, 'Vpc', {
      availabilityZones: props.availabilityZones ?? ['us-east-1a'],
      natGateways: 0,
      subnetConfiguration: [{ name: 'Isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 }],
    });
    this.vpc.addGatewayEndpoint('S3', { service: ec2.GatewayVpcEndpointAwsService.S3 });
    for (const [name, service] of Object.entries({
      Logs: ec2.InterfaceVpcEndpointAwsService.CLOUDWATCH_LOGS,
      BedrockRuntime: ec2.InterfaceVpcEndpointAwsService.BEDROCK_RUNTIME,
      AgentCoreGateway: ec2.InterfaceVpcEndpointAwsService.BEDROCK_AGENTCORE_GATEWAY,
    })) {
      this.vpc.addInterfaceEndpoint(name, { service });
    }
  }
}
