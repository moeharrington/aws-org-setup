// Pre-token generation (V2). Only members of APPROVERS_GROUP receive the human-approval decision scope; ordinary
// requesters or ungrouped users never receive it.
export const handler = async (event) => {
  const groups = event.request.groupConfiguration?.groupsToOverride ?? [];
  if (groups.includes(process.env.APPROVERS_GROUP)) {
    event.response = {
      claimsAndScopeOverrideDetails: { accessTokenGeneration: { scopesToAdd: [process.env.APPROVE_SCOPE] } },
    };
  }
  return event;
};
