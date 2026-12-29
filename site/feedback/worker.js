import { DurableObject } from "cloudflare:workers";
import { receiveFeedback, submitFeedback } from "./relay.js";

export class FeedbackInbox extends DurableObject {
  submit(payload) {
    return submitFeedback(payload, this.ctx.storage.kv, this.env);
  }
}

export default { fetch: receiveFeedback };
