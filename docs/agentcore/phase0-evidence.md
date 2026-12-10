# AgentCore Phase 0 evidence (team-a-dev, us-east-1)

Results of the feasibility probes for [agentcore-enablement-plan-sandbox.md](../../agentcore-enablement-plan-sandbox.md):
IAM-only (Phase 0a) recorded 2026-11-17/18, Cognito identity (Phase 0b) recorded 2026-11-20, P3 invocation chain and
requirement mapping recorded 2026-11-20.

## Baseline

| Item | Value |
| --- | --- |
| Reviewed commit | `af2345d`; Phase 0 work committed through `510e072` |
| Other changes since review | team-a-dev budget $10 -> $40; `AGENTS.md`; workforce moved from Asgardeo to the Identity Center directory ([identity-center-users.md](../identity-center-users.md)) |
| CDK | `aws-cdk-lib` 2.276.0 (`aws-bedrockagentcore` L1 + L2), CLI 2.1148.1 |
| Added devDependencies | `@aws-sdk/client-bedrock-agentcore` and `-control` 3.1171.0, `@smithy/signature-v4` 5.7.5, `@smithy/hash-node` 4.5.2 |
| Runtime | ZIP, Python 3.13, arm64, `bedrock-agentcore` 1.26.0 ([requirements.txt](../../test/agentcore-probe/agent/requirements.txt)) |
| Model | `us.amazon.nova-lite-v1:0` (cross-Region inference profile) |
| Probe stack | `agentcore-probe` in team-a-dev, deployed directly as Deployer; kept until Phase 1 replaces it |

## Probes

| Command | Test | Result |
| --- | --- | --- |
| `npm run verify:agentcore:probe` | [probe.test.ts](../../test/agentcore-probe/probe.test.ts) | 14/14 |
| `npm run verify:agentcore:pilot` | [condition-keys.test.ts](../../test/agentcore-probe/condition-keys.test.ts) | 25/25 |
| `npm run verify:agentcore:guardrails` | [guardrails.test.ts](../../test/agentcore-probe/guardrails.test.ts) | 12/12 |
| `npm run verify:agentcore:identity` | [identity.test.ts](../../test/agentcore-probe/identity.test.ts) | 14/14 |
| `npm run verify:agentcore:invocation` | [invocation.test.ts](../../test/agentcore-probe/invocation.test.ts) | 3/3 |

All five need the probe stack ([app.ts](../../test/agentcore-probe/app.ts)) and `lz-admin` SSO credentials. The
guardrail and pilot tests create temporary resources (`guardrail_probe_*` policies, `agentcore-pilot-*` gateways) and
delete them; the identity test creates and deletes synthetic Cognito users. None are part of `verify:all`. The probe
stack and its code were removed in Pass 1 (last in commit `c635c9d`); the starters and `verify:agentcore:e2e`
replace them, and the SCP drafts became `lz-agentcore-guardrails`.

Topology: HTTP ingress gateway (AWS_IAM, policy engine ENFORCE) -> Runtime (VPC mode, isolated subnet, 1 AZ) -> MCP
tools gateway (AWS_IAM, policy engine ENFORCE) -> Lambda (`get_inventory`, `delete_item`). P3 adds an SNS topic and a
trigger Lambda in front of the ingress gateway.

## Findings

### Runtime, gateways, Cedar

