# AgentCore enablement implementation plan

- Date: 2026-11-16
- Repository reviewed: `moeharrington/aws-org-setup`, commit `af2345d56aedf741bf86aaf4cf29462ab31784c7`
- Status: proposed implementation plan for the coding agent. This change adds the plan only.

## 1. Objective and scope

Extend the existing landing zone with an AgentCore service offering that teams can actually deploy. Deliver organizational controls, a versioned CDK library, runnable reference applications, and Service Catalog onboarding. Use AWS implementations as starting points and prove the resulting patterns against this repository's controls.

The initial offering has three patterns:

1. **Governed MCP service**: publish existing capabilities to approved agent clients.
2. **Interactive agent with user context**: serve authenticated users and enforce their access to tools and data.
3. **Event-driven agent**: process events under an explicitly authorized application identity.

Build patterns 1 and 2 together first so a real consumer exercises the published tools. Add pattern 3 using the same components. A workflow requiring human approval is the next candidate after the first release, with its own validation work.

The coding agent should implement this in small, reviewable changes. Refresh the repository and applicable instructions before starting; the reviewed commit is a planning reference, not a request to reset newer work. Obtain the environment-specific inputs identified below before performing dependent deployments. Existing generic repository and pipeline products must continue to work.

### Working definitions

| Term | Meaning in this implementation |
| --- | --- |
| Baseline | A required security or operational outcome, with an owner, enforcement mechanism, and acceptance evidence. |
| Baseline construct | A reusable implementation of applicable baseline controls. A construct default alone is not an organizational enforcement boundary. |
| Pattern | A supported architectural solution for a defined class of use cases, implemented as a versioned CDK construct or composition of constructs. |
| Reference application | Runnable application code that demonstrates the pattern, including any application-side security responsibilities. |
| Catalog product | An onboarding mechanism that creates or seeds the repository, infrastructure delivery configuration, and pipeline for a selected pattern. |

Library upgrades and pattern changes require developer effort. New components, data flows, data classifications, and control additions/removals trigger the existing manual security advisory process. Do not introduce a claim of automatic or permanent workload compliance.

### Outside the initial implementation

- A universal user-intent authorization language, arbitrary RAR interpretation, or task-scoped token issuance.
- AgentCore Runtime deployments, verification, and quota increase requests for Stg and Prd. Runtime delivery ends in Dev.
- An LLM interpreting prompts at Gateway, or copying conversation history to Gateway for authorization.
- Mandatory token exchange on every hop, a mandatory A2A mesh, or a new multi-agent orchestration framework.
- Automatic approval of architecture changes or automatic rewriting of seeded repositories.
- Enabling every optional AgentCore feature in every workload. Browser, Code Interpreter, Memory, external SaaS, and sensitive writes require declared use and appropriate permissions.
- Unrelated landing-zone cleanup or new management/security accounts.

## 2. Repository facts that shape the work

| Existing implementation | Consequence for AgentCore |
| --- | --- |
| [`config/landing-zone.ts`](../config/landing-zone.ts) defines team dev/stg/prd/tooling accounts and `us-east-1`. | Keep application Runtime, gateways, tools, and data in the respective workload environment. Tooling hosts source/build/release infrastructure. Do not place workload traffic in the management account. |
| [`lib/landing-zone.ts`](../lib/landing-zone.ts) composes the stacks. | Add opt-in AgentCore configuration and explicit stack dependencies; do not enable AgentCore organization-wide as a side effect of a routine landing-zone update. |
| [`lib/service-control-policies-stack.ts`](../lib/service-control-policies-stack.ts) protects platform roles, bootstrap resources, and parameters. | Extend these controls rather than replacing their exception model. Review new privileged principals explicitly; a team-controlled role must not inherit a platform exception. |
| [`lib/workload-baseline-stack.ts`](../lib/workload-baseline-stack.ts) installs the `lz` bootstrap and `lz-workload-boundary`. The deployment execution policy is `AdministratorAccess` capped by that boundary. | Arbitrary team CDK is powerful. A library convention, package version, role name, or resource tag does not by itself prevent a team from changing security configuration. |
| [`lib/service-catalog-stack.ts`](../lib/service-catalog-stack.ts) publishes locked `v1` repository and pipeline products to tooling OUs. | Add products/versions and update catalog permissions and tests. Do not edit a released product snapshot to hide an incompatible change. |
| [`lib/catalog/repository-product.ts`](../lib/catalog/repository-product.ts) creates an empty retained repository. | Pattern onboarding needs a pinned seed bundle, a usable initial branch, and safe create/update/delete behavior. |
| [`lib/catalog/pipeline-product.ts`](../lib/catalog/pipeline-product.ts) runs Node.js 24 on small ARM CodeBuild, with no Docker, and runs `npm ci` then `cdk deploy --all` separately in each environment. | Add an AgentCore delivery profile. Prefer validating Runtime ZIP deployment first; container builds are an additional profile, not an implicit capability of the current pipeline. |
| Optional check stages run team-selected buildspecs with source/log permissions and no workload-account access. | Keep them available, but do not describe them as mandatory platform checks or authenticated private-endpoint tests. Add a distinct, protected validation path. |
| Existing deployment stages promote the same source commit. | This does not establish that separately rebuilt application artifacts are identical. Record and promote immutable application artifacts. |
| The tooling pipeline artifact bucket expires objects after seven days; the reviewed app has no workload VPC stack. | Give released seed/library/application artifacts an explicit retention location and provide or import real approved network resources. Do not hide either prerequisite behind placeholder bucket/subnet IDs. |
| [`lib/security-baseline-stack.ts`](../lib/security-baseline-stack.ts) records CloudTrail management events. | Configure AgentCore invocation/policy telemetry explicitly; the existing trail is not a complete tool-call audit. Existing short PoC retention needs a separate production decision. |
| [`docs/identity-center-users.md`](identity-center-users.md): workforce users are in the Identity Center directory, defined in config. | Agent end users are a separate Cognito user pool. Workforce sign-in does not establish agent OBO or RAR support. |
| [`test/unit/pre-deploy.test.ts`](test/unit/pre-deploy.test.ts) guards only what live tests can't catch in time (irreversible settings, upstream drift, size limits, config logic, locked snapshots); existing E2E tests exercise real accounts. | Add AgentCore e2e fixtures; live tests must be separately invoked and scoped. |

No dependencies were installed and no AWS resources were changed while preparing this plan. Confirm the locked CDK/API versions during implementation; current online documentation can describe properties absent from the lockfile.

## 3. Delivery and ownership model

