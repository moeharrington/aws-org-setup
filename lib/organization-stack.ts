import { RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import { CfnOrganization, CfnOrganizationalUnit } from 'aws-cdk-lib/aws-organizations';
import type { Construct } from 'constructs';
import { organizationalUnitPaths, type LandingZoneConfig } from '../config/landing-zone';

export interface OrganizationStackProps extends StackProps {
  readonly config: LandingZoneConfig;
}

/** The organization itself and the OU tree. Native resources only, so a failed deploy can never orphan the org. */
export class OrganizationStack extends Stack {
  public readonly organization: CfnOrganization;
  /** OU id keyed by path, e.g. "Workloads/team-a/prd". */
  public readonly ouIds = new Map<string, string>();

  constructor(scope: Construct, id: string, props: OrganizationStackProps) {
    super(scope, id, props);

    this.organization = new CfnOrganization(this, 'Organization', { featureSet: 'ALL' });
    this.organization.applyRemovalPolicy(RemovalPolicy.RETAIN);

    for (const path of organizationalUnitPaths(props.config)) {
      const segments = path.split('/');
      const name = segments.at(-1)!;
      const parentPath = segments.slice(0, -1).join('/');
      const parentId = parentPath ? this.ouIds.get(parentPath)! : this.organization.attrRootId;

      const ou = new CfnOrganizationalUnit(this, `Ou-${path.replaceAll('/', '-')}`, { name, parentId });
      ou.applyRemovalPolicy(RemovalPolicy.RETAIN);
      this.ouIds.set(path, ou.attrId);
    }
  }
}
