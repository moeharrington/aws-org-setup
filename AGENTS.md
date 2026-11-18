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
