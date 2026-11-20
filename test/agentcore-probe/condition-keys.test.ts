import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { AccessAnalyzerClient, paginateValidatePolicy, type ValidatePolicyFinding } from '@aws-sdk/client-accessanalyzer';
import {
  BedrockAgentCoreControlClient,
  CreateAgentRuntimeCommand,
  CreateGatewayCommand,
  DeleteGatewayCommand,
  GetGatewayCommand,
  UpdateAgentRuntimeCommand,
  UpdateGatewayCommand,
  type CreateGatewayRequest,
  type NetworkConfiguration,
} from '@aws-sdk/client-bedrock-agentcore-control';
import { CloudFormationClient, DescribeStacksCommand } from '@aws-sdk/client-cloudformation';
import { IAMClient, SimulateCustomPolicyCommand, type ContextEntry } from '@aws-sdk/client-iam';
import { OrganizationsClient, paginateListAccounts } from '@aws-sdk/client-organizations';
import { landingZoneConfig as config } from '../../config/landing-zone';
import { ORGANIZATION_ACCESS_ROLE_NAME } from '../../lib/accounts-stack';
import { assumeRole, type Credentials } from '../integration/helpers';
import { PILOT_GATEWAY_PREFIX, gatewayGuardrailStatements, runtimeNetworkStatements } from './gateway-guardrails';

// Phase 0a.4 condition-key pilot: the draft lz-agentcore-guardrails statements are an identity policy on PilotCaller
// (agentcore-probe stack, team-a-dev). Live calls show which keys the service populates; simulations show which
// statement denies each case. Created gateways are deleted afterwards; PilotCaller has no runtime or policy grants.

const region = config.homeRegion;
const UNAPPROVED_DISCOVERY_URL = 'https://accounts.google.com/.well-known/openid-configuration';
// Offline only; the live PilotCaller policy approves the probe user pool (output UserPoolDiscoveryUrl).
const APPROVED_DISCOVERY_URL = `https://cognito-idp.${region}.amazonaws.com/${region}_example/.well-known/openid-configuration`;
const ALLOW_ALL = { Version: '2012-10-17', Statement: [{ Effect: 'Allow', Action: '*', Resource: '*' }] };
const SCP_MAX_CHARS = 5120;
const OTHER_SUBNET = 'subnet-0123456789abcdef0';
const OTHER_SECURITY_GROUP = 'sg-0123456789abcdef0';

type Gateway = Omit<CreateGatewayRequest, 'name' | 'roleArn'>;
type Failure = { name: string; message: string } | undefined;

const failure = (fn: () => Promise<unknown>): Promise<Failure> =>
  fn().then(
    () => undefined,
    (e: Error) => ({ name: e.name, message: e.message }),
  );

