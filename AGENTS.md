# Agent notes

| Account | How to deploy | Ask first? |
| --- | --- | --- |
| `<team>-dev` | `cdk deploy` directly while actively developing ([below](#iterating-in-dev)) | No |
| `<team>-stg`, `<team>-prd` | Only through the team pipeline: push to its branch, then approve the Stg/Prd stage | Yes, before the push and before each approval |
| Management (this repo) | `cdk deploy` directly with the `lz-admin` profile; it's the exception and has no pipeline | Yes |

Ask before every push, wherever it goes.

## Iterating in dev

While actively developing, deploy CDK apps to a `<team>-dev` account directly with `cdk deploy`. Don't push to or run
the team pipeline just to get a change into dev: it's slower and CodePipeline/CodeBuild cost money. Use the pipeline only to promote to stg/prd or
to test the pipeline itself. Direct deploys only work in dev; SCPs block them in stg, prd and tooling.

Use the Deployer role in the dev account. Like the pipeline, it deploys through the account's `cdk-lz-*` roles:

```ini
# ~/.aws/config
[profile team-a-dev]
sso_session = lz
sso_account_id = 704428125865
sso_role_name = Deployer
region = us-east-1
```

```sh
aws sso login --profile team-a-dev
LZ_STAGE=dev LZ_TARGET_ACCOUNT=704428125865 LZ_REGION=us-east-1 npx cdk deploy --all --profile team-a-dev
```

The app's `cdk.json` needs the `lz` bootstrap qualifier and the `lz-workload-boundary` permissions boundary
([README.md](README.md#3-what-the-repository-must-contain)).

## CDK constructs

- If `aws-cdk-lib` has an L2 (or an L2 helper such as `configureLoggingDelivery`) for a resource, use it. Don't drop to the L1 because one property is missing; keep the L2 and patch that property through its `node.defaultChild` (typed L1 setters first, then `addPropertyOverride` / `addPropertyDeletionOverride`).
- Use an L1 only when there is no L2, or the L2 can't model the case at all (e.g. a target kind outside its enum, a resource that must be conditional on a template parameter, or an L2 that adds policy you can't remove). Say why in one comment line.
- Never use `CfnResource` when a typed `Cfn*` class exists.
- Before writing an L1, check the module's L2s in `node_modules/aws-cdk-lib/<module>/lib/*.d.ts`; your memory of what exists is likely out of date.

## Governance model

Teams may build what they like within these layers:

1. An SCP on a native condition key, where one exists.
2. Otherwise an AWS Config organization rule. It is deployed from management and the admin runs it on demand. It detects; it does not block.
3. Constructs make the compliant configuration the default.
4. A resource too critical for teams to create is denied to Deployer by SCP and provided through Service Catalog. None for AgentCore yet.
5. Everything else is team responsibility.

Don't propose tag-based locks or a platform release path; both were piloted and rejected.

## Current work

AgentCore enablement. Status is the checkboxes in section 9 of
[agentcore-enablement-plan-sandbox.md](agentcore-enablement-plan-sandbox.md); findings, decisions and lessons are in
[docs/agentcore/phase0-evidence.md](docs/agentcore/phase0-evidence.md). Tick a box only when its evidence is recorded.

## Gotchas

- The user runs `aws sso login --profile lz-admin` (management, PlatformAdmin) or `--profile team-a-dev` (Deployer).
  Deployer acts only through CloudFormation; for manual cleanup in a member account, assume
  `OrganizationAccountAccessRole` from `lz-admin`.
- Before a management deploy, create and read the change set:
  `npx cdk deploy <stack> --exclusively --method=prepare-change-set --require-approval never --profile lz-admin`.
  Pointing a create-only property (e.g. `AWS::SSO::Assignment` `PrincipalId`) at a different expression replaces the
  resource even when the value is unchanged, and replacing an assignment removes the access.
- Catalog product versions are locked: any template change needs a new version in `product-stack-snapshots/`.
- Shared `@lz/*` packages live in CodeArtifact (`lz/packages`, `lz-package-registry` stack); publish new construct
  versions with `npm run publish:constructs`, then `npm run build:starters -- --lockfiles`.
- Team stack names must not start with `lz-`; the SCPs protect that prefix.
- `npm run verify:agentcore:e2e` needs the three starters (`starters/agentcore/*`) deployed in `team-a-dev` (`stg`/`prd`
  verification is skipped while AWS sub-account Runtime quotas remain `0.0`). It creates and deletes synthetic Cognito
  users and short-lived `agentcore-e2e-*` stacks.
