import { ConfigServiceClient, PutEvaluationsCommand } from '@aws-sdk/client-config-service';

const client = new ConfigServiceClient({});

// Spike rule: logs what AWS Config delivers and reports every recorded item as compliant.
export const handler = async (event) => {
  const invoking = JSON.parse(event.invokingEvent);
  console.log(JSON.stringify({ messageType: invoking.messageType, eventLeftScope: event.eventLeftScope, invoking }));

  const item = invoking.configurationItem ?? invoking.configurationItemSummary;
  const evaluations = item
    ? [
        {
          ComplianceResourceType: item.resourceType,
          ComplianceResourceId: item.resourceId,
          ComplianceType: event.eventLeftScope || item.configurationItemStatus === 'ResourceDeleted' ? 'NOT_APPLICABLE' : 'COMPLIANT',
          OrderingTimestamp: new Date(item.configurationItemCaptureTime),
        },
      ]
    : [];
  await client.send(new PutEvaluationsCommand({ Evaluations: evaluations, ResultToken: event.resultToken }));
};
