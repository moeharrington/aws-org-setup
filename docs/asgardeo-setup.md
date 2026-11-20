# Asgardeo → IAM Identity Center setup

Use this to (re)connect an Asgardeo org, e.g. after the trial expires. The AWS side (Identity Center instance, permission sets, account assignments, existing users) is kept; only the IdP is swapped.

## 1. SAML sign-in

1. **AWS** IAM Identity Center → Settings → Identity source → Actions → **Manage authentication** → download the **service provider metadata**. (First-time setup: Actions → Change identity source → External identity provider.)
2. **Asgardeo** Applications → New Application → Traditional Web Application → SAML → File based → upload the AWS metadata.
   - Protocol tab: **Sign SAML responses** on.
   - User Attributes tab: add **Username** (mandatory), Subject = **Username**.
   - Info tab: download the **IdP metadata**.
3. **AWS** Manage authentication → edit IdP metadata → upload the Asgardeo IdP metadata (certificate must be PEM).

If sign-in ends in "Something went wrong" (400 at `/platform/saml/acs/...`), check that the user is **enabled** (section 2, step 6), that **Sign SAML responses** is on, and that the username matches exactly.

## 2. User provisioning (SCIM)

1. **AWS** Settings → Automatic provisioning: copy the **SCIM endpoint**; if you don't have the token, **Generate token** (shown once, valid 1 year).
2. **Asgardeo** User Attributes & Stores → Attributes → **Display Name** → Administrator Console: tick **Display** and **Required**. Identity Center rejects users without a display name.
3. **Asgardeo** Connections → New Connection → Outbound Provisioning Connection → **SCIM2**:
   - Authentication Mode: **Bearer**, Access Token: the AWS token
   - User Endpoint: `<SCIM endpoint>/Users`, Group Endpoint: `<SCIM endpoint>/Groups`
4. **Asgardeo** Login & Registration → Provisioning Settings → Outbound Provisioning Configuration → **New Provisioner** → the connection above + SCIM2. The connection alone does nothing, and app-level provisioning does not fire for users created in the Console.
5. **Asgardeo** create users *after* step 4 with username, first name, last name, display name and email. Existing users are not pushed retroactively; delete and re-create them.
6. **Enable each new user.** Asgardeo doesn't send `active`, so Identity Center creates the user **disabled** and every sign-in fails with "Something went wrong". Enable it via SCIM:

   ```bash
   USER_ID=$(AWS_PROFILE=lz-mgmt aws identitystore get-user-id --region us-east-1 --identity-store-id <store-id> \
     --alternate-identifier '{"UniqueAttribute":{"AttributePath":"userName","AttributeValue":"<username>"}}' --query UserId --output text)
   ( set -a; . ~/.config/lz/scim.env; set +a; curl -sS -X PATCH "$SCIM_ENDPOINT/Users/$USER_ID" \
     -H "Authorization: Bearer $SCIM_TOKEN" -H 'Content-Type: application/scim+json' -w 'HTTP %{http_code}\n' -o /dev/null \
     -d '{"schemas":["urn:ietf:params:scim:api:messages:2.0:PatchOp"],"Operations":[{"op":"replace","path":"active","value":true}]}' )
   ```

The username must match `identityCenter.users[].userName` in [config/landing-zone.ts](../config/landing-zone.ts). Users that already exist in Identity Center with the same username keep working (SAML matches on username); Asgardeo will log a 409 conflict for them, which is expected.

## 3. Verify

```bash
npm run verify:identity-center
```

If a user is missing, check what AWS received (CloudTrail lags ~10 min). No events means Asgardeo never sent anything (step 2.4/2.5); an error message names the problem.

```bash
AWS_PROFILE=lz-mgmt aws cloudtrail lookup-events --region us-east-1 \
  --lookup-attributes AttributeKey=EventSource,AttributeValue=identitystore-scim.amazonaws.com \
  --query 'Events[].CloudTrailEvent' --output text \
  | grep -o '"eventTime":"[^"]*"\|"eventName":"[^"]*"\|"errorMessage":"[^"]*"'
```

## 4. AgentCore probe OIDC (Phase 0b)

Two apps keep the two gateway audiences apart: users get agents-audience tokens from app 1, and only the users-gateway interceptor, which holds app 2's secret, can exchange them for tools-audience tokens. Settings live in [test/agentcore-probe/identity.ts](../test/agentcore-probe/identity.ts).

1. **API resources** (Console → API Resources → New API Resource). Turn **Requires authorization** off on both:
   - Identifier `urn:agentcore-probe:agents`, scope `agents:invoke`
   - Identifier `urn:agentcore-probe:tools`, scope `records:read`
2. **App 1 `agentcore-probe-client`** (Standard-Based Application → OIDC):
   - Protocol: grant types **Password** and **Refresh Token**; access token type **JWT**; user access token expiry **120** s (the expiry test skips above 300 s).
   - API Authorization: authorize the agents API with `agents:invoke`.
3. **App 2 `agentcore-probe-exchange`** (Standard-Based Application → OIDC):
   - Protocol: grant type **Token Exchange**; access token type **JWT**.
   - API Authorization: authorize the tools API with `records:read`.
4. **Users** alice and bob (User Management → Users), e.g. `<you>+probe-alice@<domain>`, with passwords. SCIM (section 2) also pushes them into Identity Center, disabled and without assignments. Don't enable them.
5. Put both **client IDs** in `asgardeo.clientAppId` / `asgardeo.exchangeAppId` in identity.ts. These are public identifiers.
6. **Local test credentials**, never committed:

   ```bash
   install -m 600 /dev/null ~/.config/lz/agentcore-probe.env
   cat > ~/.config/lz/agentcore-probe.env <<'EOF'
   ASGARDEO_CLIENT_SECRET=<app 1 client secret>
   ALICE_USERNAME=<alice username>
   ALICE_PASSWORD=<alice password>
   BOB_USERNAME=<bob username>
   BOB_PASSWORD=<bob password>
   EOF
   ```

7. Deploy the probe ([AGENTS.md](../AGENTS.md#iterating-in-dev)). Then set **app 2's secret** in Secrets Manager. The stack creates the secret with a random placeholder, and the Deployer role can't write it, so use a team-a-dev DevPowerUser profile or the console:

   ```bash
   read -rs SECRET && aws secretsmanager put-secret-value --profile <team-a-dev DevPowerUser> --region us-east-1 \
     --secret-id agentcore-probe/asgardeo-exchange --secret-string "$SECRET"; unset SECRET
   ```

8. Verify: `npm run verify:agentcore:identity`.
