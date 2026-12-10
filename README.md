# Shipping a team app to production

Each team has four AWS accounts: `<team>-dev`, `<team>-stg`, `<team>-prd` and `<team>-tooling`. Your code lives in a
CodeCommit repository in tooling. A pipeline there deploys your CDK app to dev on every push, and to stg and prd after
an approval. Team operators make direct workload changes in dev. Deployments to stg and prd go through the pipeline,
and tooling operators manage source and pipelines through their assigned roles.

Sign in at https://d-9066647fd4.awsapps.com/start (region `us-east-1`).

| Access level | Where | Can |
| --- | --- | --- |
| Viewer | all team accounts | read resources, stacks, pipelines, logs and costs |
| Deployer | all team accounts | Viewer + create repositories and pipelines, push code, approve and retry pipeline stages |
| DevPowerUser | dev only | change almost anything by hand (roles must keep the permissions boundary) |

## Sandbox scope and trade-offs

- **Account layout.** The sandbox uses five accounts. The original AWS Organizations account quota led us to consolidate
  log archive and security tooling in the management account and keep separate Dev, Stg, Prd, and tooling accounts.
  The consolidated functions share the management account's administrative boundary. Dedicated Log Archive and
  Security Tooling accounts are the production design to revisit. [AWS management account guidance](https://docs.aws.amazon.com/organizations/latest/userguide/orgs_best-practices_mgmt-acct.html)
- **Availability and recovery.** The sandbox uses one Region (`us-east-1`) and one Availability Zone per team VPC
  to control costs. A temporary Dev pilot verified independent deployments in Virginia and Oregon, including private
  connectivity in two Oregon zones. Some starter DynamoDB tables are deleted with their stacks. A production rollout
  needs workload retention and recovery targets. [Pilot evidence](docs/agentcore/phase0-evidence.md#regional-workload-pilot-2026-12-10) · [Starter data lifecycle](starters/agentcore/approval-agent/bin/app.ts)
- **Audit coverage and retention.** The organization trail records management events. The sandbox uses a three-day
  S3 expiry for CloudTrail and Config logs and a one-day CloudTrail compliance lock to keep storage costs low.
  AgentCore Config checks cover selected resources and run on demand. [Security baseline](lib/security-baseline-stack.ts) · [Config coverage](docs/agentcore/phase0-evidence.md#decisions)
- **Release approvals.** The sandbox demonstrates a minimal set of personas. Deployer can both push and approve.
  The permission model can add dedicated author and approver roles when independent approval is required. [Permission sets](lib/identity-center-stack.ts)
- **AgentCore validation.** The end-to-end tests use synthetic workloads in real AWS accounts. Runtime validation
  ends in Dev because Stg and Prd have zero Runtime quota. The Gateway/MCP pattern was verified through Prd.
  [Rollout evidence](docs/agentcore/phase0-evidence.md#pass-1-2026-12-04)
- **Identity providers.** The examples use Cognito. AgentCore can use a compatible OAuth 2.0/OIDC provider that
  supplies the issuer, claims, and flows the workload expects. IAM Identity Center can federate workforce sign-in
  to the organization's IdP. [AgentCore identity](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/inbound-jwt-authorizer.html) · [Identity Center federation](https://docs.aws.amazon.com/singlesignon/latest/userguide/manage-your-identity-source-idp.html)
- **Source and delivery.** CodeCommit and CodePipeline were chosen for fast iteration. GitHub repositories and
  GitHub Actions can take their place with updated catalog/CDK constructs and AWS role trust. Automatic creation
  or seeding of GitHub repositories may need a custom resource. [GitHub Actions AWS federation](https://docs.github.com/en/actions/how-tos/secure-your-work/security-harden-deployments/oidc-in-aws)

## 1. Create a repository and a pipeline (once per app)

As **Deployer** in `<team>-tooling`, open **Service Catalog → Products**:

1. **lz-repository**: `RepositoryName` is 2–63 lowercase letters, digits and hyphens, starting with a letter (don't start
   it with `lz-`). Its output `CloneUrlHttp` is the clone URL. The repository starts empty.
2. **lz-pipeline**: `RepositoryName` is the same name. `BranchName` (default `main`) is the branch that triggers the
   pipeline. Leave the two check parameters empty for now ([check stages](#optional-check-stages)).

The pipeline's first run fails at **Source** until the branch exists. That is expected; your first push starts a new run.

## 2. Clone and push

```ini
# ~/.aws/config
[sso-session lz]
sso_start_url = https://d-9066647fd4.awsapps.com/start
sso_region = us-east-1
sso_registration_scopes = sso:account:access

[profile <team>-tooling]
sso_session = lz
sso_account_id = <tooling account id>
sso_role_name = Deployer
region = us-east-1
```

```sh
aws sso login --profile <team>-tooling
git config --global credential.helper '!aws codecommit credential-helper $@'
git config --global credential.UseHttpPath true
export AWS_PROFILE=<team>-tooling
git clone https://git-codecommit.us-east-1.amazonaws.com/v1/repos/<repository>
```

## 3. What the repository must contain

Each stage runs this in the repository root, on Node.js 24:

```sh
npm ci
npx cdk deploy --all --require-approval never
```

So the repository root must be a Node.js CDK app (TypeScript or JavaScript):

- **`package.json` and `package-lock.json`** (`npm ci` needs the lockfile). Put `aws-cdk-lib` and `constructs` in
  `dependencies`, and the CDK CLI (`aws-cdk`) plus whatever runs your app (e.g. `tsx`) in `devDependencies`.
- **`cdk.json`** with the landing zone's bootstrap qualifier and permissions boundary:

  ```json
  {
    "app": "npx tsx bin/app.ts",
    "context": {
      "@aws-cdk/core:bootstrapQualifier": "lz",
      "@aws-cdk/core:permissionsBoundary": { "name": "lz-workload-boundary" }
    }
  }
  ```

  Other context keys, such as the feature flags from `cdk init`, are fine to add.

- **Stacks that take their account and region from the pipeline**, and use `LZ_STAGE` for per-stage settings:

  ```ts
  const app = new App();
  const stage = process.env.LZ_STAGE ?? 'local'; // dev | stg | prd
  new OrdersStack(app, 'Orders', {
    stackName: 'orders-api',
    env: { account: process.env.LZ_TARGET_ACCOUNT, region: process.env.LZ_REGION },
    memorySize: stage === 'prd' ? 1024 : 256,
  });
  ```

Every stack in the app is deployed to every stage. Check that the app synthesizes before you push:

```sh
LZ_TARGET_ACCOUNT=111111111111 LZ_REGION=us-east-1 LZ_STAGE=dev npx cdk synth
```

If you use context lookups (e.g. `Vpc.fromLookup`), commit `cdk.context.json`.

## 4. Rules that make a deployment fail

| Rule | Why |
| --- | --- |
| Catalog pipelines deploy to `LZ_TARGET_ACCOUNT` in the home Region | Each stage can only use its own account's CDK roles. [Direct Dev deploys can use an opt-in Region](#8-optional-workload-regions-and-availability-zones). |
| Every IAM role carries the `lz-workload-boundary` permissions boundary | Enforced by policy; the `cdk.json` context above adds it for you. |
| No IAM users, access keys or console passwords | Use roles. |
| No names starting with `lz-`, `cdk-lz-` or `StackSet-lz-` (stacks, roles), and no SSM parameters under `/lz/` or `/cdk-bootstrap/lz/` | These belong to the platform. CDK derives role names from the stack name, so a stack called `lz-…` fails. |
| Build Docker images as CDK assets with `lz-container-pipeline` v2 | CDK uses the app's declared Docker context. Standard and ZIP pipelines are Docker-free. Use `Code.fromAsset(...)` or `NodejsFunction` with `esbuild` for ZIP assets. |
| Each stage's build finishes within 30 minutes | It runs on a small ARM (Graviton) Linux build machine with Node.js 24. |

## 5. How a change reaches production

```mermaid
flowchart LR
  push[push to main] --> Source --> pre["PreDeployChecks (optional)"] --> Dev --> post["PostDevChecks (optional)"]
  post --> sa{{approve}} --> Stg --> pa{{approve}} --> Prd
```

- The same commit moves through all stages; its id is in `COMMIT_ID`.
- **Approve:** as Deployer in `<team>-tooling`, open **CodePipeline → your pipeline → Stg (or Prd) → Review → Approve**.
  Viewers can't approve.
- **When a stage fails:** push a fix, or choose **Retry** on the stage. Build logs are in CloudWatch Logs in tooling:
  log group `/lz/pipelines/<repository>`, one stream per stage, kept 7 days.
- Removing a stack from the app doesn't delete it from the accounts. Delete it by hand in dev; ask the platform team
  for stg and prd.

Environment variables in every build:

| Variable | Deploy stages | Check stages |
| --- | --- | --- |
| `LZ_STAGE` | `dev`, `stg`, `prd` | `pre-deploy-checks`, `post-dev-checks` |
| `LZ_TARGET_ACCOUNT` | the stage's account id | – |
| `LZ_REGION` | `us-east-1` | – |
| `COMMIT_ID` | the commit being delivered | the commit being delivered |

### Optional check stages

Add your own steps (linting, SAST, integration tests) as CodeBuild buildspec files in the repository. Turn them on in
**Service Catalog → Provisioned products → your pipeline → Update**:

- `PreDeployChecksBuildspec`, e.g. `checks/pre-deploy.yml`, runs before Dev.
- `PostDevChecksBuildspec`, e.g. `checks/post-dev.yml`, runs after Dev and before the Stg approval.

```yaml
version: 0.2
phases:
  install:
    runtime-versions:
      nodejs: 24
    commands:
      - npm ci
  build:
    commands:
      - npm test
```

A failing check stops the pipeline. Checks get the source code but **no AWS access to any account**. Post-dev checks
can only test what dev exposes publicly (e.g. an HTTPS endpoint with a known URL); they can't read stack outputs.

## 6. Good to know

- **Ending things:** terminating the pipeline product deletes the pipeline only. Terminating the repository product
  keeps the repository; ask the platform team to delete it.
- **Costs:** Viewers and Deployers see each account's costs under **Billing and Cost Management** and in
  **Cost Explorer**. Each account has a $10/month budget ($40 for team-a-dev) that alerts the platform team.

## 7. AgentCore patterns and operations

In AgentCore-enabled teams (`config/agentcore.ts`), Deployers provision individual starter products in `<team>-tooling`
and **lz-vpc-endpoint** instances in workload accounts that need private AWS service access from `lz-vpc`.

| Catalog product | Use when | Supported profile & boundaries |
| --- | --- | --- |
| `lz-governed-mcp` (P1) | Publishing approved read-only tools to agent or IDE callers | IAM-authenticated MCP Gateway (`ENFORCE`), Cedar `permitRoles`, prompt-attack guardrail (`forbidPromptAttacks`), Lambda tool with no resource policy. Publishes tools only (no prompts/resources/sampling). |
| `lz-user-context-agent` (P2) | Interactive agent where tool/data access depends on the signed-in user | Cognito user pool in `us-east-1` with separate resource-server audiences; `Users` HTTP Gateway exchanges user tokens (secret in Secrets Manager) into `UserTools` MCP Gateway tokens; request interceptor injects `sub` into an unforgeable header checked by the tool. |
| `lz-event-driven-agent` (P3) | Approved SNS events starting bounded work under an application identity | SNS → Trigger Lambda (schema validation, DynamoDB idempotency/status table `event-driven-agent-status`, 7-day TTL, SQS DLQ `event-driven-agent-dlq`) → IAM HTTP Gateway → VPC Python 3.13 Runtime → IAM MCP Gateway → Lambda tool. |
| `lz-approval-agent` (P4) | Sensitive actions requiring an authenticated human decision before single-use execution | Agent Runtime proposes `PENDING` items (`payloadSha256`, ≤24h TTL) in `approval-agent-requests` with zero IAM/Cedar execution access; Cognito `approvers` group records `APPROVED`/`REJECTED` bound to verified `sub`; `ExecutorRole` runs an ACID `TransactWriteItems` `APPROVED → EXECUTED` transition into `approval-agent-ledger`. |

### Network, shared package registry, packaging, and promotion

- **One platform VPC per enabled Region:** the landing zone provisions `lz-vpc` (isolated subnets, free S3 gateway endpoint,
  shared Runtime security group `/lz/network/runtime-security-group-id`). Teams cannot create or alter VPCs
  (`lz-network-guardrails`). Under **lz-account-services**, Deployers provision **lz-vpc-endpoint** (`Service`:
  `bedrock-runtime`, `bedrock-agentcore.gateway`, `logs`, `secretsmanager`, `ssm`, `sts`, `sqs`, `sns`, `events`,
  `kms`, `ecr.api`, `ecr.dkr`; ~$7/month per endpoint). P2/P3 Runtimes need `bedrock-runtime` and
  `bedrock-agentcore.gateway`.
- **Shared `@lz/*` npm registry (`lz-package-registry`):** management hosts CodeArtifact domain `lz` / repository
  `packages`, readable across the org (`aws:PrincipalOrgID`). Pipelines authenticate `@lz` automatically before
  `npm ci`; locally, run `aws codeartifact login --tool npm --namespace @lz --domain lz --domain-owner 537184156408 --repository packages --region us-east-1 --profile team-a-dev`.
- **Deterministic ZIP promotion:** each AgentCore starter product adds a platform-owned **Package** stage before **Dev**
  that validates `cdk.json` and synthesized templates (rejecting team VPCs, non-VPC Runtimes, and unguarded Gateways),
  builds `agent/_bundle` once per commit, and writes `release-manifest.json` (`commitId` + `agentBundleSha256`),
  verified by every deploy stage before `cdk deploy`.
- **ARM64 container assets:** use `new AgentCoreRuntimeBaseline(..., { runtimeName, container: { directory: 'agent' } })` with
  `@lz/agentcore-constructs` 0.4.1 or later and the opt-in `lz-container-pipeline` v2. The directory is the app's Docker
  context and can be anywhere in its repository.
  Each approved stage validates its synthesized assembly, then `cdk deploy --app cdk.out` builds and publishes the
  ARM64 asset. CDK uses the asset's source and build settings to generate the tag in the target account's immutable
  bootstrap ECR repository. Each account builds from the same source revision and may produce a different image digest.
  Provision `ecr.api` and `ecr.dkr` in the workload VPC. The existing S3 gateway endpoint serves the image layers.
  Docker is enabled on the container pipeline's deploy projects.
- **Delegated Cognito tokens:** use an Essentials or Plus pool with Managed Login v2 and enable
  `ALLOW_TOKEN_EXCHANGE_DELEGATION` on the confidential exchange client. Request a registered downstream audience
  and only the scopes the user token and exchange client both allow. `AgentCoreIdentityBinding` scopes the workload-token,
  credential-provider and Secrets Manager grants to the paired identity and provider. The downstream service checks
  the issued token's audience, scope, user `sub` and intermediary `act` claim.
- **Hosted user consent:** set the Gateway's MCP version to `2025-11-25` or later. Register the portal's `/callback`
  on the primary IdP client and the outbound provider's generated callback on the separate resource client. Configure
  the target with `AUTHORIZATION_CODE` and the portal's `/connect/callback` as its return URL.
- **AgentCore Runtime is Dev-only in this landing zone:** Stg and Prd have a zero Runtime quota (`L-F4575653`). Deploy
  Runtime-based agents in `team-a-dev` and leave their Stg and Prd approval gates unapproved. Gateway/MCP workloads
  that do not create a Runtime, including `lz-governed-mcp`, can use the usual Stg and Prd approvals.

### Upgrading, rollback, incident response, and retention

- **Catalog & library upgrades:** updating a provisioned starter product updates only its delivery pipeline; CodeCommit
  `Code.S3` runs only on initial repository creation, so team commits are never overwritten. Platform publishes new
  `@lz/agentcore-constructs` versions via `npm run publish:constructs`; teams bump `"@lz/agentcore-constructs"` in
  `package.json`, run `npm install --package-lock-only`, and push to `main`. Starter products at v5 pin `0.5.0` and use the native CDK baseline subclasses.
- **Rollback & disable/revoke:** re-run a prior pipeline execution or revert the commit on `main` to roll back. For
  immediate containment, remove or forbid the caller in the gateway's `PolicyEngine` (takes effect in ~1–3s) or rotate
  the P2 `ExchangeClientSecret` in Secrets Manager (`UpdateSecret` / redeploy).
- **DLQ replay (P3):** failed trigger invocations record `status = FAILED` in `event-driven-agent-status` and land on
  `event-driven-agent-dlq`. After fixing the cause, republish the inner SNS `Message` payload to `event-driven-agent-events`;
  `ConditionExpression` (`attribute_not_exists(id) OR status = FAILED`) allows `FAILED` items to re-run while skipping
  `IN_PROGRESS` and `SUCCEEDED` duplicates.
- **Compliance & telemetry:** `lz-agentcore-security-changes` in each enabled account forwards AgentCore control-plane
  and Config-recorder CloudTrail mutations to `lz-alerts`. `lz-agentcore-guardrails` enforces VPC mode on Runtimes,
  Code Interpreters, and Browsers (blocking non-VPC AWS built-in tools) and restricts `bedrock:InvokeModel*` to
  `APPROVED_BEDROCK_MODELS` (`config/agentcore.ts`). `@lz/agentcore-constructs` also provides `AgentCoreMemoryBaseline`
  (`memoryActorId` isolation, 7-day default expiry), `AgentCoreCodeInterpreterBaseline` (VPC-isolated), `AgentCoreGatewayBaseline` adapters
  for IAM-authenticated API Gateway REST APIs (`addApiGatewayTool`), OpenAPI schemas (`addOpenApiTool`), and remote MCP
  servers (`addMcpServerTarget`), cross-account `permitRoles` (with automatic scoped Gateway `ResourcePolicy` +
  `grantInvokeByArn`), and governed A2A supervisor-to-specialist delegation (`delegateToRuntime` + `acceptDelegation`
  propagating `Correlation-Id` and bounded `Agent-Hop` budgets across separate `Ingress` and `Specialists` HTTP
  gateways). Run `npm run scan:agentcore` from management (`lz-admin`) to evaluate AC-01, AC-02, AC-03, and AC-06 across
  enabled accounts.
- **Retention & budgets:** PoC defaults use 3-day Config/CloudTrail retention, 7-day gateway/Lambda/DynamoDB TTL
  retention, and $10/$40 monthly budgets (alerts, not hard caps). Confirm production log retention and budget sizing
  before wider workload onboarding. Terminate a starter product to delete the pipeline while retaining the repository;
  workload stacks and Runtime log groups (`/aws/bedrock-agentcore/runtimes/*`) are deleted in the target account.

## 8. Optional workload Regions and Availability Zones

Set `homeNetwork` in [the landing zone config](config/landing-zone.ts) to add isolated subnets in the home Region.
Keep the existing subnets in order when adding new ones. For an additional Region, add a `regionalWorkloads` entry
with the team, environment, Region, VPC CIDR, and one subnet per Availability Zone ID. The management stack
`lz-regional-workload-baseline` provisions the regional CDK bootstrap and private network for that environment.
AgentCore Runtime and Code Interpreter use the shared Runtime security group. In CDK, set `availabilityMode` to
`single-az` for the first platform subnet or `multi-az` for the first two. Multi-AZ requires two supported isolated
subnets in the target account and Region. Omitting the setting with the platform VPC uses every configured subnet.
CDK workloads that import the VPC with `accountVpc` should pass the account's Availability Zone names in the configured
subnet order when using multiple subnets.

Runtime-backed Service Catalog starters offer `AvailabilityMode` and default to `single-az`. For direct
Dev deployment of a starter, pass `-c availabilityMode=multi-az` to CDK when the target has two supported subnets.
Direct Dev deployments use `LZ_REGION` and the regional bootstrap. The home Region hosts the catalog, team pipelines,
and AgentCore Config rules. Regional service rollouts, recovery, and application data replication have their own design
and validation. [AgentCore supported Availability Zones](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/agentcore-vpc.html#supported-availability-zones)