describe('AgentCore gateway condition-key pilot (team-a-dev)', () => {
  let outputs: Record<string, string>;
  let pilot: BedrockAgentCoreControlClient;
  const created: string[] = [];

  const iamGateway = (mode?: 'ENFORCE' | 'LOG_ONLY'): Gateway => ({
    protocolType: 'MCP',
    authorizerType: 'AWS_IAM',
    ...(mode && { policyEngineConfiguration: { arn: outputs.PilotPolicyEngineArn, mode } }),
  });
  const jwtGateway = (discoveryUrl: string): Gateway => ({
    protocolType: 'MCP',
    authorizerType: 'CUSTOM_JWT',
    authorizerConfiguration: { customJWTAuthorizer: { discoveryUrl, allowedAudience: ['agentcore-probe-pilot'] } },
    policyEngineConfiguration: { arn: outputs.PilotPolicyEngineArn, mode: 'ENFORCE' },
  });
  const create = async (gateway: Gateway) => {
    const name = `${PILOT_GATEWAY_PREFIX}${randomBytes(3).toString('hex')}`;
    const response = await pilot.send(new CreateGatewayCommand({ name, roleArn: outputs.PilotGatewayRoleArn, ...gateway }));
    created.push(response.gatewayId!);
    return { id: response.gatewayId!, name };
  };
  const ready = async (gatewayIdentifier: string) => {
    for (let i = 0; i < 60; i++) {
      const { status, statusReasons } = await pilot.send(new GetGatewayCommand({ gatewayIdentifier }));
      if (status === 'READY') return;
      if (status !== 'CREATING' && status !== 'UPDATING') throw new Error(`${gatewayIdentifier} ${status}: ${statusReasons}`);
      await sleep(5_000);
    }
    throw new Error(`${gatewayIdentifier} not READY`);
  };
  const assertExplicitDeny = (result: Failure) => {
    assert.equal(result?.name, 'AccessDeniedException', JSON.stringify(result));
    assert.match(result!.message, /explicit deny in an identity-based policy/);
  };
  // Not matched by a deny, and refused only because PilotCaller has no grant for the action.
  const assertNoGrant = (result: Failure) => {
    assert.equal(result?.name, 'AccessDeniedException', JSON.stringify(result));
    assert.doesNotMatch(result!.message, /explicit deny/);
  };

  before(async () => {
    const ids = new Map<string, string>();
    for await (const page of paginateListAccounts({ client: new OrganizationsClient({ region }) }, {})) {
      for (const account of page.Accounts ?? []) ids.set(account.Name!, account.Id!);
    }
    const admin: Credentials = await assumeRole({
      RoleArn: `arn:aws:iam::${ids.get('team-a-dev')}:role/${ORGANIZATION_ACCESS_ROLE_NAME}`,
      RoleSessionName: 'agentcore-pilot-admin',
    });
    const { Stacks } = await new CloudFormationClient({ region, credentials: admin }).send(
      new DescribeStacksCommand({ StackName: 'agentcore-probe' }),
    );
    outputs = Object.fromEntries((Stacks![0].Outputs ?? []).map((o) => [o.OutputKey!, o.OutputValue!]));
    const credentials = await assumeRole({ RoleArn: outputs.PilotCallerRoleArn, RoleSessionName: 'agentcore-pilot' }, admin);
    pilot = new BedrockAgentCoreControlClient({ region, credentials });
  });

  after(async () => {
    for (const gatewayIdentifier of created) {
      await ready(gatewayIdentifier).catch(() => undefined);
      await pilot.send(new DeleteGatewayCommand({ gatewayIdentifier }));
    }
  });

  describe('live CreateGateway', () => {
    test('allowed: IAM authorizer with an ENFORCE policy engine', async () => {
      assert.equal(await failure(() => create(iamGateway('ENFORCE'))), undefined);
    });
    test('denied: no policy engine', async () => {
      assertExplicitDeny(await failure(() => create(iamGateway())));
    });
    test('denied: LOG_ONLY policy engine', async () => {
      assertExplicitDeny(await failure(() => create(iamGateway('LOG_ONLY'))));
    });
    test('denied: authorizer NONE', async () => {
      assertExplicitDeny(await failure(() => create({ ...iamGateway('ENFORCE'), authorizerType: 'NONE' })));
    });
    test('allowed: JWT authorizer with the approved discovery URL', async () => {
      assert.equal(await failure(() => create(jwtGateway(outputs.UserPoolDiscoveryUrl))), undefined);
    });
    test('denied: JWT authorizer with another discovery URL', async () => {
      assertExplicitDeny(await failure(() => create(jwtGateway(UNAPPROVED_DISCOVERY_URL))));
    });
  });

  describe('live UpdateGateway', () => {
    let gateway: { id: string; name: string };
    const update = (config: Gateway) =>
      failure(() =>
        pilot.send(
          new UpdateGatewayCommand({ gatewayIdentifier: gateway.id, name: gateway.name, roleArn: outputs.PilotGatewayRoleArn, ...config }),
        ),
      );

    before(async () => {
      gateway = await create(iamGateway('ENFORCE'));
      await ready(gateway.id);
    });

    test('allowed: keeps ENFORCE and the IAM authorizer', async () => {
      assert.equal(await update({ ...iamGateway('ENFORCE'), description: 'pilot update' }), undefined);
      await ready(gateway.id);
    });
    test('denied: removes the policy engine', async () => {
      assertExplicitDeny(await update(iamGateway()));
    });
    test('denied: switches to LOG_ONLY', async () => {
      assertExplicitDeny(await update(iamGateway('LOG_ONLY')));
    });
    test('denied: switches the authorizer to NONE', async () => {
      assertExplicitDeny(await update({ ...iamGateway('ENFORCE'), authorizerType: 'NONE' }));
    });
  });

  const artifact = () => ({
    containerConfiguration: { containerUri: `${outputs.RuntimeRoleArn.split(':')[4]}.dkr.ecr.${region}.amazonaws.com/agentcore-probe-pilot:none` },
  });
  const vpcNetwork = (subnets: string[], securityGroups: string[]): NetworkConfiguration => ({
    networkMode: 'VPC',
    networkModeConfig: { subnets, securityGroups },
  });

  describe('live runtime network (AC-06)', () => {
    const createRuntime = (networkConfiguration?: NetworkConfiguration) =>
      failure(() =>
        pilot.send(
          new CreateAgentRuntimeCommand({
            agentRuntimeName: 'agentcore_probe_pilot_denied',
            agentRuntimeArtifact: artifact(),
            roleArn: outputs.RuntimeRoleArn,
            networkConfiguration,
          }),
        ),
      );

    test('denied: PUBLIC network mode', async () => {
      assertExplicitDeny(await createRuntime({ networkMode: 'PUBLIC' }));
    });
    test('denied: no network configuration', async () => {
      assertExplicitDeny(await createRuntime());
    });
    test('not denied: VPC mode on any subnet and security group (AWS Config checks which)', async () => {
      assertNoGrant(await createRuntime(vpcNetwork([OTHER_SUBNET], [OTHER_SECURITY_GROUP])));
    });
    test('denied: UpdateAgentRuntime to PUBLIC, before the runtime ID is looked up', async () => {
      assertExplicitDeny(
        await failure(() =>
          pilot.send(
            new UpdateAgentRuntimeCommand({
              agentRuntimeId: 'agentcore_probe_none-0000000000',
              agentRuntimeArtifact: artifact(),
              roleArn: outputs.RuntimeRoleArn,
              networkConfiguration: { networkMode: 'PUBLIC' },
            }),
          ),
        ),
      );
    });
  });

  describe('as an SCP (offline)', () => {
    const iam = new IAMClient({ region, retryMode: 'adaptive', maxAttempts: 10 });
    const engineArn = `arn:aws:bedrock-agentcore:${region}:111122223333:policy-engine/x`;
    const teamRole = 'arn:aws:iam::111122223333:role/cdk-lz-cfn-exec-role-111122223333-us-east-1';
    const platformRole = `arn:aws:iam::111122223333:role/${ORGANIZATION_ACCESS_ROLE_NAME}`;
    const key = (name: string, value: string): ContextEntry => ({
      ContextKeyName: name,
      ContextKeyValues: [value],
      ContextKeyType: 'string',
    });
    const enforce = { 'bedrock-agentcore:PolicyEngineArn': engineArn, 'bedrock-agentcore:PolicyEngineMode': 'ENFORCE' };
    const cases: { name: string; keys: Record<string, string>; principal?: string; modes?: string[]; deniedBy: string[] }[] = [
      { name: 'IAM + ENFORCE', keys: { ...enforce, 'bedrock-agentcore:GatewayAuthorizerType': 'AWS_IAM' }, deniedBy: [] },
      {
        name: 'no policy engine',
        keys: { 'bedrock-agentcore:GatewayAuthorizerType': 'AWS_IAM' },
        deniedBy: ['RequireGatewayPolicyEngine', 'RequireGatewayPolicyEngineMode'],
      },
      {
        name: 'LOG_ONLY',
        keys: { ...enforce, 'bedrock-agentcore:PolicyEngineMode': 'LOG_ONLY', 'bedrock-agentcore:GatewayAuthorizerType': 'AWS_IAM' },
        deniedBy: ['RequireGatewayPolicyEngineMode'],
      },
      {
        name: 'LOG_ONLY where the dev variant allows it',
        keys: { ...enforce, 'bedrock-agentcore:PolicyEngineMode': 'LOG_ONLY', 'bedrock-agentcore:GatewayAuthorizerType': 'AWS_IAM' },
        modes: ['ENFORCE', 'LOG_ONLY'],
        deniedBy: [],
      },
      { name: 'authorizer NONE', keys: { ...enforce, 'bedrock-agentcore:GatewayAuthorizerType': 'NONE' }, deniedBy: ['RequireGatewayAuthorizer'] },
      { name: 'authorizer key missing', keys: enforce, deniedBy: ['RequireGatewayAuthorizer'] },
      {
        name: 'JWT + approved issuer',
        keys: { ...enforce, 'bedrock-agentcore:GatewayAuthorizerType': 'CUSTOM_JWT', 'bedrock-agentcore:DiscoveryUrl': APPROVED_DISCOVERY_URL },
        deniedBy: [],
      },
      {
        name: 'JWT + other issuer',
        keys: { ...enforce, 'bedrock-agentcore:GatewayAuthorizerType': 'CUSTOM_JWT', 'bedrock-agentcore:DiscoveryUrl': UNAPPROVED_DISCOVERY_URL },
        deniedBy: ['RequireApprovedJwtIssuer'],
      },
      {
        name: 'JWT without a discovery URL',
        keys: { ...enforce, 'bedrock-agentcore:GatewayAuthorizerType': 'CUSTOM_JWT' },
        deniedBy: ['RequireApprovedJwtIssuer'],
      },
      { name: 'platform principal without a policy engine', keys: {}, principal: platformRole, deniedBy: [] },
    ];

    test('the drafts are a valid SCP within the size limit', async () => {
      const findings: ValidatePolicyFinding[] = [];
      const policyDocument = JSON.stringify({
        Version: '2012-10-17',
        Statement: [...gatewayGuardrailStatements(['ENFORCE'], [APPROVED_DISCOVERY_URL]), ...runtimeNetworkStatements()],
      });
      assert.ok(policyDocument.length <= SCP_MAX_CHARS, `${policyDocument.length} characters`);
      for await (const page of paginateValidatePolicy(
        { client: new AccessAnalyzerClient({ region }) },
        { policyDocument, policyType: 'SERVICE_CONTROL_POLICY' },
      )) {
        findings.push(...(page.findings ?? []));
      }
      assert.deepEqual(
        findings.filter((f) => f.findingType === 'ERROR' || f.findingType === 'SECURITY_WARNING').map((f) => f.issueCode),
        [],
      );
    });

    for (const c of cases) {
      test(`${c.name} -> ${c.deniedBy.join(', ') || 'allowed'}`, async () => {
        const contextEntries = [
          key('aws:PrincipalArn', c.principal ?? teamRole),
          ...Object.entries(c.keys).map(([name, value]) => key(name, value)),
        ];
        for (const action of ['bedrock-agentcore:CreateGateway', 'bedrock-agentcore:UpdateGateway']) {
          const deniedBy: string[] = [];
          for (const statement of gatewayGuardrailStatements(c.modes ?? ['ENFORCE'], [APPROVED_DISCOVERY_URL])) {
            const { EvaluationResults } = await iam.send(
              new SimulateCustomPolicyCommand({
                PolicyInputList: [JSON.stringify(ALLOW_ALL), JSON.stringify({ Version: '2012-10-17', Statement: [statement] })],
                ActionNames: [action],
                ResourceArns: ['*'],
                ContextEntries: contextEntries,
              }),
            );
            if (EvaluationResults![0].EvalDecision === 'explicitDeny') deniedBy.push(statement.Sid);
          }
          assert.deepEqual(deniedBy, c.deniedBy, action);
        }
      });
    }
  });
});
