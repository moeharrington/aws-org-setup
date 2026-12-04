import { Fn } from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';

/**
 * The account VPC the platform creates in every team account (`/lz/network/*` parameters): isolated subnets without
 * internet egress. Workloads use it; they can't create VPCs. Interface endpoints come from the lz-vpc-endpoints product.
 */
export function accountVpc(scope: Construct, availabilityZones: string[] = ['us-east-1a']): ec2.IVpc {
  const parameter = (name: string) => ssm.StringParameter.valueForStringParameter(scope, `/lz/network/${name}`);
  return ec2.Vpc.fromVpcAttributes(scope, 'AccountVpc', {
    vpcId: parameter('vpc-id'),
    vpcCidrBlock: parameter('vpc-cidr'),
    availabilityZones,
    isolatedSubnetIds: Fn.split(',', parameter('subnet-ids'), availabilityZones.length),
  });
}
