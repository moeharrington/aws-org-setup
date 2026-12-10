import { App, CfnOutput, DefaultStackSynthesizer, RemovalPolicy, Stack } from 'aws-cdk-lib';
import * as apigw from 'aws-cdk-lib/aws-apigateway';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as iam from 'aws-cdk-lib/aws-iam';
import { AgentCoreGatewayBaseline, AgentCoreIdentityBinding } from '../../../packages/agentcore-constructs/src';

const account = process.env.LZ_TARGET_ACCOUNT;
const region = process.env.LZ_REGION;
if (!account || !region) throw new Error('Set LZ_TARGET_ACCOUNT and LZ_REGION');

const app = new App();
const name = 'agentcore-e2e-identity';
const stack = new Stack(app, name, {
  env: { account, region },
  synthesizer: new DefaultStackSynthesizer({ qualifier: 'lz' }),
});
iam.PermissionsBoundary.of(stack).apply(iam.ManagedPolicy.fromManagedPolicyName(stack, 'Boundary', 'lz-workload-boundary'));

const pool = new cognito.UserPool(stack, 'Users', {
  selfSignUpEnabled: false,
  removalPolicy: RemovalPolicy.DESTROY,
});
const domain = pool.addDomain('Domain', {
  cognitoDomain: { domainPrefix: `lz-e2e-identity-${account}` },
  managedLoginVersion: cognito.ManagedLoginVersion.NEWER_MANAGED_LOGIN,
});
const read = new cognito.ResourceServerScope({ scopeName: 'read', scopeDescription: 'Read synthetic probe records' });
const resource = pool.addResourceServer('Records', {
  userPoolResourceServerName: 'Wave 4 records',
  identifier: 'https://records.wave4.example',
  scopes: [read],
});
const scope = cognito.OAuthScope.resourceServer(resource, read);
const portalClient = pool.addClient('PortalClient', {
  generateSecret: true,
  oAuth: {
    flows: { authorizationCodeGrant: true },
    scopes: [cognito.OAuthScope.OPENID, scope],
    callbackUrls: [process.env.LZ_CONSENT_CALLBACK_URL ?? 'https://localhost:9443/callback'],
  },
});
const tokenClient = pool.addClient('TokenClient', {
  generateSecret: true,
  oAuth: { flows: { clientCredentials: true }, scopes: [scope] },
});
// The L2 authFlows options do not yet expose Cognito's RFC 8693 delegation flow.
(tokenClient.node.defaultChild as cognito.CfnUserPoolClient).explicitAuthFlows = ['ALLOW_TOKEN_EXCHANGE_DELEGATION'];
// L1: the Cognito module has no ManagedLoginBranding L2.
new cognito.CfnManagedLoginBranding(stack, 'LoginBranding', {
  userPoolId: pool.userPoolId,
  clientId: portalClient.userPoolClientId,
  useCognitoProvidedValues: true,
});
const issuer = `https://cognito-idp.${region}.amazonaws.com/${pool.userPoolId}`;
const portalIdentity = new AgentCoreIdentityBinding(stack, 'PortalIdentity', {
  providerName: `${name}-portal`,
  clientId: portalClient.userPoolClientId,
  clientSecret: portalClient.userPoolClientSecret,
  discoveryUrl: `${issuer}/.well-known/openid-configuration`,
});
const targetIdentity = new AgentCoreIdentityBinding(stack, 'TargetIdentity', {
  providerName: `${name}-target`,
  clientId: tokenClient.userPoolClientId,
  clientSecret: tokenClient.userPoolClientSecret,
  discoveryUrl: `${issuer}/.well-known/openid-configuration`,
  onBehalfOf: {
    grantType: 'TOKEN_EXCHANGE',
    tokenExchangeGrantTypeConfig: { actorTokenContent: 'M2M', actorTokenScopes: [scope.scopeName] },
  },
});
const federationClient = pool.addClient('FederationClient', {
  generateSecret: true,
  oAuth: {
    flows: { authorizationCodeGrant: true },
    scopes: [cognito.OAuthScope.OPENID, scope],
    callbackUrls: [process.env.LZ_FEDERATION_CALLBACK_URL ?? 'https://localhost:9443/callback'],
  },
});
// L1: each Cognito client that uses Managed Login needs its own branding resource.
new cognito.CfnManagedLoginBranding(stack, 'FederationBranding', {
  userPoolId: pool.userPoolId,
  clientId: federationClient.userPoolClientId,
  useCognitoProvidedValues: true,
});
const federationIdentity = new AgentCoreIdentityBinding(stack, 'FederationIdentity', {
  providerName: `${name}-federation`,
  clientId: federationClient.userPoolClientId,
  clientSecret: federationClient.userPoolClientSecret,
  discoveryUrl: `${issuer}/.well-known/openid-configuration`,
});
const gateway = new AgentCoreGatewayBaseline(stack, 'Ingress', {
  gatewayName: name,
  protocol: 'mcp',
  mcpVersions: [agentcore.MCPProtocolVersion.MCP_2025_11_25],
  authorizer: agentcore.GatewayAuthorizer.usingCognito({ userPool: pool, allowedClients: [portalClient] }),
});

