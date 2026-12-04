// Synthetic per-user records. The owner comes only from the header the user-tools gateway interceptor sets, never from
// the tool arguments.
export const handler = async (event, context) => {
  const custom = context.clientContext?.custom ?? {};
  console.log(JSON.stringify({ event, custom }));
  const propagated = custom.bedrockAgentCorePropagatedHeaders;
  const headers = typeof propagated === 'string' ? JSON.parse(propagated) : propagated ?? {};
  const owner = Object.entries(headers).find(([name]) => name.toLowerCase() === process.env.USER_HEADER.toLowerCase())?.[1];
  if (!owner) throw new Error('No user context');
  return { owner, records: [1, 2].map((n) => ({ id: `rec-${owner.slice(0, 8)}-${n}`, title: `Record ${n}` })) };
};
