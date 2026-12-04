const tickets = {
  'INC-1': { title: 'Checkout latency above 2 s', service: 'checkout', severity: 'high', status: 'open' },
  'INC-2': { title: 'Nightly report job failed', service: 'reporting', severity: 'low', status: 'open' },
};

// Read-only ticket lookup. The gateway passes the tool arguments as the event and the tool name as <target>___<tool>.
export const handler = async (event, context) => {
  const tool = (context.clientContext?.custom?.bedrockAgentCoreToolName ?? '').split('___').pop();
  if (tool !== 'get_ticket') throw new Error(`Unknown tool: ${tool}`);
  if (typeof event.ticketId !== 'string' || !/^INC-\d{1,8}$/.test(event.ticketId)) throw new Error('ticketId must look like INC-123');
  return tickets[event.ticketId] ? { ticketId: event.ticketId, ...tickets[event.ticketId] } : { ticketId: event.ticketId, found: false };
};