const vaultArn = stack.formatArn({ service: 'bedrock-agentcore', resource: 'token-vault', resourceName: 'default' });
const portalRole = new iam.Role(stack, 'PortalRole', {
  assumedBy: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com', {
    conditions: {
      StringEquals: { 'aws:SourceAccount': account },
      ArnLike: { 'aws:SourceArn': stack.formatArn({ service: 'bedrock-agentcore', resource: 'consent-portal', resourceName: '*' }) },
    },
  }),
  inlinePolicies: {
    Portal: new iam.PolicyDocument({ statements: [
      new iam.PolicyStatement({
        actions: ['bedrock-agentcore:GetGateway', 'bedrock-agentcore:GetGatewayTarget', 'bedrock-agentcore:ListGatewayTargets'],
        resources: [gateway.gatewayArn],
      }),
      new iam.PolicyStatement({
        actions: ['bedrock-agentcore:GetOauth2CredentialProvider', 'bedrock-agentcore:ListOauth2CredentialProviders'],
        resources: [vaultArn, portalIdentity.provider.credentialProviderArn, federationIdentity.provider.credentialProviderArn],
      }),
      new iam.PolicyStatement({
        actions: ['bedrock-agentcore:CompleteResourceTokenAuth', 'bedrock-agentcore:GetResourceOauth2Token', 'bedrock-agentcore:GetWorkloadAccessTokenForJWT'],
        resources: ['*'],
      }),
      new iam.PolicyStatement({
        actions: ['secretsmanager:GetSecretValue'],
        resources: [portalIdentity.provider.secretArnPattern, federationIdentity.provider.secretArnPattern],
        conditions: { StringEquals: { 'aws:ResourceTag/aws:secretsmanager:owningService': 'bedrock-agentcore-identity' } },
      }),
    ] }),
  },
});
// L1: the pinned CDK contains no ConsentPortal L2.
const portal = new agentcore.CfnConsentPortal(stack, 'Portal', {
  name,
  executionRoleArn: portalRole.roleArn,
  idpConfig: { credentialProviderArn: portalIdentity.provider.credentialProviderArn, scopes: ['openid', scope.scopeName] },
  sources: [{ type: 'agentcore-gateway', identifier: gateway.gatewayId }],
});

const clientRole = new iam.Role(stack, 'TokenCaller', { assumedBy: new iam.AccountPrincipal(account) });
targetIdentity.grantTokenRetrieval(clientRole);

if (process.env.LZ_FEDERATION_CALLBACK_URL && process.env.LZ_CONSENT_CALLBACK_URL) {
  const origin = new URL(process.env.LZ_CONSENT_CALLBACK_URL).origin;
  const api = new apigw.RestApi(stack, 'OAuthRecords', { cloudWatchRole: false });
  const authorizer = new apigw.CognitoUserPoolsAuthorizer(stack, 'RecordsAuth', { cognitoUserPools: [pool] });
  api.root.addResource('record').addMethod('GET', new apigw.MockIntegration({
    requestTemplates: { 'application/json': '{"statusCode": 200}' },
    integrationResponses: [{
      statusCode: '200',
      responseTemplates: { 'application/json': '{"record":"wave4-synthetic"}' },
    }],
  }), {
    authorizer,
    authorizationType: apigw.AuthorizationType.COGNITO,
    authorizationScopes: [scope.scopeName],
    methodResponses: [{ statusCode: '200' }],
  });
  gateway.addOpenApiTool('records', {
    apiSchema: agentcore.ApiSchema.fromInline(stack.toJsonString({
      openapi: '3.0.3',
      info: { title: 'Wave 4 synthetic records', version: '1.0.0' },
      servers: [{ url: api.url }],
      paths: {
        '/record': {
          get: {
            operationId: 'get_record', description: 'Return a synthetic record',
            responses: { 200: { description: 'Synthetic JSON record' } },
          },
        },
      },
    })),
    credentialProvider: federationIdentity.provider.asGatewayCredentialProvider({
      grantType: 'AUTHORIZATION_CODE',
      defaultReturnUrl: `${origin}/connect/callback`,
      scopes: [scope.scopeName],
    }),
  });
  gateway.permitScope('read-records', 'records', ['get_record'], scope.scopeName);
  new CfnOutput(stack, 'RecordApi', { value: api.urlForPath('/record') });
}

new CfnOutput(stack, 'PortalId', { value: portal.attrConsentPortalId });
new CfnOutput(stack, 'PortalUrl', { value: portal.attrPortalUrl });
new CfnOutput(stack, 'PoolId', { value: pool.userPoolId });
new CfnOutput(stack, 'CognitoDomain', { value: domain.baseUrl() });
new CfnOutput(stack, 'PortalClientId', { value: portalClient.userPoolClientId });
new CfnOutput(stack, 'TokenClientId', { value: tokenClient.userPoolClientId });
new CfnOutput(stack, 'TokenCallerRoleArn', { value: clientRole.roleArn });
new CfnOutput(stack, 'ProviderName', { value: targetIdentity.provider.oAuth2CredentialProviderName });
new CfnOutput(stack, 'WorkloadName', { value: targetIdentity.workloadIdentity.workloadIdentityName });
new CfnOutput(stack, 'FederationCallbackUrl', { value: federationIdentity.provider.callbackUrl! });
new CfnOutput(stack, 'GatewayUrl', { value: gateway.gatewayUrl! });