| Question | Result |
| --- | --- |
| ZIP Python Runtime + Gateway Runtime target with CDK | Works. L2 `Runtime` and L2 `Gateway` for both gateways; the HTTP ingress gateway is the L2 with `protocolType`/`protocolConfiguration` unset on its `CfnGateway` (the L2 always renders MCP). The Runtime target stays L1 `CfnGatewayTarget`: the L2 `GatewayTarget` only models MCP target kinds. Gateway logs use the L2 helper `configureLoggingDelivery`. |
| Cedar principal for IAM callers | `AgentCore::IamEntity` with `principal.id == "arn:aws:sts::<account>:assumed-role/<role-name>"` (no session name). |
| Cedar default | No matching permit -> JSON-RPC error `-32002` "No policy applies to the request (denied by default)", including for an account administrator. `tools/list` hides denied tools. |
| Schema validation | After Cedar: a permitted call with wrong argument types returns `isError` with a `ValidationException`. |
| Unsigned request | 401. |
| Direct Runtime invocation | Denied by the Runtime resource policy (only the ingress gateway role allowed), despite an identity grant. |
| Direct Lambda invocation | The tool Lambda has no resource policy; only the tools gateway role has an identity grant (from the L2 Lambda target). A caller without a grant is denied. A principal with `lambda:InvokeFunction` on it, such as an account administrator, can still call it directly and bypass Cedar (probe `GAP` test): team responsibility, flagged by the Phase 1 AWS Config check. See [Event invocation (P3)](#event-invocation-p3). |
| Ingress gateway without a policy engine | Would be denied by the proposed SCP; the probe ingress now has its own engine with an `ingress_callers` permit. |
| Streaming via ingress (no output guardrail) | Incremental: chunks at 4.0/5.0/6.0/7.0 s, `text/event-stream`. |
| Egress | No internet from the isolated subnet (request times out); Bedrock, Logs, gateway and S3 via endpoints. |
| Model path | Ingress -> Runtime -> Nova Lite -> tools gateway -> Lambda works (about 5-11 s warm). Model quota was 0 in 0a.1; now available in team-a-dev. |
| Cold path | First ingress call after a Runtime redeploy took about 120 s. |
| Logs | Vended gateway logs carry `body.policy` with `decision`, `reason`, `determiningPolicies`, `principal.entityId`. |

### Gateway condition keys (proposed SCP `lz-agentcore-guardrails`)

Draft statements are in [gateway-guardrails.ts](../../test/agentcore-probe/gateway-guardrails.ts), tested as an
identity policy on a pilot role and offline with `SimulateCustomPolicy`.

- Keys are populated on both `CreateGateway` and `UpdateGateway`.
- Denied: no policy engine, `LOG_ONLY` engine, authorizer `NONE`, and a JWT authorizer with an unapproved discovery URL.
- Allowed: IAM authorizer with an ENFORCE engine, and a JWT authorizer with the approved discovery URL.
- `CreateGateway` creates a workload identity with the caller's credentials. The caller needs
  `bedrock-agentcore:CreateWorkloadIdentity` (plus Get/Update/Delete) on `workload-identity-directory/default*`.
- One policy engine can be attached to several gateways.

### Runtime network (AC-06)

Same pilot role and method; the draft is `runtimeNetworkStatements` in
[gateway-guardrails.ts](../../test/agentcore-probe/gateway-guardrails.ts): one `Null` statement that requires VPC mode.

- `bedrock-agentcore:subnets` and `securityGroups` are populated on `CreateAgentRuntime` and `UpdateAgentRuntime`.
  Denied: `PUBLIC` mode and no network configuration (key missing). VPC mode with any subnet and security group is not
  denied; which subnets and egress a Runtime uses is an AWS Config check ([Decisions](#decisions)).
- Authorization runs before existence checks: `UpdateAgentRuntime` to `PUBLIC` with an unknown Runtime ID returns the
  explicit deny.
- `networkConfiguration` is optional on `UpdateAgentRuntime`. With the `Null` statement every update must restate the
  VPC configuration.
- Access Analyzer accepts the gateway and Runtime drafts combined as an SCP (no errors or security warnings), at
  2,065 characters minified: one SCP within the 5,120-character limit.

### Event invocation (P3)

| Question | Result |
| --- | --- |
| SNS -> trigger Lambda -> ingress gateway -> Runtime -> tools gateway -> Lambda | Works. The trigger SigV4-signs `POST /<target>/invocations` with its own role, and the ingress Cedar policy permits that role. Result logged by the trigger after about 12.7-16.6 s warm. |
| Trigger resource policy | One statement: `sns.amazonaws.com` with the topic as `AWS:SourceArn`. |
| Tool Lambda grants | No resource policy. A caller without an identity grant gets `AccessDeniedException` on the tool and trigger Lambdas. |
| Result store | The probe uses the trigger log. Phase 3 needs the status store, DLQ and idempotency from section 9. |

### Guardrails in AgentCore Policy

| Question | Result |
| --- | --- |
| CDK | Guardrail statements are only accepted in `definition.policy`; `definition.cedar` (what the L2 `Policy` emits) fails with "unexpected token `guardrails`". Use the L2 `Policy` and set `definition` to `{ policy: { statement } }` on its `CfnPolicy`. |
| Per-policy log-only | `enforcementMode: LOG_ONLY` on the `CfnPolicy` (the L2 has no enforcement mode) deploys and logs a decision without blocking. |
| Validation | `FAIL_ON_ANY_FINDINGS` accepts guardrail forbids, with or without a permit for the action (contrary to the docs). |
| Gateway role | Needs `bedrock:InvokeGuardrailChecks` on `*`. |
| Several actions in one policy | `action in [...]` is accepted. |
| Authoring errors | Output path in a forbid: synchronous `ValidationException`. SensitiveInformation without an aggregation: synchronous `ValidationException`. Undeclared field path: asynchronous `CREATE_FAILED` "not present in the context of action". |
| MCP input | `context.input.<argument>` works. JSONPath is rooted at the tool arguments (`$.item`, `$.*`, `$..*`). |
| MCP output | `context.output.*` is undeclared without an output schema. JSONPath resolves against the JSON-RPC response (`$.result.content[*].text`, `$..*`, and also `$.item`). |
| Runtime target | Declares no `context.input`/`context.output` fields; use JSONPath (`$.prompt`, `$.completion`, `$.*`). |
| Unresolved JSONPath | Fails closed: input "could not be evaluated - missing an attribute", output "missing field(s) required for guardrail evaluation". |
| Enforcement | A forbid blocks the request (403 / `-32002`, backend not called). `suppressOutput` withholds the whole response (403); it does not redact. |
| Streaming with an output guardrail | The stream is buffered and replaced by one 403 at the end; SSE events without the path fail closed. Do not advertise streaming for agents with output guardrails. |
| Propagation | Enforced 0.5-3 s after a policy becomes `ACTIVE`; traffic clean about 0.6-3 s after deletion. |

### User identity (Phase 0b)

Topology: Cognito user pool (Essentials, no hosted domain) with resource servers `agentcore-probe-agents` and
`agentcore-probe-tools`. Users sign in with the user client and call the users gateway (JWT: user client, agents
scope). Its REQUEST interceptor exchanges the token for a tools-audience one and passes it to the Runtime in a header.
The agent forwards it to the user-tools gateway (JWT: tools audience, exchange client, tools scope) -> records Lambda.

| Question | Result |
| --- | --- |
| Scopes at sign-in | Password sign-in tokens carry only `aws.cognito.signin.user.admin`. A pre-token-generation V2 trigger adds the resource-server scopes for members of `probe-users`; non-members get none. |
| User-client access token | No `aud` claim; the gateway's `allowedClients` matches `client_id` instead. Claims: `acr amr auth_time client_id cognito:groups event_id exp iat iss jti origin_jti scope sub token_use username`. |
| Token exchange (`GetDerivedToken`) | Same `sub`; `aud` is the requested resource server, `client_id` the exchange client, `scope` narrowed to the requested one. No `act` claim. Requesting a scope the subject token lacks fails (`InvalidParameterException`). |
| What gates exchange | Only the exchange client's secret. IAM is not checked: a role without any `cognito-idp` permission exchanges with the secret; signed or unsigned calls without it fail (`NotAuthorizedException`). A client without `ALLOW_TOKEN_EXCHANGE_IMPERSONATION` cannot exchange. The probe keeps the secret in Secrets Manager, readable only by the interceptor. |
| CDK | L2 `UserPool`/`UserPoolClient`; the L2 `AuthFlow` has no token-exchange flow, so `explicitAuthFlows` is set on the `CfnUserPoolClient` (cfn-lint W3030 is a stale-schema warning). `GatewayAuthorizer.usingCognito`. The Lambda runtime SDK lacks `GetDerivedToken`; the interceptor bundles the SDK. |
| Gateway rejections | Missing token 401. Altered, unscoped, ID, wrong-audience and expired tokens: 403 `insufficient_scope`. SigV4 at a JWT gateway: 401. |
| REQUEST interceptor on an HTTP gateway | Creating a Cedar policy lists the dynamic Runtime target's tools over MCP through the interceptor (`event.mcp`, not `event.http`). The interceptor must pass `initialize`/`tools/list` through, or policy creation fails. |
| Isolation | Each user gets only their own records. Client-supplied user-token and user headers are overridden; tool arguments and prompts naming another user return only the caller's records. The agent receives the exchanged-token header, not the caller's bearer token. |

## Requirement mapping

Where each baseline requirement (plan section 4) is enforced, strongest layer first: SCP native keys (live-tested with
the pilot role), AWS Config organization rules run on demand by the admin (Phase 1, not built yet), construct defaults,
and team responsibility. No AgentCore resource is Service Catalog-only for now.

| ID | SCP native key | AWS Config check (Phase 1, manual) | Construct default | Team responsibility | Evidence |
| --- | --- | --- | --- | --- | --- |
| AC-01 | `GatewayAuthorizerType` in `AWS_IAM`/`CUSTOM_JWT` (missing denied); `DiscoveryUrl` approved for `CUSTOM_JWT` only | `CUSTOM_JWT` gateway without allowed clients or audience | Cognito authorizer with allowed clients and scopes; Cedar permits naming the IAM callers | User pool configuration (pre-token trigger, scopes); which callers the permits name | pilot: live Create/UpdateGateway; identity: gateway rejections |
| AC-02 | `PolicyEngineArn` required; `PolicyEngineMode` `ENFORCE` (dev variant also `LOG_ONLY`) | Policy with `enforcementMode` `LOG_ONLY` outside dev | Engine attached in `ENFORCE`; baseline `forbid` rules | Policy content; teams can change or delete their own policies (no key covers policy content) | pilot: live gateway cases; guardrails |
| AC-03 | None (`RuntimeAuthorizerType` exists, not piloted: P1-P3 call Runtimes through a gateway with IAM) | Runtime without a gateway-only resource policy; tool Lambda behind a gateway target with a resource-policy statement or invocable by roles other than the gateway role | Runtime resource policy allows only the front-door gateway roles; tool Lambdas granted only to the gateway role, no resource policy; trigger invocable only by its topic | Not granting other invokers; administrator roles can still invoke tool Lambdas directly | probe: direct Runtime, `GAP`; invocation: trigger policy, tool Lambda grants |
| AC-04 | None specific to AgentCore; `iam:PassRole` scoping and the `lz-workload-boundary` boundary as today | None | Separate Runtime, gateway, tool and interceptor roles; exchange secret readable only by the interceptor | Grants added outside the constructs | identity: token exchange |
| AC-05 | The AC-01, AC-02 and AC-06 keys apply to every gateway and Runtime write, including team CloudFormation; existing landing-zone protections; Config recorder and evaluator role protected (Phase 1) | The checks in this table detect weakening after the fact | Secure defaults | Everything without a key or a check. A resource too critical for teams would be denied to Deployer and CloudFormation by SCP and provided through Service Catalog; none for now | pilot |
| AC-06 | `bedrock-agentcore:subnets` required on Create/UpdateAgentRuntime (VPC mode) | Runtime subnet with a route to an internet or NAT gateway | Network construct: isolated subnets and endpoints, no internet egress (simulated central egress) | Subnet and security group choice. VPC-attached Runtime is not private ingress. Gateway target network keys (`PrivateEndpointType`, `ResourceConfigurationIdentifier`) exist but are not piloted; no VPC targets in Phase 1 | pilot: AC-06; probe: egress |
| AC-07 | None | None | Target schemas; Cedar default deny; interceptor overwrites client-supplied security fields | User context derived from the token in tools; discovery filtering is cosmetic | identity: isolation; probe: schema validation, Cedar default |
| AC-08 | None | None | Guardrail policies in the gateway's engine | No output guardrails on streaming paths; `suppressOutput` withholds rather than redacts | guardrails |
| AC-09 | None | None | Log delivery (`configureLoggingDelivery`), short retention; organization CloudTrail | Token and payload redaction in application code | probe: logs; guardrails: policy decision logs |
| AC-10 | None | None | Runtime lifecycle defaults; team budgets | Budgets are alerts, not limits; P3 DLQ, idempotency and replay in Phase 3 | cost-alerts stack; Phase 3 |
| AC-11 | None | None | Catalog product version snapshots (`product-stack-snapshots/`) | Pinned application dependencies (`requirements.txt`, lockfile) | unit tests (snapshots) |

## Decisions

Recorded 2026-11-20 for Phase 1. Platform scope stays minimal until the account quota increase allows more accounts.

| Choice | Decision |
| --- | --- |
| Network/egress | One VPC per team account (dev, stg, prd, tooling), created by the platform StackSet `lz-<team>-network`: isolated subnets in use1-az1, the free S3 gateway endpoint, no internet or NAT gateway, IDs in `/lz/network/*`. Teams can't create or change VPCs (`lz-network-guardrails`); interface endpoints come only from the `lz-vpc-endpoints` catalog product. Default VPCs deleted. |
| Frontend callback hosting | Private S3 bucket behind CloudFront (origin access control) on the default `*.cloudfront.net` HTTPS domain, which Cognito callbacks require. Within the CloudFront and S3 free tiers for the sandbox. |
| Log retention/encryption | Short retention (days, as in the PoC config) with AWS-managed encryption. A customer-managed KMS key only where a service requires one. |
| Model allowlist | Amazon Nova Lite (`us.amazon.nova-lite-v1:0`); model calls guarded by the organization Bedrock policy. |
| Package distribution | npm workspace package in this repository in Phase 1; CodeArtifact in tooling in Phase 2. |
| Publishing identity | PlatformAdmin, locally. A dedicated release role and pipeline come with the additional accounts. |
| Governance model | SCP wherever a native key exists; AWS Config where it doesn't; constructs make the compliant path the default; a resource too critical for teams to create is removed from Deployer and CloudFormation permissions and provided through Service Catalog; the rest is team responsibility. |
| Service Catalog-only AgentCore resources | None for now. |
| Detective checks | Organization AWS Config rules (Guard where the configuration item carries the fields, custom Lambda otherwise) deployed from the management account and run on demand by the admin (`lz-admin`, through `OrganizationAccountAccessRole`). Member accounts get a recorder limited to the AgentCore types the rules evaluate, recording continuously (cheaper per item than daily, and on-demand scans see current state), delivering to `lz-config-<management account>-<region>` in management (not lz-logs; see [account prerequisites](#phase-1-account-prerequisites-2026-12-02)). See [the spike](#phase-1-aws-config-spike-team-a-dev-2026-12-02). |
| Runtime network | SCP requires VPC mode; AWS Config checks the subnets and their egress. |
| Tool Lambdas | The construct grants invoke only to the gateway role; AWS Config flags other invokers; otherwise team responsibility. |
| Rejected | Tag-based locks (`lz-agentcore-protected`, `lz-agentcore-invoker`) and a platform release path for AgentCore resources, piloted 2026-11-20. |

## Pricing (us-east-1, AWS Price List API, 2026-11-18)

| Item | Price |
| --- | --- |
| Gateway API invocations | $0.005 per 1,000 |
| Gateway search API | $0.025 per 1,000 |
| Gateway tool indexing | $0.0002 per tool-month |
| Gateway VPC target data | $0.006 per GB |
| Policy authorization | $0.025 per 1,000 requests |
| Policy natural-language generation | $130 per 1M input tokens |
| Runtime (consumption) | $0.0895 per vCPU-hour, $0.00945 per GB-hour (v2 SKUs: $0.1276, $0.0169) |
| Guardrail checks in Policy | per text unit: ContentFilter $0.00007, PromptAttack $0.00008, SensitiveInformation $0.0001 |
| Bedrock Guardrails (standalone, for comparison) | per 1,000 text units: content/topic $0.15, sensitive information $0.10 |

The probe stack's fixed cost is the three interface endpoints (Logs, Bedrock Runtime, AgentCore gateway) in one AZ:
about $22/month. Everything else is per request.

## Phase 1 AWS Config spike (team-a-dev, 2026-12-02)

`test/config-spike/app.ts`: an account-level recorder for the four AgentCore types, a custom Lambda rule that logs its
events, two Guard rules (AC-01, AC-02), and an optional management stack with one Guard organization rule
(`ExcludedAccounts` = every account except team-a-dev).

| Question | Result |
| --- | --- |
| Recordable types | Runtime, Gateway, GatewayTarget and Policy are recorded: 15 items (1 Runtime, 5 gateways, 4 targets, 5 policies). Discovery of the existing resources took 20 minutes after the recorder started. `get-discovered-resource-counts` still returned 0 for these types; `list-discovered-resources` and `select-resource-config` list them. |
| Item IDs | Runtime: runtime ID. Gateway: gateway ID. GatewayTarget: `<gatewayId>\|<targetId>`, `arn` null. Policy: the policy ARN. `relationships` is empty for all four. |
| Item fields | Runtime: `NetworkConfiguration.NetworkMode` and `NetworkModeConfig.{Subnets,SecurityGroups}`, `RoleArn`, `RequestHeaderConfiguration`; no resource policy. Gateway: `AuthorizerType`, `AuthorizerConfiguration.CustomJWTAuthorizer.{DiscoveryUrl,AllowedAudience,AllowedClients,AllowedScopes}`, `PolicyEngineConfiguration.{Arn,Mode}`, `InterceptorConfigurations`, `RoleArn`. GatewayTarget: `TargetConfiguration.Mcp.Lambda.LambdaArn`, `GatewayArn`, `CredentialProviderConfigurations`. Policy: `EnforcementMode`, `Definition.Cedar.Statement`, `PolicyEngineId`. |
| Rule type per check | Guard (the item has the fields; no Lambda, no member role): AC-01 `CUSTOM_JWT` gateway without allowed clients or audience; AC-02 `LOG_ONLY` policy. Both returned the expected results: AC-01 COMPLIANT for the two JWT gateways; AC-02 NON_COMPLIANT for `inventory_guardrail` only. Resources a Guard `when` clause skips get no result. Custom Lambda (needs other APIs): AC-03 Runtime resource policy, AC-03 tool Lambda invokers, AC-06 subnet routes. |
| Change-triggered Lambda rule | Works: one `ConfigurationItemChangeNotification` per resource. The daily-recorder question is moot: recording is continuous. |
| Organization rule | Deployed from management in 1.5 minutes, only to team-a-dev, as `OrgConfigRule-config-spike-org-ac02-<suffix>` (created by `config-multiaccountsetup.amazonaws.com`); first results 20 seconds later, matching the account-level rule. `PutOrganizationConfigRule` enabled trusted access for `config-multiaccountsetup.amazonaws.com` and created `AWSServiceRoleForConfigMultiAccountSetup` in management. A custom Lambda organization rule (management Lambda, member role) was not exercised; box 3 proves it. |
| On-demand evaluation | `StartConfigRulesEvaluation` from the member account (`OrganizationAccountAccessRole`) works on the `OrgConfigRule-*` rule; Deployer is denied (no identity-based permission). All 27 results of the four rules were re-recorded within 40 seconds; the Lambda rule got one change notification per resource plus one scheduled notification. Evaluation uses the last recorded item; it does not re-record. |
| Service-linked role | Recorder `RoleArn` `arn:aws:iam::<account>:role/aws-service-role/config.amazonaws.com/AWSServiceRoleForConfig`. `AWSConfigServiceRolePolicy` already includes the AgentCore Get and List actions. |
| Delivery | One bucket-policy statement for the organization works: `config.amazonaws.com` with `aws:SourceOrgID`, `PutObject` on `config/AWSLogs/*/Config/*` with `bucket-owner-full-control`. The writability check and a snapshot (4 KB for 15 items) arrived under the `config/` prefix. Tested same-account, in a bucket without Object Lock; cross-account is proven in [account prerequisites](#phase-1-account-prerequisites-2026-12-02). |
| Cost | Items $0.003 each (15 at first discovery, then one per change); evaluations $0.001 each. A scan here is under 20 evaluations: about $0.02. Daily recording is $0.012 per item and leaves scans up to 24 hours stale. |

Deploy lessons for the baseline:

- The `AWS::IAM::ServiceLinkedRole` must be complete before the recorder: in one stack, CloudFormation started the recorder
  during the role's consistency check, retried its create into `AlreadyExists`, and the rollback failed.
- The recorder's create waits for a delivery channel, so the channel must not depend on the recorder (that deadlocked
  for 9 minutes), and rules must depend on both.
- Guard rule debug logging creates `/aws/config/config-rule/<rule>/<id>` log groups that never expire and aren't
  deleted with the stack. Leave it off.

## Phase 1 account prerequisites (2026-12-02)

`lz-agentcore-baseline` (management): the bucket `lz-config-537184156408-us-east-1` and two service-managed StackSets on
the team-a dev, stg and prd OUs. `lz-agentcore-config-role` creates `AWSServiceRoleForConfig`; `lz-agentcore-baseline`
(`AutoDeployment.DependsOn` the first) creates `lz-recorder`, `lz-delivery` and `lz-config-evaluator`.
`lz-organization-services` adds trusted access for `config-multiaccountsetup.amazonaws.com`.

| Check | Result |
| --- | --- |
| StackSets | Role StackSet CREATE succeeded 20:42:09–20:42:56, baseline 20:43:17–20:43:54; all six instances SUCCEEDED. |
| Recorder (dev, stg, prd) | `lz-recorder`, service-linked role, `INCLUSION_BY_RESOURCE_TYPES` for the four AgentCore types, no global types, CONTINUOUS; recording `true`, last status SUCCESS. |
| Delivery (dev, stg, prd) | `lz-delivery` to `lz-config-537184156408-us-east-1`. `ConfigWritabilityCheckFile` arrived from all three accounts at 20:43:53 under `AWSLogs/<account>/Config/`: the cross-account write works with one `config.amazonaws.com` + `aws:SourceOrgID` statement. |
| Evaluator role (dev, stg, prd) | `lz-config-evaluator` trusts `537184156408:root` only with `aws:PrincipalArn` = `role/lz-config-evaluator-function`. |

- The first deploy delivered to lz-logs and failed: `AWS::Config::DeliveryChannel` NotStabilized ("Exceeded attempts to
  wait") in all three accounts. A temporary team-a-dev bucket with the same Object Lock default retention failed the same
  way and worked once the default retention was removed: Config's `PutObject` lacks the Content-MD5 or checksum that
  default retention requires. Config history therefore goes to its own bucket without Object Lock, expiring with the
  log retention; members can't reach it, and lz-logs keeps its retention for CloudTrail.
- The failed stack rolled back cleanly (StackSets deleted); with termination protection it must be disabled before the
  stack can be deleted and recreated.

## Phase 1 organization Config rules (2026-12-02)

`lz-agentcore-compliance` (management): five organization rules, the evaluator Lambda (role
`lz-config-evaluator-function`) and a `config.amazonaws.com` invoke permission per enabled account.
`lz-agentcore-baseline` adds `bedrock-agentcore:ListGateways` to `lz-config-evaluator`.

| Check | Result |
| --- | --- |
| Rollout | All five `CREATE_SUCCESSFUL`. AC-01, both AC-03 rules and AC-06 are in dev, stg and prd; AC-02 only in stg and prd. Management and tooling are excluded. |
| Management Lambda, member role | Config in team-a-dev invoked the management evaluator, which assumed `lz-config-evaluator` and recorded results in the member: AC-06 COMPLIANT (no internet or NAT route from the probe's isolated subnet); AC-03 Runtime COMPLIANT (only the ingress and users gateway roles may invoke); AC-03 tools COMPLIANT for InventoryTool and RecordsTool, with `AWSReservedSSO_DevPowerUser` in the admin note, and NOT_APPLICABLE for the two Runtime targets. |
| Scan | `npm run scan:agentcore` exit 0 (2026-12-04): dev AC-01 2, AC-03 Runtime 1, AC-03 tools 2, AC-06 1 compliant, none non-compliant; stg and prd have no AgentCore resources. |

- IAM throttled `SimulatePrincipalPolicy` ("Rate exceeded" after 3 attempts) when two targets ran 5 parallel simulations
  each. Serial calls with adaptive retries fixed it. A tool check costs about 1 s per role: 26 roles took 26 s, or 52 s
  with two targets at once, within the 2-minute timeout.
- Config doesn't store NOT_APPLICABLE results, and `LastSuccessfulEvaluationTime` moves with each result. The scan
  treats a rule as done at its first result after the start, so a Lambda rule's counts can lag one run.
- Not shown live: a NON_COMPLIANT finding (the probe complies; the checks are unit-tested in
  `test/unit/agentcore-evaluator.test.ts`) and AC-02 (dev is excluded; the spike showed its Guard text flags
  `inventory_guardrail`). Deliberately non-compliant fixtures are a later box.
- A Runtime without a resource policy, such as one using only JWT inbound auth, is NON_COMPLIANT under AC-03.

## Pass 1 (2026-12-04)

`@lz/agentcore-constructs`: `accountVpc()` (imports the account VPC from `/lz/network/*`), `AgentGateway`
(policy engine always ENFORCE, `permitRoles`/`permitScope`, Lambda and Runtime targets, week-long logs) and
`AgentRuntime` (VPC mode on the account VPC, gateway-only resource policy built from `allowGateway`). Starters
`governed-mcp`, `user-context-agent` and `event-driven-agent` deployed to team-a-dev as Deployer.

Account network: `lz-team-a-network` created one VPC in dev, stg, prd and tooling; the 68 default VPCs were deleted by
hand. Deployer provisioned `lz-vpc-endpoints` (Bedrock Runtime, AgentCore Gateway) in dev from `lz-account-services`.
`npm run verify:agentcore:e2e` passed 11/11 on the account VPC, including the `lz-network-guardrails` check: a stack
with a VPC, run as the CDK execution role, fails with an SCP deny.

- AgentCore policy names are unique in the account, not per engine: the construct prefixes them with the gateway name.
- The first call to a new VPC Runtime took about 2 minutes; later calls take seconds.
- AgentCore Runtime ENIs (`agentic_ai`, attachment `ela-attach`, owned by AWS) can't be detached from the account, and
  stayed attached over an hour after the Runtime was deleted. Moving the starters off their own VPCs left two VPCs that
  wait on AWS; with one platform VPC this can't recur.
- Runtime log groups got streams but no events, with and without a Logs endpoint; the endpoint isn't the cause (Pass 2
  telemetry). `lz-vpc-endpoints` keeps Logs optional and off.
- Starters still lack the `cdk init` feature flags and their own `package.json`; both come with catalog packaging.

Controls: `lz-agentcore-guardrails` (stg, prd: policy engines ENFORCE) and `lz-agentcore-guardrails-dev` (dev:
ENFORCE or LOG_ONLY) on the enabled OUs, from the Phase 0 drafts: gateway authorizer IAM or CUSTOM_JWT, JWT discovery
URL a Cognito pool in the home Region, an attached policy engine, Runtimes in VPC mode, and no stopping or changing the
Config recorder or delivery channel. `lz-config-*` joined the protected role patterns (SCP, boundary, evaluator).
Access Analyzer: no findings. `verify:agentcore:e2e` 12/12: a Runtime in PUBLIC mode, run as the CDK execution role,
fails with an SCP deny, and `governed-mcp` deploys from scratch under the SCP. Simulation of the issuer statement: P2's
pool allowed; another issuer and another Region's pool denied. Teams may use their own Cognito pools; pinning to
platform-provided pools is Pass 2.

- A Runtime stack's security group can't be deleted until AWS releases the Runtime's ENI (over an hour), so deleting
  a Runtime stack stalls in cleanup. Pass 2: a platform-provided Runtime security group in the account network.

Catalog (2026-12-07): `@lz/agentcore-constructs` compiled and packed into each starter's `vendor/` with standalone
`package.json`, lockfile and CDK flags; deterministic seed ZIPs and `manifest.json` under `starters/releases/v1/` and
`v2/` (`npm run build:starters`), stored in `lz-catalog-seeds-537184156408-us-east-1`. `lz-repository` v2 and
`lz-pipeline` v2 moved to L2s (`Repository`, `LogGroup`, `Role`, `PipelineProject`, `Rule`, typed `CfnPipeline` for
conditional stages; logical IDs and `v1` snapshots preserved). `lz-agentcore-starter` v1/v2 seeds a retained CodeCommit
repository on initial creation and wires the `Package` ZIP stage (`agent/_bundle` + SHA-256 manifest) into Dev/Stg/Prd
(`v2` adds `bundling: { bundleAwsSDK: true }` to `event-driven-agent`'s trigger Lambda because CDK flag
`sdkV3ExcludeSmithyPackages` omits `@smithy/*`). Deployed to management and tooling (`verify:phase8` 14/14).

Promotion and e2e (2026-12-07): Deployer provisioned `governed-mcp`, `user-context-agent` and `event-driven-agent` from
`lz-agentcore-starter` in `team-a-tooling`. All three ran `Source -> Package -> Dev`; `governed-mcp` promoted through
manual approvals to `team-a-stg` and `team-a-prd`. `team-a-stg` and `team-a-prd` have AWS's new-account `0.0` limit on
`Total Agents per Account` (`L-F4575653`), `Endpoints per Agent` (`L-9B442722`) and `Versions per Agent` (`L-61A3A6D8`)
(`team-a-dev` has `100 / 3 / 1000`), so Runtime deploys are proven in `team-a-dev` and quota-free `governed-mcp` in
`team-a-prd`. `verify:agentcore:e2e` passed 14/14: VPC and PUBLIC-Runtime SCP denies, `scan:agentcore` flagging and
clearing a non-compliant tool resource policy, P1–P3 happy paths and direct/unpermitted denials in `team-a-dev`, and P1
happy path + direct/unpermitted denials in `team-a-prd`. On initial product creation, CodePipeline can start `Package`
seconds before `PackageRoleDefaultPolicy` finishes creating (Pass 2: add `DependsOn` on build role policies).

**Rollout scope (2026-12-10):** Dev is the delivery and acceptance environment for AgentCore Runtime. Stg and Prd
Runtime deployments, verification, and quota increase requests are outside the rollout. The quota-free Gateway/MCP
promotion evidence above still applies.

## Pass 2 Harden (2026-12-07)

- **Shared Runtime security group:** `lz-team-a-network` adds `RuntimeSecurityGroup` (`/lz/network/runtime-security-group-id`),
  used by `AgentRuntime` so Runtimes never create stack-owned security groups. Migrating existing Runtimes off their old
  per-stack SGs took 3 CloudFormation cleanup retries (~55 min) because AgentCore retains immutable historical Runtime
  versions referencing the old SG (no `DeleteAgentRuntimeVersion` API); subsequent deploys on the shared SG finish in ~1.5 min.
- **P1/P2/P3 hardening & guardrails:** `AgentGateway.forbidPromptAttacks` (`PolicyValidationMode.IGNORE_ALL_FINDINGS`
  so Cedar's static analyzer accepts `principal` forbids on IAM gateways) blocks prompt-injection arguments in `dev` and
  `prd`. `RecordsTool` redacts propagated headers from logs; `TokenExchangeInterceptor` logs contain no tokens or
  passwords. `event-driven-agent` adds schema validation, DynamoDB status/idempotency store (`event-driven-agent-status`,
  7-day TTL, conditional reclaim of `FAILED` items), `retryAttempts: 1` and SQS DLQ (`event-driven-agent-dlq`).
- **Pipeline, catalog lifecycle & telemetry:** `lz-pipeline` v3 and `lz-agentcore-starter` v3–v5 add build-role
  `DependsOn`, mandatory platform `Package` validation (rejecting missing `permissionsBoundary`, team VPCs, non-VPC
  Runtimes, and unguarded Gateways; `Deployer` denied `codebuild:UpdateProject`), and `release-manifest.json` SHA-256
  verification in every deploy stage (`pre-deploy.test.ts` 16/16). Updating provisioned `lz-agentcore-starter` products
  preserves repository commits; terminating `lz-repository` v2 retains the repository. `lz-agentcore-security-changes`
  in enabled accounts forwards AgentCore/Config CloudTrail mutations via `lz-config-events-forwarder` to management's
  default bus -> `lz-alerts`. Operations, upgrade, DLQ replay, rollback, and retention procedures documented in
  `README.md`. Expanded `verify:agentcore:e2e` passed 20/20 across `team-a-dev`, `team-a-tooling`, and `team-a-prd`.

## Post-review catalog & CodeArtifact refinements (2026-12-08)

- **Shared CodeArtifact registry (`lz-package-registry`):** management hosts CodeArtifact domain `lz` and repository
  `packages` (AWS-managed KMS key, $0/month idle KMS cost; org-wide `aws:PrincipalOrgID` domain + repository policies).
  `Viewer` and `Deployer` permission sets (`lz-identity-center`) and pipeline CodeBuild roles (`lz-pipeline` v4) have
  read + `sts:GetServiceBearerToken` access. `@lz/agentcore-constructs@0.1.0` published via `npm run publish:constructs`;
  all `vendor/*.tgz` tarballs removed from starters in favor of `.npmrc` (`@lz:registry=...`).
- **Per-pattern catalog items & unbundled `lz-vpc-endpoint`:** replaced single `lz-agentcore-starter` with three
  independent catalog products (`lz-governed-mcp` v1, `lz-user-context-agent` v1, `lz-event-driven-agent` v1) and
  replaced bundled `lz-vpc-endpoints` with single-service `lz-vpc-endpoint` v1 (`Service` parameter in
  `lz-account-services`).
- **`stg`/`prd` cleanup & `dev`-scoped verification:** deleted workload stacks in `team-a-stg` and `team-a-prd` while
  AWS sub-account Runtime quotas (`L-F4575653`) remain `0.0`. Provisioned `vpce-bedrock-runtime` and
  `vpce-agentcore-gateway` in `team-a-dev` and `governed-mcp`, `user-context-agent`, `event-driven-agent` in
  `team-a-tooling` (`Source -> Package -> Dev` succeeded against CodeArtifact). `verify:identity-center` (15/15),
  `verify:phase8` (14/14), and `verify:agentcore:e2e` (19/19) all pass.

## Wave 1 probe: CodeInterpreter/Browser VPC, Config recording & Bedrock model allowlist (2026-12-08)

- **Built-in SYSTEM tools (`aws.codeinterpreter.v1`, `aws.browser.v1`):** `ListCodeInterpreters(type=SYSTEM)` and
  `ListBrowsers(type=SYSTEM)` return AWS-owned non-VPC tools (`arn:aws:bedrock-agentcore:<region>:aws:code-interpreter/aws.codeinterpreter.v1`
  and `arn:aws:bedrock-agentcore:<region>:aws:browser/aws.browser.v1`). Enforcing VPC-only execution requires BOTH
  denying `CreateCodeInterpreter` / `CreateBrowser` when `bedrock-agentcore:subnets` is null AND denying session/stream
  actions (`StartCodeInterpreterSession`, `InvokeCodeInterpreter`, `StartBrowserSession`,
  `ConnectBrowserAutomationStream`, `UpdateBrowserStream`) on `arn:aws:bedrock-agentcore:*:aws:*`.
- **Live session-policy verification (`team-a-dev`):** `Null: { "bedrock-agentcore:subnets": "true" }` explicitly denies
  `CreateCodeInterpreter(PUBLIC)`, `CreateCodeInterpreter(SANDBOX)`, and `CreateBrowser(PUBLIC)` (no `Update*` API
  exists; network config is immutable). `CreateCodeInterpreter(VPC)` on `/lz/network/subnet-ids` +
  `RuntimeSecurityGroup` succeeds, reaches `READY` in ~10s, executes Python (`print(6 * 7)` -> `42` in 54ms), and
  deletes cleanly.
- **AWS Config recording:** `PutConfigurationRecorder` in `us-east-1` accepts `AWS::BedrockAgentCore::CodeInterpreterCustom`,
  `AWS::BedrockAgentCore::BrowserCustom`, and `AWS::BedrockAgentCore::Memory`; `AWSConfigServiceRolePolicy` already
  grants `GetCodeInterpreter`, `ListCodeInterpreters`, `GetBrowser`, `ListBrowsers`, `GetMemory`, and `ListMemories`.
- **Bedrock model allowlist SCP:** `Deny` on `bedrock:InvokeModel*` with `NotResource` for
  `arn:aws:bedrock:*:*:inference-profile/us.amazon.nova-lite-v1:0` and
  `arn:aws:bedrock:*::foundation-model/amazon.nova-lite-v1:0` allows `Converse(us.amazon.nova-lite-v1:0)` (`200`) and
  denies `Converse(us.amazon.nova-micro-v1:0)` (`403 AccessDeniedException`).
- **Wave 1 deployment & live e2e (`2026-12-08`):** deployed `lz-service-control-policies` (`RequireRuntimeVpc` extended
  to `CreateCodeInterpreter`/`CreateBrowser`, `DenyBuiltInNonVpcTools`, `AllowOnlyApprovedModels`, Access Analyzer 0
  findings at `3,521 / 5,120` chars), `lz-agentcore-baseline` (`CodeInterpreterCustom`, `BrowserCustom`, `Memory`
  recorded), `lz-agentcore-compliance` (`lz-agentcore-ac06-vpc-egress` + API Gateway REST check in
  `lz-agentcore-ac03-tool-invokers`), and `lz-service-catalog` (`v2` starter pipelines, provisioned in `team-a-tooling`).
  Published `@lz/agentcore-constructs@0.2.2` (`AgentMemory`, `memoryActorId`, `AgentCodeInterpreter`,
  `addApiGatewayTool`, `addOpenApiTool`, `addMcpServerTarget`) to CodeArtifact. API Gateway `RestApi` proxy methods
  exposed through `addApiGatewayTool` must declare `methodResponses` (so OpenAPI stage export includes `responses`) and
  must not duplicate schema query parameters in `allowedQueryParameters`. Wave 1 live e2e suite (`test/e2e/agentcore.test.ts`,
  `4/4`), `verify:phase8` (`14/14`), and `scan:agentcore` (`0` non-compliant) all pass.

## Wave 2: P4 human-approval workflow (`lz-approval-agent`, 2026-12-09)

- **Separated proposal / human-decision / ACID-execution architecture (`starters/agentcore/approval-agent`):**
  - `ProposalTool` (`proposals___propose_refund`, `proposals___get_approval_status`) has only `dynamodb:PutItem` /
    `GetItem` on `approval-agent-requests` (writes `PENDING`, canonical `payloadSha256`, ≤24h `expiresAt` TTL) and zero
    IAM access to `approval-agent-ledger` or `UpdateItem`.
  - `ApprovalTool` (`approvals___decide_refund`) sits behind a separate Cognito `CUSTOM_JWT` MCP gateway
    (`approval-agent-approvals`, `decide` scope granted only to `approvers` group via Pre-Token V2 trigger); its request
    interceptor overwrites `X-Approver-Sub` from the verified JWT `sub`.
  - `ExecutorTool` (`executor___execute_refund`) is permitted in Cedar solely to `ExecutorRole` (never `RuntimeRole`)
    and uses `TransactWriteItems` to atomically transition `status: APPROVED -> EXECUTED` (checking `payloadSha256`,
    `expiresAt > now`, and `attribute_exists(decidedBySub)`) while inserting the single-use `approval-agent-ledger`
    record (`attribute_not_exists(ledgerId)`).
- **Catalog & live verification (`2026-12-09`):** registered `lz-approval-agent` (`v2`) in `lz-service-catalog`,
  provisioned `approval-agent` in `team-a-tooling`, and delivered through `Source -> Package -> Dev` into `team-a-dev`
  (promotion manifest SHA-256 verified across `Package` and `Dev`). `verify:phase8` (`14/14`), `scan:agentcore` (`3`
  Runtimes, `9` Gateways, `9` GatewayTargets, `6` Policies — `0` non-compliant), and P4 live e2e tests (`3/3` in
  `test/e2e/agentcore.test.ts`: end-to-end human approval + forged-header overwrite, agent self-approval / pre-approval
  execution / non-approver / unauthenticated / direct-Runtime denials, tampered-payload / expired-TTL / 5-way concurrent
  race + replay single-use guarantees) all pass.

## Wave 3: Multi-agent (A2A) delegation & cross-account MCP tools (`@lz/agentcore-constructs@0.3.1`, 2026-12-09)

- **Cross-account Gateway IAM + Cedar (`AgentGateway.permitRoles` & `AgentGateway.grantInvokeByArn`):**
  - Live probe confirmed AWS IAM requires BOTH identity-based `bedrock-agentcore:InvokeGateway` on the caller AND an
    `AWS::BedrockAgentCore::ResourcePolicy` (`PutResourcePolicy`) on the target Gateway for cross-account SigV4 calls,
    followed by Cedar `AgentCore::IamEntity` evaluation (`arn:aws:sts::<account>:assumed-role/<role>`).
  - `AgentGateway.permitRoles` now accepts cross-account STS assumed-role ARNs or IAM role ARNs alongside local
    `iam.IRole`s and lazily attaches a scoped `CfnResourcePolicy` (`Principal` `<callerAccount>:root` + `Condition`
    `ArnLike` `aws:PrincipalArn` on the exact permitted role patterns, avoiding `MalformedPolicyDocument` deploy-order
    coupling or stale `AROA*` IDs).
- **Governed A2A supervisor -> specialist delegation (`AgentGateway.delegateToRuntime`, `AgentRuntime.acceptDelegation`):**
  - Uses separate `Ingress` (external caller -> supervisor) and `Specialists` (supervisor -> specialist) HTTP gateways
    in `ENFORCE` mode (putting both target and caller on the same `Gateway` L2 creates a CloudFormation dependency cycle
    via `ServiceRole/DefaultPolicy`).
  - Propagates `X-Amzn-Bedrock-AgentCore-Runtime-Custom-Correlation-Id` and
    `X-Amzn-Bedrock-AgentCore-Runtime-Custom-Agent-Hop` with validated `maxHops` (`1..5`) and `timeoutSeconds`
    (`5..180`) budgets while preserving AC-03 gateway-only `ResourcePolicy` on every Runtime.
- **Live verification (`2026-12-09`):** published `@lz/agentcore-constructs@0.3.1` to CodeArtifact (`18/18` unit tests).
  Wave 3 e2e suite (`2/2` in `test/e2e/agentcore.test.ts`, self-cleaning across `team-a-dev` and `team-a-stg` with zero
  leftover stacks in `team-a-stg`) proved `Caller -> Ingress -> Supervisor (dev) -> Specialists -> Specialist (dev) ->
  StgMcp (stg)` over VPC PrivateLink with correlation-ID & hop propagation, plus hop-budget exhaustion, caller
  supervisor-bypass (`403`), unpermitted cross-account IAM caller (`403`), unpermitted same-account Cedar caller, and
  direct `InvokeAgentRuntime` (`AccessDeniedException`) denials.

## Wave 4 container packaging (2026-12-09)

- `lz-container-pipeline` v1 is an opt-in Service Catalog product for a CodeCommit repository with an `agent/Dockerfile`.
  Only its Package project uses privileged CodeBuild. It builds one Linux ARM64 OCI archive and records `commitId`,
  `agentImageDigest` and `agentImageTarSha256`. Deploy stages validate the archive and the synthesized Runtime URI,
  promote the original OCI manifest and blobs using the target account's image-publishing role, verify the ECR digest
  and deploy the checked assembly. ZIP and generic product snapshots are unchanged.
- `AgentRuntime` uses the account VPC and the shared Runtime security group for both artifact formats. The CDK L2's
  `fromEcrRepository` takes a tag, so `fromImageUri` renders the digest URI and the construct grants ECR pull before
  CloudFormation creates the Runtime.
- Live in `team-a-dev`: provisioned `ecr.api` and `ecr.dkr` through the account-services catalog and used the existing
  S3 endpoint. Built the scratch ARM64 fixture with BuildKit and ran the Package and Deploy manifest commands against it.
  ECR returned the expected digest `sha256:438202bfb41115dcb6c7247411bf9df4eba5805d6f3e779849e4def5bc296d66`.
  The direct CDK e2e test confirmed the VPC Runtime used this digest, the governed IAM Gateway returned
  `{"architecture":"arm64"}`, and the direct Runtime call returned `AccessDeniedException`. Cleanup removed the stack,
  the probe image and both temporary ECR endpoints.
- Unit coverage verifies Docker isolation, changed commit and archive rejection, architecture validation, and rejection
  of a Runtime with a mutable image tag. The approved management change set registered `lz-container-pipeline` v1
  (`prod-casgljbpv2a2e`).
- **Service Catalog pipeline smoke test:** provisioned the synthetic CodeCommit repository and container pipeline
  `agentcore-e2e-container-pipe-061e6b` in tooling, plus both ECR interface endpoints in dev. CodePipeline execution
  `9bdea549-16f4-4597-80ec-c79ef7c173f1` passed Source and Package for commit
  `eddcd407236c20a714c428c3dbe5dd43af68fefc`. Dev verified the packaged archive SHA-256
  `61536cd03b40be33fa13601a98ff31e3171668c5ce62fbde3e57be26600d095e` and read back the matching release manifest
  digest `sha256:3ee5e0d0d908f4e32c26e7f1a6695b370d49ff91357d80f642e7451309dba3fd` from target-account ECR.
  CloudFormation then reported `NotStabilized` for Runtime `e2e_container_061e6b-s1GuT6Cvz1` with
  “An internal error occurred while processing your request. Please try again.” CloudTrail recorded the same
  `logs:PutResourcePolicy` denial for this Runtime, the successful direct probe and the successful retry. The first
  failure's root cause remains unverified.
- After removing the rolled-back stack, retried only Dev in the same execution using the existing Package artifact.
  CodeBuild `agentcore-e2e-container-pipe-061e6b-deploy-dev:322d11c8-7433-479e-983f-6ce8bfeb537a` verified the same
  commit, archive SHA-256 and ECR digest. Dev succeeded, and `GetAgentRuntime` confirmed the matching digest and `VPC`
  mode on `e2e_container_061e6b-AC93c2DYfa`. The IAM Gateway returned `{"architecture":"arm64"}` and direct invocation
  returned `AccessDeniedException`. Stopped the execution at the Stg approval gate. Neither Stg nor Prd deployed.
- Cleanup verified removal of the Dev stack, both ECR interface endpoints, the ECR image tag, the Runtime and pipeline
  log groups, the provisioned pipeline and the retained synthetic CodeCommit repository. The two S3 build artifacts are
  covered by the shared tooling bucket's verified seven-day expiration rule.

## CDK container assets (2026-12-10)

- `lz-container-pipeline` v2 validates the app's synthesized assembly in each deploy stage. `cdk deploy --app cdk.out`
  builds the app's `AgentRuntimeArtifact.fromAsset` Docker context and publishes it to the target account's immutable
  `cdk-lz-container-assets` repository. CDK selects the image by its source asset hash. Stage builds use the same source
  revision and may produce different ECR manifest digests. Docker is enabled on the container deploy projects.
- Approved management change set `cdk-container-assets-v2-20261210` activated v2 (`pa-gjqpcgwppjt4m`) and preserved
  the original v1 URL, artifact ID (`pa-g7buj6ua2fr7q`) and active state. Synthesis emitted an ARM64 Docker asset
  named `Agent/Runtime/AgentRuntimeArtifact`, and the direct `cdk deploy` built and pushed it under CDK's asset tag.
  The direct Dev fixture's Gateway returned `{"architecture":"arm64"}`, and direct Runtime invocation returned
  `AccessDeniedException`.
- The v2 Service Catalog fixture ran commit `5a2e51b24e2500d5c1da8b34c1df21fc0ad17022` in execution
  `b33fa9ab-943f-49d0-94ea-f8709a307109`. Dev CodeBuild used CDK to build and publish the ARM64 Docker context under
  asset tag `cb3c3277c3c6cf64a06d6df8ec8989de079613d926b1e1cbfa3a2471040d8978`, which ECR reported as digest
  `sha256:7dcfb75174eb7690c0caa873560bd080ad028409f8ce4b31cbd5fff7d8aaba03`. The initial stack rolled back because
  the direct fixture had the same Runtime name. After deleting that fixture and the rolled-back stack, retried Dev for
  the same commit and existing CDK asset. Dev build `agentcore-e2e-container-v2-5aa643-deploy-dev:65c7f911-898a-47eb-9633-2ca1682843a4`
  and the Source and Dev stages succeeded. Runtime `e2e_container_5aa643-YMZxna967B` used the expected immutable tag in
  VPC mode. The Gateway returned `{"architecture":"arm64"}`, and direct invocation returned `AccessDeniedException`.
  Stopped the execution at Stg approval. Neither Stg nor Prd deployed.
- Cleanup verified removal of both Dev fixtures, test image tags, Runtime and build logs, both ECR interface endpoints,
  and the temporary pipeline and repository. The pipeline source artifact follows the shared bucket's seven-day expiry.
- The organization audit found no provisioned `lz-container-pipeline` instances, four existing pipelines and 16
  unprivileged CodeBuild projects. The legacy builder appears only in the historical v1 catalog template. Set that
  artifact to inactive and deprecated without changing its ID or template. The team tooling Deployer can see only v2.
  Published `@lz/agentcore-constructs` 0.4.1 with the old environment override removed. The declared Docker context
  synthesizes to CDK's ARM64 asset even when the old variable is present in the calling environment. All four ZIP
  seeds rebuilt with 0.4.1 in a temporary staging copy. The released ZIP seeds remain pinned to their original versions.

## Wave 4 Identity, Evaluations and Registry probes (2026-12-09)

- **Consent Portal 3LO:** the dev portal and its Gateway shared the primary Cognito issuer. A separate outbound OAuth
  client used the provider's generated callback, and the 3LO target used the portal's `/connect/callback` return URL.
  AWS rejected the target with the default MCP version and accepted it with `2025-11-25`. In headless Chromium, the
  synthetic user signed in, connected the target and read the synthetic record through the Gateway. An anonymous direct
  request returned 401 and the same user's Gateway call before consent returned no record. The test target was a
  Cognito-protected HTTPS API; private IdP and private target routing were outside this probe.
- **Cognito OBO:** a synthetic user signed in with authorization code + PKCE. An IAM role with a scoped workload identity
  minted the JWT-bound workload token and `GetResourceOauth2Token(ON_BEHALF_OF_TOKEN_EXCHANGE)` obtained a downstream
  token preserving the user's `sub`, with the registered resource audience, requested scope and intermediary `act.sub`.
  The Cognito token endpoint requires Managed Login v2 and `ALLOW_TOKEN_EXCHANGE_DELEGATION` on the exchange app client.
  The token request uses `subject_token_type=urn:ietf:params:oauth:token-type:access_token`. Cognito rejected the exchange
  on the classic hosted domain and before enabling the delegation flow. The calling role also needs a read grant on the
  provider's generated Secrets Manager secret. In the pinned CDK version, reading the entire `ClientSecretArn` CloudFormation
  attribute produces an object in the IAM policy. The grant instead scopes the ARN to the provider's generated secret name.
- **Evaluations:** the custom Nova Lite evaluator scored a synthetic Strands-format trace as `Relevant` through `Evaluate`.
  `OnlineEvaluationConfig` created successfully against the dev Runtime's default endpoint with 0.01% sampling and execution
  disabled for the probe. No workload traces were sampled. The live control plane rejected a judge token budget of 256
  and accepted 512. Both evaluation resources were removed.
- **Account Registry:** `AWS::AgentRegistry::Registry` accepted `ACCOUNT` scope even though the pinned CDK template validator
  warned. The Registry reached `READY` with `ACTIVE` detection and discovered the dev fixture Gateway as a `DRAFT` record
  with `DETECTED_FROM` provenance. The test disabled discovery before deleting the record and its Registry stack.
- **Organization Registry:** after enabling `agent-registry.amazonaws.com` trusted access and creating its service-linked
  role in management, the temporary `ORGANIZATION` Registry reached `READY` with `ACTIVE` detection. It created a
  `DRAFT` record in management with `DETECTED_FROM` provenance pointing to the Consent Portal Gateway in `team-a-dev`.
  The probe used the management account as owner and kept records under manual approval. Cleanup deleted the test record,
  registry, and management service-linked role, then verified trusted access was disabled again.
- **Release:** published `@lz/agentcore-constructs@0.4.0` to CodeArtifact. The Wave 4 cases in `verify:agentcore:e2e`
  use temporary fixtures. The hosted consent case accepts the path to a Playwright module via
  `AGENTCORE_E2E_CONSENT_BROWSER` and runs with the `AGENTCORE_E2E_OAUTH` fixture enabled. RAR remains a separate item.
- **Starter seeds:** generated four ZIPs in `starters/releases/v2/` with `0.4.0` pinned in the app and lockfile.
  The manifest reads the version pinned in the archives. Full and selective rebuilds reproduced the released ZIPs
  and manifest byte-for-byte after the library advanced to `0.4.1`.
  The v3 product templates retain the existing v2 template URLs by using the original raw content hashes.
  CloudFormation matches Service Catalog artifacts by both name and URL, and the CDK's snapshot helper fingerprints
  the same file differently once it moves into history. [CloudFormation product reference](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-servicecatalog-cloudformationproduct.html)
  The approved management deployment activated v3 for all four starter products. Service Catalog readback confirmed
  the original v1 and v2 provisioning artifact IDs and their active states for each product.

## Regional workload pilot (2026-12-10)

- The organization had five accounts and an applied Organizations account quota of ten at the time of this check.
  The original account quota drove the sandbox's decision to place log archive and security tooling in management.
- In `team-a-dev` in Virginia (`us-east-1`), deployed a temporary CDK fixture into the existing isolated subnet in
  `use1-az1`. A Lambda listed objects through the S3 gateway endpoint from that subnet, which had no default route.
  The AgentCore Runtime reported `READY` with the shared platform security group. Gateway invocation returned
  `{"region":"us-east-1"}` and direct Runtime invocation returned `AccessDeniedException`. Cleanup removed the
  temporary workload stack, generated Runtime log group and the fixture's CDK asset versions.
- In Oregon (`us-west-2`), the management StackSet created a regional CDK bootstrap and private VPC for `team-a-dev`.
  Direct CDK deployment published the ZIP asset to the Oregon bootstrap bucket. A Lambda in each of `usw2-az1` and
  `usw2-az2` listed objects through the S3 gateway endpoint. The route tables contained local VPC routes and the S3
  gateway route. The Runtime reported `READY` with both subnets and the shared regional security group. The Gateway returned
  `{"region":"us-west-2"}` and direct Runtime invocation returned `AccessDeniedException`.
- Oregon cleanup verified removal of the workload stack, generated Runtime log, regional StackSet and management
  parent stack, VPC, bootstrap roles and parameters, S3 asset bucket and ECR repository. The pilot's staged
  CloudFormation template version was removed from the management bootstrap bucket.
- The live pilot covered independent Dev deployments and private connectivity. The same synthesized configuration
  also applies the full subnet list to Code Interpreter and the v2 VPC endpoint catalog template. Validation of data
  replication, failover, and delivery pipeline changes is separate from this pilot.
- Published `@lz/agentcore-constructs@0.4.3` to CodeArtifact and pinned it in all four v3 seed ZIPs. Each archive
  installed the published package, passed type checking and synthesized in strict mode for Oregon. The three starter
  templates with a Runtime use a CloudFormation expression for the complete regional subnet list. The earlier `0.4.2` package
  produced an unused VPC parameter warning during strict synthesis. The `0.4.3` fix removes that parameter from
  the default AgentCore templates, and the release uses the corrected package.
- The approved Service Catalog update activated v4 for all four starter products and v2 for `lz-vpc-endpoint`.
  The tooling Deployer could see the starter versions, and the Dev Deployer could see the endpoint version. Readback
  confirmed all 13 earlier artifact IDs and active states, and the four deployed seed ZIPs matched their manifest checksums.

## Native CDK baselines and starter placement (2026-12-10)

- Published `@lz/agentcore-constructs@0.5.0`. Runtime, Gateway, Code Interpreter, Memory, Evaluator, and the OAuth2
  provider baseline inherit their native CDK L2s. Registry uses the typed `CfnRegistry` base. `AgentCoreIdentityBinding`
  pairs the provider with a native workload identity. Unit tests check each resource baseline's inheritance.
- Built four v4 seed archives pinned to `0.5.0`. Each passed a fresh install, type checking, and strict synthesis.
  The v5 catalog templates pass `AvailabilityMode` through Package and the deploy stages for the three Runtime
  starters, with Single-AZ as the default. The starter repos' existing CodeCommit branches matched the original seeds.
- The workload inventory found the four starters in Virginia Dev. Both Cognito pools and the event DLQ were empty.
  An encrypted, checksum-verified backup captured two approval ledger rows and 14 event status rows before teardown.
  The recreated Governed MCP Gateway served a permitted inventory call and direct tool invocation was denied.
- The approved Service Catalog update activated v5 for the four starters and preserved all 16 earlier artifact IDs
  and active states. All four existing provisioned products moved to v5. Live readback confirmed the four ZIP checksums
  and `single-az` in the 12 CodeBuild projects for Runtime pattern packaging and deployment.
- Recreated the four Virginia Dev stacks and read back all three Runtimes in the account's isolated subnet with the
  shared Runtime security group. Restored the 16 saved rows and verified their contents. The Oregon Dev probe read
  back `usw2-az1` and `usw2-az2` on its Runtime. The authorized Gateway call returned the Oregon response, and direct
  Runtime invocation returned `AccessDeniedException`.
- All 17 end-to-end checks for the four Virginia starters passed. Parallel MCP session initialization timed out in the
  Approval race test. Establishing the sessions first allowed five concurrent executor calls to verify one execution
  and reject the other four calls and a replay.
- Verified removal of the temporary Oregon workload and its generated Runtime log, VPC, regional CDK bootstrap,
  staging bucket, ECR repository, and management StackSet.
- All four CodeCommit updates passed Package and Dev. The verified commits were `64f7d46` (Approval),
  `d0c1848` (Event-Driven), `165a4a4` (Governed MCP), and `5ccf40e` (User Context). The three Runtime
  executions stopped at the Stg approval gate. The Governed MCP execution is awaiting its Stg approval.
  Readback verified the 16 restored rows after the pipeline updates, and the temporary backup version was removed.

## Lessons for Phase 1

- Don't pre-create the Runtime log group; the service creates `/aws/bedrock-agentcore/runtimes/<id>-DEFAULT` at create time.
  These log groups remain after the stack is deleted.
- Deleting a Runtime while it is `CREATING` returns 409 and leaves the stack in `ROLLBACK_FAILED`.
- A security group with `RETAIN` in the same stack as its VPC blocks VPC deletion.
- Deployer cannot call `cloudformation:DeleteStack` directly; use `cdk destroy` (through the `cdk-lz` roles).
- The gateway closes idle keep-alive connections; clients should retry `ECONNRESET` once.
- A resource can have only one log delivery source per account ("This ResourceId has already been used in another
  Delivery Source"). Replacing a delivery source (new logical ID or name) needs two deploys: remove it, then add the new one.
- Nova Lite raises `ModelErrorException` ("invalid sequence as part of ToolUse") when a prompt asks for a tool argument
  that isn't in the schema. Agents use greedy decoding (`temperature` 0, `topK` 1) and must handle the error.
- CloudFormation's `AWS::Config::OrganizationConfigRule` in-place `UPDATE` handler omits `ExcludedAccounts` from
  `PutOrganizationConfigRule` when `ExcludedAccounts` is unchanged, resetting exclusions to `[]` across the org (causing
  `InsufficientPermission` in management/tooling). Change rule metadata by replacing the rule (new construct ID & name,
  e.g. `lz-agentcore-ac06-vpc-egress`) so CloudFormation runs `CREATE` + `DELETE` instead of an in-place update.
