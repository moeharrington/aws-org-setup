import { ProductStack, type ProductStackProps } from 'aws-cdk-lib/aws-servicecatalog';
import { PATH_METADATA_ENABLE_CONTEXT } from 'aws-cdk-lib/cx-api';
import type { Construct } from 'constructs';

/**
 * Released product versions are committed snapshots, so a product template must not depend on how the app is
 * synthesized: the CDK CLI adds path metadata and version reporting, tests don't.
 */
export class PlatformProductStack extends ProductStack {
  constructor(scope: Construct, id: string, props: ProductStackProps = {}) {
    super(scope, id, { ...props, analyticsReporting: false });
    this.node.setContext(PATH_METADATA_ENABLE_CONTEXT, false);
  }
}
