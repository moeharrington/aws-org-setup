const inventory = { widget: 12, gadget: 0, gizmo: 5 };

// The gateway passes the tool arguments as the event and the tool name as <target>___<tool>.
export const handler = async (event, context) => {
  const tool = (context.clientContext?.custom?.bedrockAgentCoreToolName ?? '').split('___').pop();
  if (tool !== 'get_inventory') throw new Error(`Unknown tool: ${tool}`);
  if (typeof event.item !== 'string' || event.item.length > 64) throw new Error('item must be a string of at most 64 characters');
  return { item: event.item, quantity: inventory[event.item] ?? 0 };
};
