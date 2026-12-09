import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Resource } from '@aws-sdk/client-api-gateway';
import type { RouteTable, Subnet } from '@aws-sdk/client-ec2';
import {
  RUNTIME_INVOKE_ACTIONS,
  gatewayOnlyPolicy,
  internetRoutes,
  otherInvokers,
  parseRestApiPolicy,
  unprotectedApiMethods,
} from '../../lib/agentcore-evaluator/handler';
import { PROTECTED_ROLE_PATTERNS } from '../../lib/workload-baseline-stack';
import { resolveRolePrincipal, validateDelegationBudget } from '../../packages/agentcore-constructs/src';

const role = (name: string) => `arn:aws:iam::111111111111:role/${name}`;
const RUNTIME_ARN = 'arn:aws:bedrock-agentcore:us-east-1:111111111111:runtime/agent-abc';
const GATEWAY_ROLES = new Set([role('ingress-gateway'), role('users-gateway')]);

// The gateway-only policy AgentRuntime writes (@lz/agentcore-constructs).
const deny = (overrides: Record<string, unknown> = {}) => ({
  Sid: 'DenyEveryoneElse',
  Effect: 'Deny',
  Principal: '*',
  Action: RUNTIME_INVOKE_ACTIONS,
  Resource: RUNTIME_ARN,
  Condition: { ArnNotEquals: { 'aws:PrincipalArn': [...GATEWAY_ROLES] } },
  ...overrides,
});
const allow = { Effect: 'Allow', Principal: { AWS: [...GATEWAY_ROLES] }, Action: 'bedrock-agentcore:InvokeAgentRuntime', Resource: RUNTIME_ARN };
const evaluate = (...Statement: object[]) => gatewayOnlyPolicy({ Statement }, RUNTIME_ARN, GATEWAY_ROLES).compliance;

describe('AC-03 Runtime gateway-only policy', () => {
  test('the probe policy is compliant, also with a wildcard action and an AWS * principal', () => {
    assert.equal(evaluate(allow, deny()), 'COMPLIANT');
    assert.equal(evaluate(deny({ Action: 'bedrock-agentcore:InvokeAgentRuntime*', Principal: { AWS: '*' } })), 'COMPLIANT');
    assert.equal(evaluate(deny({ Resource: '*', Condition: { StringNotLike: { 'AWS:PrincipalArn': role('ingress-gateway') } } })), 'COMPLIANT');
  });

  test('an Allow alone, or a Deny that misses an action, a caller or the Runtime, is non-compliant', () => {
    assert.equal(evaluate(allow), 'NON_COMPLIANT');
    assert.equal(evaluate(deny({ Action: RUNTIME_INVOKE_ACTIONS.slice(0, 5) })), 'NON_COMPLIANT');
    assert.equal(evaluate(deny({ Principal: { AWS: role('someone') } })), 'NON_COMPLIANT');
    assert.equal(evaluate(deny({ Resource: `${RUNTIME_ARN}-other` })), 'NON_COMPLIANT');
    assert.equal(evaluate(deny({ NotAction: 'bedrock-agentcore:GetAgentRuntime' })), 'NON_COMPLIANT');
  });

  test('exceptions must be exactly gateway roles, on aws:PrincipalArn only', () => {
    assert.equal(evaluate(deny({ Condition: { ArnNotEquals: { 'aws:PrincipalArn': [role('ingress-gateway'), role('admin')] } } })), 'NON_COMPLIANT');
    assert.equal(evaluate(deny({ Condition: { ArnNotLike: { 'aws:PrincipalArn': role('*') } } })), 'NON_COMPLIANT');
    assert.equal(evaluate(deny({ Condition: { StringNotEquals: { 'aws:PrincipalAccount': '111111111111' } } })), 'NON_COMPLIANT');
    assert.equal(
      evaluate(deny({ Condition: { ArnNotEquals: { 'aws:PrincipalArn': role('ingress-gateway') }, Bool: { 'aws:ViaAWSService': 'false' } } })),
      'NON_COMPLIANT',
    );
    assert.equal(evaluate(deny({ Condition: undefined })), 'NON_COMPLIANT');
  });
});

