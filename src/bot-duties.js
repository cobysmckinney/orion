// A recipient is not proof of a group invitation. In particular, removing
// @Team can leave exactly the same people individually addressed.
export const MAX_DUTY = 180;

export function dutySeats(invited) {
  return invited.flatMap(group => group.botIds && !group.unavailable
    ? group.members.map(member => ({ groupId: group.id, botId: member.id, handle: member.handle }))
    : []);
}

export function sameSeat(left, right) {
  return left.groupId === right.groupId && left.botId === right.botId;
}

export function invitedDuties(plan, invited) {
  if (!plan) return null;
  const seats = dutySeats(invited);
  const duties = plan.duties.filter(row => seats.some(seat => sameSeat(row, seat)));
  if (duties.length === plan.duties.length) return plan;
  // Never carry part of a saved plan to a different audience.
  return duties.length && !plan.savedId ? { duties, ...(plan.independent && duties.length > 1 && { independent: true }) } : null;
}
