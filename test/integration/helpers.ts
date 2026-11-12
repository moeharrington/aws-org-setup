import { AssumeRoleCommand, STSClient, type AssumeRoleCommandInput } from '@aws-sdk/client-sts';
import { fromSSO } from '@aws-sdk/credential-provider-sso';
import { landingZoneConfig as config } from '../../config/landing-zone';

export type Credentials = { accessKeyId: string; secretAccessKey: string; sessionToken: string };
export type SsoCredentials = ReturnType<typeof fromSSO>;

const region = config.homeRegion;
const sts = new STSClient({ region });

export async function assumeRole(
  input: Partial<AssumeRoleCommandInput> & { RoleArn: string },
  credentials?: Credentials | SsoCredentials,
): Promise<Credentials> {
  const client = credentials ? new STSClient({ region, credentials }) : sts;
  const { Credentials } = await client.send(new AssumeRoleCommand({ RoleSessionName: 'lz-verify', ...input }));
  return {
    accessKeyId: Credentials!.AccessKeyId!,
    secretAccessKey: Credentials!.SecretAccessKey!,
    sessionToken: Credentials!.SessionToken!,
  };
}

export function errorName(fn: () => Promise<unknown>): Promise<string> {
  return fn().then(
    () => 'no error',
    (e: Error) => e.name,
  );
}

/** Identity Center credentials for an assigned account and role, reusing the SSO login of AWS_PROFILE (sso-session lz). */
export const ssoRoleCredentials = (accountId: string, roleName: string): SsoCredentials =>
  fromSSO({
    profile: process.env.AWS_PROFILE,
    ssoSession: 'lz',
    ssoStartUrl: `https://${config.identityCenter.identityStoreId}.awsapps.com/start`,
    ssoRegion: region,
    ssoAccountId: accountId,
    ssoRoleName: roleName,
  });
