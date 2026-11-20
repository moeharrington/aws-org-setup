# AgentCore Phase 0 evidence (team-a-dev, us-east-1)

Results of the feasibility probes for [agentcore-enablement-plan-sandbox.md](../../agentcore-enablement-plan-sandbox.md):
IAM-only (Phase 0a) recorded 2026-11-17/18, Cognito identity (Phase 0b) recorded 2026-11-20.

## Baseline

| Item | Value |
| --- | --- |
| Reviewed commit | `af2345d` (`main`, unchanged; all AgentCore work below is uncommitted) |
| Other uncommitted changes | team-a-dev budget $10 -> $40 (`config/landing-zone.ts`, `lib/accounts-stack.ts`, deployed), `AGENTS.md` |
| CDK | `aws-cdk-lib` 2.276.0 (`aws-bedrockagentcore` L1 + L2), CLI 2.1148.1 |
| Added devDependencies | `@aws-sdk/client-bedrock-agentcore` and `-control` 3.1171.0, `@smithy/signature-v4` 5.7.5, `@smithy/hash-node` 4.5.2 |
| Runtime | ZIP, Python 3.13, arm64, `bedrock-agentcore` 1.26.0 ([requirements.txt](../../test/agentcore-probe/agent/requirements.txt)) |
| Model | `us.amazon.nova-lite-v1:0` (cross-Region inference profile) |
| Probe stack | `agentcore-probe` in team-a-dev, deployed directly as Deployer; kept until Phase 1 replaces it |

## Probes

| Command | Test | Result |
| --- | --- | --- |
| `npm run verify:agentcore:probe` | [probe.test.ts](../../test/agentcore-probe/probe.test.ts) | 14/14 |
| `npm run verify:agentcore:pilot` | [condition-keys.test.ts](../../test/agentcore-probe/condition-keys.test.ts) | 21/21 |
| `npm run verify:agentcore:guardrails` | [guardrails.test.ts](../../test/agentcore-probe/guardrails.test.ts) | 12/12 |
| `npm run verify:agentcore:identity` | [identity.test.ts](../../test/agentcore-probe/identity.test.ts) | 14/14 |

All four need the probe stack ([app.ts](../../test/agentcore-probe/app.ts)) and `lz-admin` SSO credentials. The
guardrail and pilot tests create temporary resources (`guardrail_probe_*` policies, `agentcore-pilot-*` gateways) and
delete them; the identity test creates and deletes synthetic Cognito users. None are part of `verify:all`.

Topology: HTTP ingress gateway (AWS_IAM, policy engine ENFORCE) -> Runtime (VPC mode, isolated subnet, 1 AZ) -> MCP
tools gateway (AWS_IAM, policy engine ENFORCE) -> Lambda (`get_inventory`, `delete_item`).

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
| Direct Lambda invocation | **GAP**: any principal with `lambda:InvokeFunction` bypasses Cedar. Lambda resource policies cannot deny; Phase 1 needs a boundary/SCP control. |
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

## Lessons for Phase 1

- Don't pre-create the Runtime log group; the service creates `/aws/bedrock-agentcore/runtimes/<id>-DEFAULT` at create time.
  These log groups remain after the stack is deleted.
- Deleting a Runtime while it is `CREATING` returns 409 and leaves the stack in `ROLLBACK_FAILED`.
- A security group with `RETAIN` in the same stack as its VPC blocks VPC deletion.
- Deployer cannot call `cloudformation:DeleteStack` directly; use `cdk destroy` (through the `cdk-lz` roles).
- The gateway closes idle keep-alive connections; clients should retry `ECONNRESET` once.
- A resource can have only one log delivery source per account ("This ResourceId has already been used in another
  Delivery Source"). Replacing a delivery source (new logical ID or name) needs two deploys: remove it, then add the new one.