Keep the baseline and pattern teams separate if that matches organizational ownership, but give each change one work item, a delivery owner, and shared acceptance criteria:

- The baseline owner defines required outcomes and the organizational enforcement.
- The pattern owner supplies a runnable implementation and demonstrates compatibility.
- Security advisory reviews architecture changes and exceptions using the existing triggers.
- Workload/data owners define business entitlements, approved data, and allowed effects.

An affected baseline is ready for broad enforcement only after a representative supported pattern works with it, a migration path exists, and enforcement timing is agreed. Urgent security changes use the established incident/exception process. A new library version does not automatically upgrade deployed applications.

For each release record the baseline version, construct package version, starter revision, product version, compatibility constraints, tests/evidence, and adoption instructions. A normal pipeline stage approval is not evidence that security advisory reviewed an architecture change.

## 4. Baseline controls and where they are enforced

Maintain these control IDs in code/test metadata so the requirements, constructs, patterns, and evidence stay connected.

| ID | Required outcome | Enforcement and implementation work |
| --- | --- | --- |
| AC-01 | Only approved callers enter gateways. | Configure explicit IAM or JWT authentication. JWT profiles specify the approved issuer, audience, clients/scopes as appropriate. Use documented Gateway create/update condition keys to constrain auth configuration. Apply issuer conditions only to JWT profiles, not to IAM gateways. |
| AC-02 | Authorization remains active in production. | Associate an approved policy engine in `ENFORCE`; reject missing or unapproved engines and mode changes. Use explicit baseline `forbid` rules where appropriate. No condition key covers policy content: the constructs supply the baseline policies, AWS Config flags `LOG_ONLY` policies outside dev, and the rest is team responsibility. `LOG_ONLY` is limited to controlled validation. |
| AC-03 | Protected invocations use the governed path. | Restrict Runtime invocation to its approved Gateway: IAM resource-policy denial of other callers or the documented JWT workload restriction, depending on the profile. The constructs grant tool backend invocation only to the gateway role; AWS Config flags other invokers and Runtimes without a gateway-only resource policy. Test direct Runtime and backend paths. |
| AC-04 | Workload authority is limited and attributable. | Separate Runtime, Gateway, tool, build, and test roles. Scope `PassRole`, credential-provider access, data permissions, and model access. Keep workload roles bounded. Grant external token retrieval only to the designated workloads and providers. |
| AC-05 | Baseline configuration is not weakened unnoticed. | SCP native keys apply to every write path, including team CloudFormation. Where no key exists, AWS Config organization rules detect weakening when the admin runs them. A resource too critical for teams to create is denied to Deployer and the CDK execution roles and provided through Service Catalog (none for AgentCore now). Protect the Config recorder, delivery channel, and evaluator role. |
| AC-06 | Network paths follow the selected profile. | Provide approved subnets, security groups, endpoints, and controlled external egress. Require Runtime VPC mode with the `bedrock-agentcore:subnets` key; AWS Config checks which subnets and egress a Runtime uses. VPC-attached Runtime is not evidence of private ingress. Internal-tool and approved-SaaS profiles have different outbound connectivity needs. |
| AC-07 | Tool requests have explicit contracts and trusted authorization context. | Register schemas; authorize actual tool calls; derive user/tenant context from authenticated identity in trusted code. Overwrite client-supplied security fields. Discovery filtering improves the client experience but does not replace invocation authorization. |
| AC-08 | Content controls apply to the paths the pattern advertises. | Attach the approved Bedrock Guardrail to declared content-bearing fields and paths. Implement response redaction only where the protocol/streaming contract supports it. Test the configured paths, failures, and bypass attempts. |
| AC-09 | Security-relevant activity is observable. | Enable supported Runtime/Gateway traces, policy decisions, metrics, and configuration auditing. Redact tokens, secrets, and sensitive payloads. Set log access, retention, encryption profile, alerts, and ownership explicitly. |
| AC-10 | Usage, data, and lifecycle are bounded. | Set supported limits/timeouts, cost alerts, retention/deletion policies, failure handling, and revocation procedures. Optional Memory requires application-managed user/session ownership and scoped access. Cost alerts are not a hard execution or spending limit. |
| AC-11 | Delivered artifacts and declarations are identifiable. | Pin application dependencies, library and starter versions, schemas, security configuration, and artifact hashes. Record advisory references for changes requiring review. Keep evidence and release manifests in pipeline-owned storage that workload code cannot write. |

AWS documents relevant Gateway condition keys including `GatewayAuthorizerType`, `DiscoveryUrl`, `PolicyEngineArn`, `PolicyEngineMode`, target/credential type, and selected network fields [S1]. Runtime/tool VPC controls have a separate operation-specific support matrix [S2]. Implement each requirement with the correct missing-key behavior; independently deny missing required values and unsupported values where necessary. Test separate failure cases rather than relying on one statement whose conditions inadvertently require every failure at once.

### Enforcement boundary in this repository

Enforce in layers, strongest first:

1. **SCP native keys.** Organizational guardrails on documented condition keys apply to direct API, console, CDK/CloudFormation, and pipeline paths alike, whichever library a team uses.
2. **AWS Config organization rules** for requirements without a key: Guard or custom Lambda rules deployed from the management account and run on demand by the admin. They detect; they do not block.
3. **Constructs** make the compliant configuration the default. Importing a package does not make arbitrary application code compliant.
4. **Service Catalog-only resources.** A resource too critical for teams to create is denied to Deployer and the CDK execution roles by SCP and provided through a Service Catalog product. None for AgentCore now.
5. **Team responsibility** for everything else, stated in each pattern's documentation.

