import { Annotations, CfnOutput, CfnParameter, Fn } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { ProductStackProps } from 'aws-cdk-lib/aws-servicecatalog';
import type { Construct } from 'constructs';
import { ACCOUNT_NETWORK, platformParameterName } from '../../config/landing-zone';
import { PlatformProductStack } from './platform-product-stack';

/** Supported interface VPC endpoint services (`com.amazonaws.<region>.<Service>`); provision one product per endpoint. */
export const VPC_ENDPOINT_SERVICES = [
  'bedrock-runtime',
  'bedrock-agentcore.gateway',
  'logs',
  'secretsmanager',
  'ssm',
  'sts',
  'sqs',
  'sns',
  'events',
  'kms',
  'ecr.api',
  'ecr.dkr',
] as const;

/** Single configurable interface VPC endpoint in the account VPC (`lz-vpc`), admitting HTTPS from the VPC CIDR. */
export class VpcEndpointProduct extends PlatformProductStack {
  constructor(scope: Construct, id: string, props?: ProductStackProps) {
    super(scope, id, props);

    new CfnParameter(this, 'Service', {
      type: 'String',
      allowedValues: [...VPC_ENDPOINT_SERVICES],
      description: 'AWS interface endpoint service suffix (com.amazonaws.<region>.<Service>), ~$7.20/month per AZ',
    });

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
      description: 'Landing zone: HTTPS from the account VPC to this interface endpoint',
      allowAllOutbound: false,
    });
    securityGroup.addIngressRule(ec2.Peer.ipv4(network('vpc-cidr')), ec2.Port.tcp(443));

    const endpoint = new ec2.InterfaceVpcEndpoint(this, 'Endpoint', {
      vpc,
      service: new ec2.InterfaceVpcEndpointService(Fn.sub('com.amazonaws.${AWS::Region}.${Service}'), 443),
      privateDnsEnabled: true,
      subnets: { subnets },
      securityGroups: [securityGroup],
      open: false,
    });

    new CfnOutput(this, 'VpcEndpointId', { value: endpoint.vpcEndpointId });
  }
}
