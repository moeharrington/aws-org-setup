# Shipping a team app to production

Each team has four AWS accounts: `<team>-dev`, `<team>-stg`, `<team>-prd` and `<team>-tooling`. Your code lives in a
CodeCommit repository in tooling. A pipeline there deploys your CDK app to dev on every push, and to stg and prd after
an approval. Only in dev can people change things by hand; stg, prd and tooling are read-only except for running the
pipeline.

Sign in at https://d-9066647fd4.awsapps.com/start (region `us-east-1`).

| Access level | Where | Can |
| --- | --- | --- |
| Viewer | all team accounts | read resources, stacks, pipelines, logs and costs |
| Deployer | all team accounts | Viewer + create repositories and pipelines, push code, approve and retry pipeline stages |
| DevPowerUser | dev only | change almost anything by hand (roles must keep the permissions boundary) |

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
| Deploy only to `LZ_TARGET_ACCOUNT` in `us-east-1` | Each stage can only use its own account's CDK roles, and only `us-east-1` is bootstrapped. |
| Every IAM role carries the `lz-workload-boundary` permissions boundary | Enforced by policy; the `cdk.json` context above adds it for you. |
| No IAM users, access keys or console passwords | Use roles. |
| No names starting with `lz-`, `cdk-lz-` or `StackSet-lz-` (stacks, roles), and no SSM parameters under `/lz/` or `/cdk-bootstrap/lz/` | These belong to the platform. CDK derives role names from the stack name, so a stack called `lz-…` fails. |
| No Docker: no `DockerImageAsset`, container image assets or Docker bundling | The build has no Docker. Use `Code.fromAsset(...)`, or `NodejsFunction` with `esbuild` in `devDependencies`. |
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