Teams keep the freedom to build within the landing-zone boundary. An outcome advertised as mandatory needs layer 1 or 4; layer 2 makes drift visible but does not prevent it. Protect the compliance recording itself: an SCP denies stopping, deleting, or changing the Config recorder and delivery channel, and the evaluator role (`lz-config-*`) joins the protected roles. Service-linked-role requirements and recovery paths are part of testing. Tag-based locks and a platform release path were piloted and rejected ([phase0-evidence.md](docs/agentcore/phase0-evidence.md#decisions)).

## 5. Deployment topology and CDK library

### Account placement

- Management retains the current organization, portfolio, and baseline administration responsibilities.
- Each team's tooling account hosts source, pipelines, versioned seed artifacts, and release metadata.
- Dev hosts the Runtime workloads. Each account hosts the Gateways, policy engines, tool backends, and sample data for its own supported workloads. Gateway/MCP workloads that require no Runtime can run in Stg and Prd.
- Start with a single-account, single-Region workload chain in each environment. Do not depend on temporal session propagation across accounts or Regions [S11]. Sharing tools across teams/accounts is a later reviewed capability.
- Use separate agent-ingress HTTP Gateway and MCP aggregation Gateway resources where required by the target-mode restrictions. Do not assume an MCP-mode gateway accepts Runtime HTTP targets [S3].

### Proposed library structure

Create `packages/agentcore-constructs/` as a separately versioned TypeScript package. Keep organization-wide administrative stacks in the root landing-zone app. Proposed class names are our API, not existing AWS pattern classes.

| Component | Purpose |
| --- | --- |
| `AgentCoreGatewayBaseline` | Approved authentication profile, policy association, selected interceptors, and explicit outputs for wiring. |
| `AgentCoreRuntimeBaseline` | Runtime artifact, role, network profile, lifecycle settings, telemetry, and Gateway-only invocation configuration. |
| `AgentCoreToolBinding` | Typed Lambda/API/MCP target integration with declared inbound/business context and outbound credential mode. Implement only the adapters tested in the first release. |
| `AgentCoreIdentityBinding` | References approved OIDC configuration and credential-provider identifiers. Keeps secrets out of source and synthesis. |
| `AgentCoreNetworkBaseline` | Creates or imports the approved environment network and the required endpoint/egress bindings. Reuse account-level resources where appropriate and make recurring endpoint/NAT costs visible. |
| `AgentCoreTelemetry` | Required log/trace delivery, redaction settings, alarms, and evidence identifiers. |
| `GovernedMcpService` | Pattern 1 composition. |
| `UserContextAgent` | Pattern 2 composition and its governed MCP dependency. |
| `EventDrivenAgent` | Pattern 3 composition and its event-processing resources. |

Use supported CloudFormation/CDK resources first. Wrap L1 constructs where appropriate; verify support in the pinned dependencies before selecting an escape hatch or custom resource. Custom resources require a specific API support gap, scoped IAM, idempotent update/delete behavior, and rollback tests.

Public configuration should include workload identity/name, owner, environment, pattern version, approved auth/network profiles, model identifiers, artifact reference, and declared tool bindings. Keep low-level security overrides out of the ordinary starter API. Library typing is developer assistance; external controls establish mandatory enforcement.

For the PoC, a pinned `npm pack` artifact in the starter's `vendor/` directory is an acceptable package distribution path. Include its integrity in the lockfile. This avoids making an unpublished private registry a hidden prerequisite. Later adopt the organization's private package registry without publishing private infrastructure code publicly.

Teams consume the library directly in their own CDK app, and the starter deploys the complete reference through the team pipeline. If a resource later becomes Service Catalog-only, the starter references the provisioned product's outputs instead of creating it.

## 6. Initial patterns

### P1 Governed MCP service

**Use when:** a team needs to publish approved tools to agent or IDE clients. The first catalog version publishes a Lambda-backed, read-only synthetic inventory tool with application-authorized backend access. It does not claim per-user data authorization at the backend.

**Flow:** authenticated client → MCP Gateway → policy/interceptor processing → Lambda tool → synthetic inventory data.

**Deliver:** `GovernedMcpService`, the Lambda tool and schema, policy examples, an authenticated MCP client, invocation/discovery tests, and the seedable CDK app. Reference AWS's shared-tools example [S6].

**Security behavior:** an approved caller can invoke the permitted tool; an unauthorized caller/tool is rejected; malformed inputs fail; direct Lambda invocation by ordinary callers is denied. If discovery filtering is provided, test invocation separately. Publish only tools in this first profile. Adding MCP prompts/resources/sampling/elicitation requires explicit method-level review and tests; do not assume tool-call Cedar policy covers all MCP operations.

**Extension:** OpenAPI and remote MCP target adapters follow after their authorization and no-bypass behavior are proven. The catalog must list exactly which adapters that version supports.

### P2 Interactive agent with user context

**Use when:** authenticated users interact with an agent and data/tool access depends on their identity. The first reference workload reads synthetic records owned by two different users. No business writes or RAR are required.

**Flow:** browser → authenticated backend → agent-ingress Gateway → Runtime → governed MCP Gateway → user-aware tool/data authorization.

**Deliver:** `UserContextAgent`, a small Python agent, a minimal browser/backend example, the P1 tool integration extended with user-owned records, and two-user tests. Use a Lambda/API Gateway backend with a minimal static UI for the first deployable frontend profile; validate OIDC callback/session behavior rather than requiring a containerized frontend. Protect backend-to-Gateway networking and keep credentials server-side. Reference AWS's lakehouse implementation [S7].

**Identity contract:** preserve authenticated user identity independently of prompt content. The caller supplies no authoritative user or tenant ID in tool arguments. Trusted Gateway context injection can support the first Lambda-backed example when the backend is accessible only through that trusted path. The tool must enforce ownership using that context. An IAM service credential on the last hop authenticates the service; it does not automatically propagate the user's authorization.

Use a Cognito user pool, separate from workforce sign-in, with one resource server per gateway audience. Validate issuer, audiences, clients/scopes, token expiry, and key rotation. For the two-gateway flow, explicitly prove the accepted audience and forwarding/exchange contract at each boundary; do not solve an audience mismatch by turning off validation or accepting every audience.

The discovery URL is per pool (`https://cognito-idp.<region>.amazonaws.com/<pool-id>/.well-known/openid-configuration`). Keep approved discovery URLs in configuration, not in reusable construct defaults. Cognito token exchange is gated only by the exchange client's secret, not by IAM, so that secret lives in Secrets Manager readable only by the exchanging component. Never commit credentials.

Native user-delegated downstream OAuth/OBO is an additional tested binding, not a prerequisite for the local trusted-context example. AWS's OBO example is [S8]. Prove each delegated binding before advertising it in a catalog profile. JWT validation/reuse does not require minting a fresh token per tool invocation. Never describe credential reuse as resetting an execution allowance.

**Security behavior:** user A can read A's records; A cannot read B's records despite changed prompts, arguments, or client-provided context. Reject expired/wrong-audience tokens and unauthorized tools. Reject direct Runtime/backend access. Bind application sessions to their authenticated user in backend code. Optional Memory uses the same ownership model and has explicit retention.

Use one pinned request protocol in the starter. A simple HTTP invocation contract is sufficient for the initial single-agent reference. Treat A2A and multi-agent delegation as explicit later extensions with their own tests.

### P3 Event-driven agent

**Use when:** an approved event starts work under an application identity. This is suitable for a bounded IT incident workflow; it does not impersonate an end user merely because an event payload contains a user ID.

**Flow:** SNS event → trigger Lambda → IAM-authenticated agent-ingress Gateway → Runtime → IAM-authenticated MCP Gateway → scoped tools → result store.

**Deliver:** `EventDrivenAgent`, a synthetic ticket workflow, validated event schema, idempotency/deduplication, bounded retries, a DLQ, result status, and observable correlation IDs. Reuse P1 tools and baseline components. AWS's incident-response application supplies the starting implementation [S9]; its direct Runtime trigger must be adapted and tested if the offering requires Gateway-mediated ingress.

**Security behavior:** only the approved event source/invoker can initiate work; duplicate events do not duplicate effects; malformed events fail safely; the agent cannot invoke tools or access resources outside its role/policy; failures reach the supported recovery path. Test event-supplied identity fields as untrusted business inputs.

### P4 Next candidate: workflow requiring human approval

Implement only after an adopting workload establishes the requirement. The complete pattern includes authenticated approval code and trusted approval storage, the executor, policy, expiry/cancellation, and tests. An agent's own successful `approve` tool call is not proof of a human decision.

Dogwood examples demonstrate correlation with prior approved resources and sequencing [S10]. Native session identity propagation is relevant, but session IDs are not task authorization. Temporal controls have account/Region and history-visibility constraints [S11]. Validate concurrent calls, retries, and downstream idempotency before promising single-use or exactly-once effects. Keep custom RAR issuance/attenuation as a separate feasibility effort; no such guarantee is inherited from P1–P3.

## 7. Repository changes and packaging

Proposed locations; keep the root app's current purpose and update TypeScript/package build boundaries deliberately.

| Location | Planned change |
| --- | --- |
| `config/landing-zone.ts` plus new `config/agentcore.ts` | Opt-in teams/environments, baseline rollout state/version, approved auth/network profiles, resource references, and operational defaults. No plaintext secrets or hard-coded new account IDs. |
| `lib/agentcore-baseline-stack.ts` | Account-level AgentCore prerequisites through the existing StackSet approach: a Config recorder limited to the AgentCore resource types the rules evaluate (continuous) after the Config service-linked role, its delivery channel to the management Config bucket (not lz-logs: Object Lock default retention rejects Config's writes), the `lz-config-evaluator` role the management evaluator Lambda assumes, and required parameters. |
| `lib/agentcore-compliance-stack.ts` | Management account: `CfnOrganizationConfigRule`s (no L2 exists) for checks without SCP keys, excluding accounts without AgentCore: Guard rules where the configuration item carries the fields, and the evaluator Lambda for the rest. `npm run scan:agentcore` starts an evaluation and prints non-compliant resources. |
| `lib/organization-services-stack.ts` | Trusted access for `config-multiaccountsetup.amazonaws.com`, which organization Config rules require. |
| `lib/service-control-policies-stack.ts` | Add the AgentCore native-key guardrails and `ProtectComplianceRecording`. Check document size/attachment quotas and preserve current unrelated policies. |
| `lib/workload-baseline-stack.ts` | Add `lz-config-*` to the protected role patterns. Avoid giving the existing launch role general administration. |
| `lib/landing-zone.ts` | Wire opt-in AgentCore stacks and sequencing. Account prerequisites precede enabled products; ready patterns precede broad enforcement. |
| `packages/agentcore-constructs/` | Versioned library, baseline constructs, pattern constructs, package tests, build, and release metadata. |
| `starters/agentcore/{governed-mcp,user-context-agent,event-driven-agent}/` | Complete CDK app, Python code where needed, pinned dependencies, configuration, local instructions, checks, and safe synthetic data. |
| `lib/catalog/agentcore-starter-product.ts` | Constrained starter product selecting a released pattern/seed version, creating a seeded retained repository, and wiring its supported delivery product. |
| `lib/catalog/agentcore-pipeline-product.ts` | AgentCore-specific packaging/validation/release profile. Reuse helpers without changing released `lz-pipeline` v1 behavior. |
| `lib/service-catalog-stack.ts` and `product-stack-snapshots/` | Register new locked product versions, descriptions, associations, and launch constraints. Extend catalog tests while retaining assertions for existing products. |
| `lib/security-baseline-stack.ts` or new member-account telemetry stack | AgentCore change alerts and workload telemetry forwarding. Add explicit member-account routing where needed; management-account EventBridge rules do not automatically receive every member event. |
| `test/unit/agentcore-*.test.ts` | Only logic the e2e suite can't reach cheaply. |
| `test/integration/agentcore-*.test.ts`, `test/e2e/agentcore-*.test.ts` | Opt-in live control and user/application flow tests with dedicated fixtures and cleanup. |
| `docs/agentcore/` and `README.md` | Adoption, identity setup, supported profiles, advisory boundaries, release/upgrade instructions, and operational procedures. |

### Catalog onboarding

Each catalog entry must state: use this when; do not use this when; supported authority/target/network profile; required external setup; what it provisions; team responsibilities; owner; version; upgrade path; and cost/deletion behavior.

Select starters from a finite, platform-owned pattern/version mapping. Do not accept an arbitrary seed URL, security-role ARN, shell command, policy override, or validation buildspec as privileged product input.

Create a released seed ZIP containing the CDK app, application, lockfiles, library artifact/reference, tests, and coding-agent orientation. Include no tokens, real customer data, personal infrastructure configuration, or local build output. Use a separate starter release manifest containing the source revision and hashes.

Retain released seed bundles, library artifacts, and deployable application versions for the agreed support/rollback period in an appropriate versioned release store. Do not rely on the current seven-day pipeline artifact lifecycle for long-lived catalog provisioning or rollback.

Prefer the native CodeCommit repository `Code` initialization from a pinned S3 ZIP [S13]. Prove asset access from the member tooling account; replicate into a tooling-local approved location if necessary. Seeding must happen only at initial creation. Catalog updates must not overwrite team commits, reset a branch, or pretend to upgrade a cloned application. Retain the repository on product termination, consistent with the current offering.

Ensure the initial branch exists before the first usable pipeline execution. Report provisioning success only after the repository, outputs, and delivery wiring are usable. Document replacement/rollback behavior and idempotent cleanup. New product versions preserve locked snapshots and must be explicitly adopted.

## 8. Build, validation, and release pipeline

### Initial artifact profile

Prefer **direct ZIP deployment for the first Python agents**. AWS documents Runtime code deployment and CloudFormation artifact support [S12]. Package dependencies for the selected Runtime OS/architecture and supported Python version; test native wheels where present. The existing Node.js build environment does not supply a Python packaging workflow just because Runtime supports Python.

Add a fixed, versioned packaging job/buildspec and pin its tools. Package once from the source commit and lockfiles, record a cryptographic hash, and promote those same bytes to each environment's approved artifact storage. If the pinned CDK lacks required support, make the dependency update a discrete change with bootstrap snapshot compatibility checks. Do not run the AgentCore CLI as an unmanaged second deployment engine alongside the root CDK app.

A container profile can follow for workloads needing it. It needs an explicitly supported builder, ARM64 compatibility, controlled build privileges, scanning and patch ownership, immutable image references, and environment-local access. The current Docker-free pipeline must not silently become privileged for every workload.

### Delivery stages

1. Source and pinned dependency resolution.
2. Unprivileged application checks and deterministic packaging.
3. Platform-owned configuration/contract validation and artifact/evidence recording.
4. Dev infrastructure and application release through the scoped paths.
5. Protected acceptance tests, including private authenticated paths and no-bypass tests.
6. For workloads that require no Runtime, use the existing Stg approval model, then release and validate in Stg.
7. For those same workloads, use the existing Prd approval model, then release and run a bounded smoke check in Prd.

Per-environment synthesis may be necessary for account-specific templates; bind each validated template/assembly to the source, baseline, declaration, and immutable application artifact. A production approval must identify what is actually being deployed. Later support rollback to a known compatible artifact/configuration pair.

Keep the existing optional team check stages unchanged for generic workloads. AgentCore mandatory validation must be configured outside editable team source and must not be removable through a product update available to ordinary deployers. Separate code execution on untrusted source from privileged release/test orchestration. Test roles get only the target outputs, secret references, invoke permissions, and network access needed for their fixture; they must not inherit deployment or platform administration.

## 9. Implementation sequence and acceptance

### Phase 0 Confirm the supported implementation path

- [x] Confirm `main`, applicable instructions, and the actual dependency lockfile; record differences from the reviewed commit.
- [x] Confirm Region availability, relevant quotas, supported Runtime/Guardrail/model versions, and required CloudFormation/CDK properties. Record any API-only gaps with a bounded resolution.
- [x] Prove a ZIP-based Python Runtime and Gateway Runtime target using pinned CDK resources. Validate buffered versus streaming requirements; do not promise HTTP response interception for untested streaming paths.
- [x] Prove Cognito OIDC sign-in and the two-gateway audience contract with two synthetic users.
- [x] Validate the IAM invocation chain for P3 and no-bypass restrictions for the selected Runtime auth profiles. (Evidence in [phase0-evidence.md](docs/agentcore/phase0-evidence.md#event-invocation-p3): the chain works; direct Runtime calls are denied by its resource policy; a caller without a grant cannot invoke the tool or trigger Lambdas, while principals with `lambda:InvokeFunction` can, which is team responsibility flagged by AWS Config.)
- [x] Map each baseline requirement to a native SCP key, AWS Config check, construct default, or team responsibility. Live-test new SCP keys with a pilot role before relying on them. (Mapping in [phase0-evidence.md](docs/agentcore/phase0-evidence.md#requirement-mapping).)
- [x] Choose the initial internal network/egress configuration, frontend callback hosting, log retention/encryption, model allowlist, package distribution, and publishing identity. Use the repository's current accounts; do not create new ones as a hidden prerequisite. (Decisions in [phase0-evidence.md](docs/agentcore/phase0-evidence.md#decisions).)

**Exit:** a small technical evidence record and runnable probes settle these choices. Unsupported features stay out of advertised profiles. Delegated OBO, token-cache behavior, and RAR preservation are not silently marked supported by a successful JWT sign-in.

### Phase 1 Shared controls and one working producer/consumer

- [x] Spike organization Config rules in team-a-dev before building them: whether the AgentCore types (Runtime, Gateway, GatewayTarget, Policy) are recordable and which configuration item IDs and fields they carry (otherwise a periodic rule lists them through the API); whether a change-triggered custom Lambda rule works with a DAILY recorder; whether an on-demand evaluation re-evaluates every resource and can be started from a member account; the recorder's service-linked-role path; cost per scan; and where delivery goes (`config/` prefix in lz-logs or a bucket per account). (Evidence in [phase0-evidence.md](docs/agentcore/phase0-evidence.md#phase-1-aws-config-spike-team-a-dev-2026-12-02): all four types are recorded with the fields the checks need, except the Runtime resource policy; AC-01 and AC-02 are Guard rules, AC-03 and AC-06 custom Lambda rules; the organization rule deploys only to included accounts and the admin can start it from the member; recording is continuous at about $0.02 per scan; delivery goes to lz-logs `config/` through one `aws:SourceOrgID` statement.)
- [x] Add opt-in configuration, the shared construct package, and account prerequisites: trusted access for `config-multiaccountsetup.amazonaws.com`, and in each enabled account the Config service-linked role, then a recorder (`INCLUSION_BY_RESOURCE_TYPES` for the four AgentCore types, CONTINUOUS, no `AWS::Lambda::Function`), delivery channel to the management Config bucket `lz-config-<account>-<region>` (one `aws:SourceOrgID` statement in its bucket policy; prove the cross-account write), and `lz-config-evaluator` role. (Evidence in [phase0-evidence.md](docs/agentcore/phase0-evidence.md#phase-1-account-prerequisites-2026-12-02).)
- [x] Add the organization Config rules from the management account and `npm run scan:agentcore`: `lz-admin` assumes `OrganizationAccountAccessRole` in each enabled account, calls `StartConfigRulesEvaluation` on the `OrgConfigRule-*` rules, and prints NON_COMPLIANT resources (no aggregator; list resources with `list-discovered-resources`, not the counts API). Guard rules: AC-01 `CUSTOM_JWT` gateway without allowed clients or audience; AC-02 Policy in `LOG_ONLY`, excluding dev accounts. Custom Lambda rules (prove the management Lambda and member role path): AC-06 Runtime subnet with a route to an internet or NAT gateway; AC-03 tool Lambda behind a gateway target with resource-policy statements or invocable by roles other than the gateway role (administrator and platform roles reported separately); AC-03 Runtime without a gateway-only resource policy. Management deploys need approval. (Evidence in [phase0-evidence.md](docs/agentcore/phase0-evidence.md#phase-1-organization-config-rules-2026-12-02).)
### Pass 1 End to end: P1–P3 from the catalog to Dev

Breadth first: every piece exists and works on the happy path plus the key denials. Iterate in team-a-dev with direct deploys; one e2e suite is the test.

- [x] Library: extract the probe's Runtime (VPC mode on the account VPC, gateway-only resource policy), gateways (IAM and JWT), Lambda tool binding, and policy engine (ENFORCE outside dev) into `@lz/agentcore-constructs` with compliant defaults. Only what P1–P3 use. (Evidence in [phase0-evidence.md](docs/agentcore/phase0-evidence.md#pass-1-2026-12-04).)
- [x] Starters P1 (Lambda tool), P2 (two-user read, ownership check in the tool) and P3 (SNS trigger, ticket example) on the library, deployed to team-a-dev. (Evidence in [phase0-evidence.md](docs/agentcore/phase0-evidence.md#pass-1-2026-12-04).)
- [x] Controls: the native-key SCP guardrails, `ProtectComplianceRecording` (deny stopping, deleting, or changing the recorder and delivery channel, except platform roles), and `lz-config-*` in the protected role patterns. One management deploy. (`lz-network-guardrails` is deployed: one platform VPC per account, endpoints only through `lz-vpc-endpoint`.)
- [x] Catalog: publish `@lz/agentcore-constructs` to shared CodeArtifact (`lz-package-registry`), package starters (`lz-governed-mcp`, `lz-user-context-agent`, `lz-event-driven-agent`, seeded retained repositories) and the ZIP packaging profile; move `lz-pipeline` and `lz-repository` to L2s per [AGENTS.md](AGENTS.md#cdk-constructs) (typed `CfnPipeline` for the conditional stages; stable logical IDs and retained resources); snapshot; update team-a's provisioned products.
- [x] Provision P1–P3 as Deployer and deliver through the team pipeline (`Source -> Package -> Dev`, pulling `@lz/agentcore-constructs` from CodeArtifact). P1, which uses no Runtime, also passed through Stg and Prd. Stg and Prd Runtime promotion is out of scope because both accounts have zero Runtime quota (`L-F4575653`).
- [x] `npm run verify:agentcore:e2e`: per pattern, the allowed call works; direct Runtime and tool calls, user A reading B's records, and one SCP-covered change fail; the scan flags one non-compliant fixture. It replaces the Phase 0 probe suites (`verify:agentcore:{probe,pilot,guardrails,identity,invocation}`), which are deleted with the probe stack. (Evidence in [phase0-evidence.md](docs/agentcore/phase0-evidence.md#pass-1-2026-12-04).)

**Exit:** P1–P3 provisioned from the catalog run in Dev through the pipeline, the e2e suite passes in Dev, and P1 validates the Gateway/MCP promotion path through Prd.

### Pass 2 Harden

- [x] Failure paths from [section 10](#10-tests-and-evidence-required): expired or wrong-audience tokens, forged context, unauthorized tools, malformed input; added to the e2e suite. (Evidence in [phase0-evidence.md](docs/agentcore/phase0-evidence.md#pass-2-harden-2026-12-07).)
- [x] P3 input validation, idempotency, status, DLQ and replay; duplicate events don't duplicate effects.
- [x] Pipeline: mandatory validation outside team source, failed-check blocking, promotion integrity (same artifact hash in every stage).
- [x] Catalog lifecycle: updates preserve team commits, upgrade instructions, termination and retention.
- [x] Telemetry: change alerts, redaction, guardrail behavior on the configured fields.
- [x] Operations: compatibility and migration notes, disable/revoke, rollback, secret rotation, dependency updates, data retention, production retention and budgets, and a bounded first adoption. (Documented in [README.md](README.md#7-agentcore-patterns-and-operations).)

**Exit:** owners accept support and migration responsibilities and the supported scope is accurately represented in the catalog.

### Later work — Wave 1: Guardrail closure, stateful Memory & Code Interpreter, and target adapters (`@lz/agentcore-constructs@0.2.2`)

- [x] Probe `CodeInterpreterCustom` / `BrowserCustom` SCP condition keys (`bedrock-agentcore:subnets`), AWS Config resource recording, and Bedrock model-allowlist SCP behavior (`bedrock:InvokeModel*`) in `team-a-dev`; record findings in [phase0-evidence.md](docs/agentcore/phase0-evidence.md#wave-1-probe-codeinterpreterbrowser-vpc-config-recording--bedrock-model-allowlist-2026-12-08).
- [x] Extend platform controls: enforce VPC mode on `CodeInterpreterCustom` / `BrowserCustom` (plus deny built-in non-VPC `aws.*` tools) and approved Bedrock model/inference-profile allowlist (`config/agentcore.ts`) in `lz-agentcore-guardrails`, record new types in `lz-recorder`, and extend `lz-ac06` (`lz-agentcore-ac06-vpc-egress`) + `lz-ac03` (API Gateway REST target auth & invokers) in `lz-agentcore-compliance` and mandatory pipeline `Package` validation (`v2`). (Evidence in [phase0-evidence.md](docs/agentcore/phase0-evidence.md#wave-1-probe-codeinterpreterbrowser-vpc-config-recording--bedrock-model-allowlist-2026-12-08).)
- [x] Extend `@lz/agentcore-constructs` (`0.2.2`): add `AgentMemory` (bounded expiry, scoped IAM, authenticated user/actor ownership contract), `AgentCodeInterpreter` (VPC mode on `accountVpc` + shared `RuntimeSecurityGroup`), and `AgentGateway` target adapters (`addApiGatewayTool`, `addOpenApiTool`, `addMcpServerTarget`); publish `0.2.2` to CodeArtifact (`lz/packages`). (Evidence in [phase0-evidence.md](docs/agentcore/phase0-evidence.md#wave-1-probe-codeinterpreterbrowser-vpc-config-recording--bedrock-model-allowlist-2026-12-08).)
- [x] Prove Wave 1 live in `team-a-dev` (`verify:agentcore:e2e`): SCP denies non-VPC `CodeInterpreter` and unapproved Bedrock models; `AgentMemory` enforces per-user actor isolation; `AgentCodeInterpreter` executes bounded Python in VPC mode; API Gateway REST and remote MCP server targets enforce gateway-mediated access and deny direct/unauthorized calls. (Evidence in [phase0-evidence.md](docs/agentcore/phase0-evidence.md#wave-1-probe-codeinterpreterbrowser-vpc-config-recording--bedrock-model-allowlist-2026-12-08).)

### Later work — Wave 2: P4 human-approval workflow (`lz-approval-agent`)

- [x] Implement `starters/agentcore/approval-agent` (P4) on `@lz/agentcore-constructs`: agent proposes sensitive actions into a DynamoDB approval store (`PENDING`, payload hash, 24h TTL) with zero IAM permission to execute the side effect; authenticated human approver path (`approvers` Cognito group, separate from the agent) records `APPROVED`/`REJECTED` bound to approver `sub`; executor verifies `APPROVED`, non-expired TTL, matching payload hash, and atomic single-use `APPROVED -> EXECUTED` transition. (Evidence in [phase0-evidence.md](docs/agentcore/phase0-evidence.md#wave-2-p4-human-approval-workflow-lz-approval-agent-2026-12-09).)
- [x] Register `lz-approval-agent` (`v2`) in `lz-service-catalog`, snapshot, build seed ZIP (`npm run build:starters`), provision in `team-a-tooling`, and deliver through `Source -> Package -> Dev`. (Evidence in [phase0-evidence.md](docs/agentcore/phase0-evidence.md#wave-2-p4-human-approval-workflow-lz-approval-agent-2026-12-09).)
- [x] Add P4 acceptance and failure-path tests to `verify:agentcore:e2e`: approved human flow executes once; agent self-approval, unauthenticated/non-approver approval, tampered payload, expired request, and concurrent/replay execution all fail without executing the backend effect. (Evidence in [phase0-evidence.md](docs/agentcore/phase0-evidence.md#wave-2-p4-human-approval-workflow-lz-approval-agent-2026-12-09).)

### Later work — Wave 3: Multi-agent (A2A) delegation & cross-account MCP tools

- [x] Extend `AgentGateway.permitRoles` to support explicit cross-account `IamEntity` role ARNs (`arn:aws:sts::<account>:assumed-role/<role>`) and A2A supervisor-to-specialist Runtime invocation helpers (correlation-ID propagation, bounded hop/timeout budgets). (Evidence in [phase0-evidence.md](docs/agentcore/phase0-evidence.md#wave-3-multi-agent-a2a-delegation--cross-account-mcp-tools-lzagentcore-constructs031-2026-12-09).)
- [x] Prove cross-account MCP tool sharing (`team-a-dev` Runtime calling a governed MCP Gateway in `team-a-stg`, which requires zero Runtime quota) and A2A supervisor -> specialist Runtime delegation in `team-a-dev` within `verify:agentcore:e2e`, including unauthorized cross-account caller and direct-Runtime bypass denials. (Evidence in [phase0-evidence.md](docs/agentcore/phase0-evidence.md#wave-3-multi-agent-a2a-delegation--cross-account-mcp-tools-lzagentcore-constructs031-2026-12-09).)

### Later work — Wave 4: Container packaging profile, 3LO/OBO & Agent Registry

- [x] Prove the opt-in ARM64 container Runtime profile, invocation and direct-invocation denial in `team-a-dev` with the `ecr.api` and `ecr.dkr` VPC endpoints. (Evidence in [phase0-evidence.md](docs/agentcore/phase0-evidence.md#wave-4-container-packaging-2026-12-09).)
- [x] Verify `lz-container-pipeline` v2 end to end in `team-a-dev`. The app declares its Docker context and `cdk deploy` builds and publishes the asset under the CDK asset hash in the immutable bootstrap repository. ZIP starters and generic pipelines stay Docker-free. (Evidence in [phase0-evidence.md](docs/agentcore/phase0-evidence.md#cdk-container-assets-2026-12-10).)
- [x] Probe `OAuth2CredentialProvider` / `ConsentPortal` (delegated 3LO/OBO against a Cognito-protected team target), AWS Organizations Agent Registry (`S18`), and `Evaluator` / `OnlineEvaluationConfig`. Publish supported constructs and record the live coverage and network boundaries. RAR remains a separate research item. (Evidence in [phase0-evidence.md](docs/agentcore/phase0-evidence.md#wave-4-identity-evaluations-and-registry-probes-2026-12-09).)

## 10. Tests and evidence required

Do not substitute snapshots for runtime authorization evidence. Use synthesis tests for intended resources/policies and scoped live tests for effective enforcement. Test failures should demonstrate that the protected backend effect did not happen, not merely that a log line or UI message appeared.

| Area | Minimum meaningful acceptance cases |
| --- | --- |
| Regression | Existing repository/pipeline v1 behavior and snapshots remain valid; non-enabled accounts/workloads are unaffected. |
| SCP/configuration | Invalid/missing auth, issuer, engine or production mode is rejected on create and update. Validate the IAM gateway profile without incorrectly requiring JWT fields. Test unsupported target/auth combinations and network settings. |
| IAM and detective checks | A team principal and arbitrary team CDK cannot alter protected landing-zone roles/boundaries or stop or change the Config recorder and delivery channel. Each Config check reports a deliberately non-compliant fixture and passes a compliant one. The approved deployment and recovery paths still work. |
| Gateway routing | Allowed calls succeed; direct Runtime/tool invocation and unauthorized calls fail. Verify every advertised auth/protocol profile. |
| User authorization | A and B get their own records. Forged security context, another record owner, wrong audience, expired token, and unauthorized tool requests fail. Session ownership is checked independently of a caller-supplied session ID. |
| MCP methods | Registered tools work; unsupported methods fail as declared. Discovery filtering cannot grant access. Additional capabilities require independent authorization tests. |
| Content and telemetry | Guardrail/redaction behavior is observed on the configured fields and response mode. Tokens/secrets do not appear in captured logs. Decisions and correlation IDs are available to the intended operators. |
| Artifact release | Hashes match across promoted application artifacts; failed mandatory checks prevent release; ordinary team changes cannot disable/replace mandatory validation. |
| Event processing | Malformed/unauthorized input, duplicate delivery, tool failures, timeouts, retry exhaustion, and DLQ replay have defined outcomes without duplicate effects. |
| Catalog lifecycle | A fresh provision has usable code and pipeline; updates preserve user commits; terminate retains the repository and applies documented resource-retention rules. |

Pass 1 covers the happy path and key denials with one e2e suite; the table is Pass 2's target. Add unit tests only for logic the e2e suite can't reach cheaply (for example policy parsing), not template assertions that synthesis or e2e already prove. Run `npm run typecheck`, `npm test`, and synthesis before deploying.

Live tests belong behind explicit commands such as `verify:agentcore:e2e`. Existing `verify:*` commands can create/delete resources and some promote fixtures to stg/prd. Do not use `verify:all` as an unexamined smoke test. Scope live changes and cleanup to the selected fixture accounts/resources and make their effects clear before execution.

## 11. Production readiness and operating responsibilities

Every supported pattern release needs a primary owner and an accountable workload owner, a version/compatibility record, a deployment and teardown path, expected costs, configuration/advisory boundaries, and evidence for its advertised controls.

The workload owner remains responsible for business entitlements, data classification, backend authorization, application code, user/session binding, and adoption of required upgrades. The platform owns organizational enforcement (SCPs and the Config rules), supported constructs, delivery products, any Service Catalog-only resources, and published baseline migrations. Security advisory assesses changes to the architectural assumptions; a baseline patch does not waive review for new data flows or control changes.

Define operational access and runbooks for configuration tampering, anomalous denies/usage, credential compromise, runaway execution, incident correlation, deletion, rollback, and dependency updates. Logs and Registry records are evidence/inventory tools, not substitutes for invocation authorization. Evaluations can detect behavior regressions but do not establish an authorization boundary.

## 12. Source implementations and platform references

These sources establish implementation starting points and documented capabilities. Our constructs must adapt them to this landing zone and earn their own acceptance evidence; the samples are not a certification of the proposed products. Pin the selected source revision when code is adopted.

| Ref | Source | Relevant use |
| --- | --- | --- |
| S1 | [Gateway IAM condition keys](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/security-gateway-condition-keys.html) | Organizational control-plane restrictions and supported keys. |
| S2 | [AgentCore VPC condition keys](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/security-vpc-condition.html) | Runtime/tool/target operation-specific network controls. |
| S3 | [Runtime Gateway targets](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-target-http-runtime.html) | Agent ingress, target mode constraints, auth, and streaming considerations. |
| S4 | [Runtime security guidance](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-security-best-practices.html) | Session ownership, role scope, and Gateway-only ingress. |
| S5 | [Policy and Lambda interceptor example](https://aws.amazon.com/blogs/machine-learning/secure-ai-agents-with-policy-and-lambda-interceptors-in-amazon-bedrock-agentcore-gateway/) | Trusted enrichment, deterministic policy, and downstream data enforcement. |
| S6 | [AWS customer-support shared-tools example](https://aws.amazon.com/blogs/machine-learning/move-your-ai-agents-from-proof-of-concept-to-production-with-amazon-bedrock-agentcore/) | P1 tool publication and P1/P2 integration. |
| S7 | [AWS lakehouse application](https://github.com/awslabs/agentcore-samples/tree/main/02-use-cases/01-conversational-agents/lakehouse-agent) | User-aware agent/tool/data example. |
| S8 | [AWS OBO implementation](https://aws.amazon.com/blogs/machine-learning/implement-on-behalf-of-token-exchange-for-multi-tenant-agents-with-amazon-bedrock-agentcore-gateway/) | Optional delegated OAuth binding; not proof of other bindings. |
| S9 | [AWS incident-response agent](https://github.com/awslabs/agentcore-samples/tree/main/02-use-cases/02-workflow-automation-agents/it-incident-response-agent) | Event processing, Gateway tools, failure handling, and evaluation. |
| S10 | [Temporal policy examples](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/example-policies-temporal.html) | Approval correlation, sequencing, and session-scoped constraints. |
| S11 | [Temporal policies](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/policy-temporal.html) and [session propagation](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/policy-session-based-temporal.html) | Limits relevant to the later approval pattern. |
| S12 | [Runtime code deployment](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-get-started-code-deploy.html), [Python packaging](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-get-started-code-deploy-python.html), and [CloudFormation artifacts](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-properties-bedrockagentcore-runtime-agentruntimeartifact.html) | ZIP-first packaging and IaC feasibility. |
| S13 | [CodeCommit repository initialization](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-properties-codecommit-repository-code.html) | Seed on initial creation without overwriting future commits. |
| S14 | [Outbound authorization support](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-outbound-auth.html) | Target-specific credential modes; no universal exchange requirement. |
| S15 | [Native Guardrails example](https://github.com/aws-samples/sample-native-guardrails-for-bedrock-agentcore) | Guardrails applied to agent and MCP Gateway targets. |
| S16 | [Gateway interceptor contracts](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-interceptors-types.html) | Actual payload/header and streaming contracts. |
| S17 | [Service authorization reference](https://docs.aws.amazon.com/service-authorization/latest/reference/list_bedrock-agentcore.html) | Exact actions, resources, condition-key support, and dependent permissions. |
| S18 | [AWS Agent Registry and Organizations](https://docs.aws.amazon.com/organizations/latest/userguide/services-that-can-integrate-agent-registry.html) | Later inventory integration; not a runtime permission grant. |

[S1]: https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/security-gateway-condition-keys.html
[S2]: https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/security-vpc-condition.html
[S3]: https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-target-http-runtime.html
[S4]: https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-security-best-practices.html
[S5]: https://aws.amazon.com/blogs/machine-learning/secure-ai-agents-with-policy-and-lambda-interceptors-in-amazon-bedrock-agentcore-gateway/
[S6]: https://aws.amazon.com/blogs/machine-learning/move-your-ai-agents-from-proof-of-concept-to-production-with-amazon-bedrock-agentcore/
[S7]: https://github.com/awslabs/agentcore-samples/tree/main/02-use-cases/01-conversational-agents/lakehouse-agent
[S8]: https://aws.amazon.com/blogs/machine-learning/implement-on-behalf-of-token-exchange-for-multi-tenant-agents-with-amazon-bedrock-agentcore-gateway/
[S9]: https://github.com/awslabs/agentcore-samples/tree/main/02-use-cases/02-workflow-automation-agents/it-incident-response-agent
[S10]: https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/example-policies-temporal.html
[S11]: https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/policy-temporal.html
[S12]: https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-get-started-code-deploy.html
[S13]: https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-properties-codecommit-repository-code.html
[S14]: https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-outbound-auth.html
[S15]: https://github.com/aws-samples/sample-native-guardrails-for-bedrock-agentcore
[S16]: https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-interceptors-types.html
[S17]: https://docs.aws.amazon.com/service-authorization/latest/reference/list_bedrock-agentcore.html
[S18]: https://docs.aws.amazon.com/organizations/latest/userguide/services-that-can-integrate-agent-registry.html

## 13. First coding-agent task

Start with Phase 0 and a narrow change that establishes package boundaries and a runnable P1/P2 development fixture. Record actual platform limitations alongside the affected decision, then implement one proven path. Keep new catalog products opt-in until end-to-end acceptance passes. Do not start by globally attaching new denies, weakening the current boundary, or implementing custom RAR semantics.
