const inventory = { widget: 12, gadget: 0, gizmo: 5 };

// The gateway passes the tool arguments as the event and the tool name as <target>___<tool>.
export const handler = async (event, context) => {
  const tool = context.clientContext?.custom?.bedrockAgentCoreToolName ?? '';
  console.log(JSON.stringify({ tool, event }));
  switch (tool.split('___').pop()) {
    case 'get_inventory':
      return { item: event.item, quantity: inventory[event.item] ?? 0 };
    case 'delete_item':
      return { deleted: event.item };
    default:
      throw new Error(`Unknown tool: ${tool}`);
  }
};
