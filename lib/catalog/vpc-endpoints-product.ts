import { Annotations, CfnCondition, CfnParameter, Fn } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { ProductStackProps } from 'aws-cdk-lib/aws-servicecatalog';
import type { Construct } from 'constructs';
import { ACCOUNT_NETWORK, platformParameterName } from '../../config/landing-zone';
import { PlatformProductStack } from './platform-product-stack';

/** The interface endpoints a team may add to its account VPC; an agent Runtime needs all three (it writes its logs from the VPC). */
export const VPC_ENDPOINT_SERVICES = {
  BedrockRuntime: { service: ec2.InterfaceVpcEndpointAwsService.BEDROCK_RUNTIME, label: 'Bedrock Runtime (model calls)' },
  AgentCoreGateway: { service: ec2.InterfaceVpcEndpointAwsService.BEDROCK_AGENTCORE_GATEWAY, label: 'AgentCore Gateway (tool calls)' },
  Logs: { service: ec2.InterfaceVpcEndpointAwsService.CLOUDWATCH_LOGS, label: 'CloudWatch Logs' },
};

/** Interface endpoints in the account VPC, with one security group that admits HTTPS from the VPC. */
export class VpcEndpointsProduct extends PlatformProductStack {
  constructor(scope: Construct, id: string, props?: ProductStackProps) {
    super(scope, id, props);

    const network = (name: string) => ssm.StringParameter.valueForStringParameter(this, platformParameterName(`network/${name}`));
    const vpc = ec2.Vpc.fromVpcAttributes(this, 'Vpc', { vpcId: network('vpc-id'), availabilityZones: [Fn.select(0, Fn.getAzs())] });
    const subnetIds = Fn.split(',', network('subnet-ids'), ACCOUNT_NETWORK.subnets.length);
    // The AZ only groups subnets one per AZ in the L2; it isn't rendered.
    const subnets = ACCOUNT_NETWORK.subnets.map(({ availabilityZoneId }, i) => {
      const subnet = ec2.Subnet.fromSubnetAttributes(this, `Subnet${i}`, { subnetId: subnetIds[i], availabilityZone: availabilityZoneId });
      Annotations.of(subnet).acknowledgeWarning('@aws-cdk/aws-ec2:noSubnetRouteTableId', 'Interface endpoints need no route table');
      return subnet;
    });
    const securityGroup = new ec2.SecurityGroup(this, 'EndpointSecurityGroup', {
      vpc,
      description: 'Landing zone: HTTPS from the account VPC to its interface endpoints',
      allowAllOutbound: false,
    });
    securityGroup.addIngressRule(ec2.Peer.ipv4(network('vpc-cidr')), ec2.Port.tcp(443));

    for (const [name, { service, label }] of Object.entries(VPC_ENDPOINT_SERVICES)) {
      const enabled = new CfnParameter(this, name, {
        type: 'String',
        allowedValues: ['true', 'false'],
        default: name === 'Logs' ? 'false' : 'true',
        description: `Interface endpoint for ${label}`,
      });
      const condition = new CfnCondition(this, `${name}Enabled`, { expression: Fn.conditionEquals(enabled.valueAsString, 'true') });
      const endpoint = new ec2.InterfaceVpcEndpoint(this, `${name}Endpoint`, {
        vpc,
        service,
        subnets: { subnets },
        securityGroups: [securityGroup],
        open: false,
      });
      (endpoint.node.defaultChild as ec2.CfnVPCEndpoint).cfnOptions.condition = condition;
    }
  }
}
