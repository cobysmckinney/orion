// The desktop, terminal and demo read replies from every generation.
import { BEFORE_GIZMO, BEFORE_ORION, DUAL_READ } from "./legacy-names.js";

export const REPLY_ROLES = Object.freeze(["GIZMO", BEFORE_GIZMO.replyRole, BEFORE_ORION.replyRole, DUAL_READ.replyRole]);
export const FOLLOW_UP = "FOLLOW UP";

export function isReplyRole(role) {
  return REPLY_ROLES.includes(role);
}
