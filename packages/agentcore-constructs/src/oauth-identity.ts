import { ArnFormat, Stack, type SecretValue } from 'aws-cdk-lib';
import * as agentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';

export interface AgentCoreOAuth2CredentialProviderBaselineProps {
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
}

export interface AgentCoreIdentityBindingProps extends AgentCoreOAuth2CredentialProviderBaselineProps {
  /** Optional return URLs permitted for 3-legged OAuth (`USER_FEDERATION`) flows on the paired `WorkloadIdentity`. */
  readonly allowedReturnUrls?: string[];
  /** Optional explicit `WorkloadIdentity` name (`<providerName>_workload` by default). */
  readonly workloadIdentityName?: string;
}

/** A custom token-vault OAuth2 provider with scoped access to its generated secret. */
export class AgentCoreOAuth2CredentialProviderBaseline extends agentcore.OAuth2CredentialProvider {
  constructor(scope: Construct, id: string, props: AgentCoreOAuth2CredentialProviderBaselineProps) {
    if ((props.discoveryUrl === undefined) === (props.authorizationServerMetadata === undefined)) {
      throw new Error(`${scope.node.path}/${id}: specify exactly one of discoveryUrl or authorizationServerMetadata`);
    }
    super(scope, id, {
      oAuth2CredentialProviderName: props.providerName.replace(/-/g, '_'),
      credentialProviderVendor: agentcore.OAuth2CredentialProviderVendor.CUSTOM.value,
      oauth2ProviderConfigInput: {
        customOauth2ProviderConfig: {
          clientId: props.clientId,
          clientSecret: props.clientSecret.unsafeUnwrap(),
          oauthDiscovery: props.discoveryUrl === undefined
            ? { authorizationServerMetadata: props.authorizationServerMetadata }
            : { discoveryUrl: props.discoveryUrl },
          onBehalfOfTokenExchangeConfig: props.onBehalfOf,
        },
      },
    });
  }

  /** The generated Secrets Manager ARN suffix changes when the provider is recreated. */
  get secretArnPattern(): string {
    return Stack.of(this).formatArn({
      service: 'secretsmanager',
      resource: 'secret',
      resourceName: `bedrock-agentcore-identity!default/oauth2/${this.oAuth2CredentialProviderName}-????????-??????`,
      arnFormat: ArnFormat.COLON_RESOURCE_NAME,
    });
  }

  /** Grants token retrieval and the service-required read of this provider's Token Vault secret. */
  grantTokenRetrieval(grantee: iam.IGrantable): void {
    const actions = ['bedrock-agentcore:GetResourceOauth2Token', 'bedrock-agentcore:CompleteResourceTokenAuth'];
    this.grant(grantee, ...actions);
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
      providerArn: this.credentialProviderArn,
      secretArn: this.secretArnPattern,
    });
    return {
      credentialProviderType: credential.credentialProviderType,
      grantNeededPermissionsToRole: gateway => credential.grantNeededPermissionsToRole(gateway),
      // This CDK version's L2 does not render the grant type or return URL.
      _render: () => ({
        credentialProviderType: credential.credentialProviderType,
        credentialProvider: { oauthCredentialProvider: { providerArn: this.credentialProviderArn, ...options } },
      }),
    };
  }
}

/** Pairs the scoped OAuth2 credential provider with the workload identity authorized to retrieve its tokens. */
export class AgentCoreIdentityBinding extends Construct {
  readonly provider: AgentCoreOAuth2CredentialProviderBaseline;
  readonly workloadIdentity: agentcore.WorkloadIdentity;

  constructor(scope: Construct, id: string, props: AgentCoreIdentityBindingProps) {
    super(scope, id);
    this.provider = new AgentCoreOAuth2CredentialProviderBaseline(this, 'Provider', props);
    this.workloadIdentity = new agentcore.WorkloadIdentity(this, 'WorkloadIdentity', {
      workloadIdentityName: (props.workloadIdentityName ?? `${this.provider.oAuth2CredentialProviderName}_workload`).replace(/-/g, '_'),
      allowedResourceOauth2ReturnUrls: props.allowedReturnUrls,
    });
  }

  /** Grants token retrieval on the provider and its paired workload identity. */
  grantTokenRetrieval(grantee: iam.IGrantable): void {
    this.provider.grantTokenRetrieval(grantee);
    this.workloadIdentity.grant(grantee, 'bedrock-agentcore:GetResourceOauth2Token', 'bedrock-agentcore:CompleteResourceTokenAuth');
    this.workloadIdentity.grantUse(grantee);
  }
}