describe('AC-06 Runtime egress routes', () => {
  const subnets: Subnet[] = [
    { SubnetId: 'subnet-a', VpcId: 'vpc-1' },
    { SubnetId: 'subnet-b', VpcId: 'vpc-1' },
  ];
  const local = { DestinationCidrBlock: '10.0.0.0/16', GatewayId: 'local', State: 'active' as const };

  test('isolated subnets with only local, endpoint and transit gateway routes have none', () => {
    const tables: RouteTable[] = [
      {
        VpcId: 'vpc-1',
        Associations: [{ SubnetId: 'subnet-a' }, { SubnetId: 'subnet-b' }],
        Routes: [local, { DestinationPrefixListId: 'pl-s3', GatewayId: 'vpce-1' }, { DestinationCidrBlock: '0.0.0.0/0', TransitGatewayId: 'tgw-1' }],
      },
      { VpcId: 'vpc-1', Associations: [{ Main: true }], Routes: [{ DestinationCidrBlock: '0.0.0.0/0', GatewayId: 'igw-1' }] },
    ];
    assert.deepEqual(internetRoutes(subnets, tables), []);
  });

  test('internet, NAT and egress-only routes are found, falling back to the main table; blackholes are ignored', () => {
    const tables: RouteTable[] = [
      {
        VpcId: 'vpc-1',
        Associations: [{ SubnetId: 'subnet-a' }],
        Routes: [
          local,
          { DestinationCidrBlock: '0.0.0.0/0', NatGatewayId: 'nat-1' },
          { DestinationIpv6CidrBlock: '::/0', EgressOnlyInternetGatewayId: 'eigw-1' },
          { DestinationCidrBlock: '192.0.2.0/24', GatewayId: 'igw-1', State: 'blackhole' },
        ],
      },
      { VpcId: 'vpc-1', Associations: [{ Main: true }], Routes: [local, { DestinationCidrBlock: '0.0.0.0/0', GatewayId: 'igw-1' }] },
    ];
    assert.deepEqual(internetRoutes(subnets, tables), ['subnet-a 0.0.0.0/0 -> nat-1', 'subnet-a ::/0 -> eigw-1', 'subnet-b 0.0.0.0/0 -> igw-1']);
  });
});

describe('AC-03 tool invokers', () => {
  test('separates platform and administrator roles from workload roles, ignoring the gateway role', () => {
    const invokers = [
      role('tools-gateway'),
      role('cdk-lz-cfn-exec-role-111111111111-us-east-1'),
      role('OrganizationAccountAccessRole'),
      role('aws-reserved/sso.amazonaws.com/AWSReservedSSO_Deployer_0123'),
      role('probe-client'),
      role('team/lz-catalog-like'),
    ];
    assert.deepEqual(otherInvokers(invokers, role('tools-gateway'), PROTECTED_ROLE_PATTERNS), {
      platform: invokers.slice(1, 4),
      workload: [role('probe-client'), role('team/lz-catalog-like')],
    });
  });

  test('flags exposed API Gateway methods without AWS_IAM auth and parses escaped REST API policies', () => {
    const resources: Resource[] = [
      { path: '/items', resourceMethods: { GET: { authorizationType: 'AWS_IAM' }, POST: { authorizationType: 'NONE' }, OPTIONS: { authorizationType: 'NONE' } } },
      { path: '/items/{id}', resourceMethods: { GET: { authorizationType: 'COGNITO_USER_POOLS' } } },
      { path: '/admin', resourceMethods: { DELETE: { authorizationType: 'NONE' } } },
    ];
    assert.deepEqual(unprotectedApiMethods(resources, [{ filterPath: '/items', methods: ['GET'] }]), []);
    assert.deepEqual(
      unprotectedApiMethods(resources, [
        { filterPath: '/items', methods: ['GET', 'POST'] },
        { filterPath: '/items/*', methods: ['GET'] },
      ]),
      ['POST /items (NONE)', 'GET /items/{id} (COGNITO_USER_POOLS)'],
    );
    const escaped = '{\\"Version\\":\\"2012-10-17\\",\\"Statement\\":[{\\"Effect\\":\\"Allow\\"}]}';
    assert.deepEqual(parseRestApiPolicy(escaped), { Version: '2012-10-17', Statement: [{ Effect: 'Allow' }] });
  });
});

describe('Wave 3 cross-account principal & A2A budget helpers', () => {
  test('resolves same-account and cross-account IAM/STS role principals and validates hop/timeout budgets', () => {
    assert.deepEqual(
      resolveRolePrincipal('arn:aws:sts::704428125865:assumed-role/SupervisorRole/sess-1', '784443058804'),
      {
        assumedRoleArn: 'arn:aws:sts::704428125865:assumed-role/SupervisorRole',
        crossAccount: {
          accountId: '704428125865',
          iamRolePatterns: ['arn:aws:iam::704428125865:role/SupervisorRole', 'arn:aws:iam::704428125865:role/*/SupervisorRole'],
        },
      },
    );
    assert.deepEqual(
      resolveRolePrincipal('arn:aws:iam::704428125865:role/team/SupervisorRole', '784443058804'),
      {
        assumedRoleArn: 'arn:aws:sts::704428125865:assumed-role/SupervisorRole',
        crossAccount: {
          accountId: '704428125865',
          iamRolePatterns: ['arn:aws:iam::704428125865:role/team/SupervisorRole'],
        },
      },
    );
    assert.deepEqual(resolveRolePrincipal('arn:aws:sts::784443058804:assumed-role/LocalRole', '784443058804'), {
      assumedRoleArn: 'arn:aws:sts::784443058804:assumed-role/LocalRole',
    });
    assert.throws(() => resolveRolePrincipal('not-an-arn', '784443058804'), /Invalid role principal/);
    assert.deepEqual(validateDelegationBudget({}), { maxHops: 2, timeoutSeconds: 30 });
    assert.throws(() => validateDelegationBudget({ maxHops: 0 }), /maxHops/);
    assert.throws(() => validateDelegationBudget({ timeoutSeconds: 300 }), /timeoutSeconds/);
  });
});
