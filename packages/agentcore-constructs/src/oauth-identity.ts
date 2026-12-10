import { ArnFormat, Stack, type SecretValue } from 'aws-cdk-lib';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';

export interface AgentOAuthIdentityProps {
  readonly providerName: string;
  readonly clientId: string;
  /** Keep out of plaintext source: pass a Cognito `userPoolClientSecret` or Secrets Manager dynamic reference. */
  readonly clientSecret: SecretValue;
  /** OIDC discovery URL (`https://.../.well-known/openid-configuration`). */
  readonly discoveryUrl?: string;
  /** Static RFC 8414 OAuth2 server metadata when no discovery URL is used. */
  readonly authorizationServerMetadata?: agentcore.OAuth2AuthorizationServerMetadata;
  /** Optional RFC 8693 / RFC 7523 On-Behalf-Of (OBO) configuration when the IdP supports standard token exchange. */
  readonly onBehalfOf?: agentcore.CfnOAuth2CredentialProvider.OnBehalfOfTokenExchangeConfigProperty;
  /** Optional return URLs permitted for 3-legged OAuth (`USER_FEDERATION`) flows on the paired `WorkloadIdentity`. */
  readonly allowedReturnUrls?: string[];
  /** Optional explicit `WorkloadIdentity` name (`<providerName>_workload` by default). */
  readonly workloadIdentityName?: string;
}

/**
 * Pairs a Token Vault `OAuth2CredentialProvider` with a scoped `WorkloadIdentity` (AC-04) so designated workloads or
 * gateways retrieve M2M, 3LO (`USER_FEDERATION`), or RFC 8693 OBO tokens without exposing client secrets to agent code
 * or granting control-plane admin.
 */
export class AgentOAuthIdentity extends Construct {
  readonly provider: agentcore.OAuth2CredentialProvider;
  readonly workloadIdentity: agentcore.WorkloadIdentity;

  constructor(scope: Construct, id: string, props: AgentOAuthIdentityProps) {
    super(scope, id);
    const cleanName = props.providerName.replace(/-/g, '_');
    this.provider = agentcore.OAuth2CredentialProvider.usingCustom(this, 'Provider', {
      oAuth2CredentialProviderName: cleanName,
      clientId: props.clientId,
      clientSecret: props.clientSecret,
      discoveryUrl: props.discoveryUrl,
      authorizationServerMetadata: props.authorizationServerMetadata,
    });
    if (props.onBehalfOf) {
      const cfn = this.provider.node.defaultChild as agentcore.CfnOAuth2CredentialProvider;
      const config = cfn.oauth2ProviderConfigInput as agentcore.CfnOAuth2CredentialProvider.Oauth2ProviderConfigInputProperty;
      const custom = config.customOauth2ProviderConfig as agentcore.CfnOAuth2CredentialProvider.CustomOauth2ProviderConfigInputProperty;
      cfn.oauth2ProviderConfigInput = {
        ...config,
        customOauth2ProviderConfig: { ...custom, onBehalfOfTokenExchangeConfig: props.onBehalfOf },
      };
    }
    this.workloadIdentity = new agentcore.WorkloadIdentity(this, 'WorkloadIdentity', {
      workloadIdentityName: (props.workloadIdentityName ?? `${cleanName}_workload`).replace(/-/g, '_'),
      allowedResourceOauth2ReturnUrls: props.allowedReturnUrls,
    });
  }

  get providerArn(): string {
    return this.provider.credentialProviderArn;
  }

  get providerName(): string {
    return this.provider.oAuth2CredentialProviderName;
  }

  get callbackUrl(): string | undefined {
    return this.provider.callbackUrl;
  }

  get workloadIdentityName(): string {
    return this.workloadIdentity.workloadIdentityName;
  }

  /** The generated Secrets Manager ARN suffix changes when the provider is recreated. */
  get secretArnPattern(): string {
    return Stack.of(this).formatArn({
      service: 'secretsmanager',
      resource: 'secret',
      resourceName: `bedrock-agentcore-identity!default/oauth2/${this.providerName}-????????-??????`,
      arnFormat: ArnFormat.COLON_RESOURCE_NAME,
    });
  }

  /** Grants token retrieval and the service-required read of this provider's Token Vault secret. */
  grantTokenRetrieval(grantee: iam.IGrantable): void {
    const actions = ['bedrock-agentcore:GetResourceOauth2Token', 'bedrock-agentcore:CompleteResourceTokenAuth'];
    this.provider.grant(grantee, ...actions);
    this.workloadIdentity.grant(grantee, ...actions);
    this.workloadIdentity.grantUse(grantee);
    iam.Grant.addToPrincipal({
      grantee,
      actions: ['secretsmanager:GetSecretValue'],
      resourceArns: [this.secretArnPattern],
      conditions: { StringEquals: { 'aws:ResourceTag/aws:secretsmanager:owningService': 'bedrock-agentcore-identity' } },
    });
  }

  /** Binds this OAuth2 provider as outbound credentials for an OpenAPI or MCP target. */
  asGatewayCredentialProvider(options: {
    scopes: string[];
    customParameters?: Record<string, string>;
    grantType?: 'CLIENT_CREDENTIALS' | 'AUTHORIZATION_CODE' | 'TOKEN_EXCHANGE';
    defaultReturnUrl?: string;
  }): agentcore.ICredentialProviderConfig {
    const credential = agentcore.GatewayCredentialProvider.fromOauthIdentityArn({
      scopes: options.scopes,
      customParameters: options.customParameters,
      providerArn: this.providerArn,
      secretArn: this.secretArnPattern,
    });
    return {
      credentialProviderType: credential.credentialProviderType,
      grantNeededPermissionsToRole: gateway => credential.grantNeededPermissionsToRole(gateway),
      // This CDK version's L2 does not render the grant type or return URL.
      _render: () => ({
        credentialProviderType: credential.credentialProviderType,
        credentialProvider: { oauthCredentialProvider: { providerArn: this.providerArn, ...options } },
      }),
    };
  }
}
