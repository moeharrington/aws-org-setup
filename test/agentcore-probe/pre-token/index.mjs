// Pre token generation (V2). Group members get the scopes of both resource servers at sign-in, because token exchange
// can only narrow scopes. Exchanges (TokenGeneration_TokenExchange) are left alone.
export const handler = async (event) => {
  const member = event.request.groupConfiguration?.groupsToOverride?.includes(process.env.USERS_GROUP);
  if (member && event.triggerSource !== 'TokenGeneration_TokenExchange') {
    event.response = {
      claimsAndScopeOverrideDetails: { accessTokenGeneration: { scopesToAdd: process.env.SCOPES.split(' ') } },
    };
  }
  return event;
};
