// The calling agent's server: the built agent, with only what Twilio needs exposed.
// Twilio first POSTs /phone (the answered-call webhook, answered with TwiML), then streams
// the call to WS /phone (the call id rides as a <Parameter>, and sessionContext refuses
// any id that isn't an approved call). Every other route family (the web page, the API,
// the workflow API) answers 404, so nobody can talk to this agent, or spend its keys,
// except through a call the assistant placed.
//
// With TWILIO_AUTH_TOKEN set, the SDK checks Twilio's signature on the webhook and the
// stream's handshake against PUBLIC_URL; AAI_PHONE_SIGNATURE=log only logs a failure.

import { executeStart } from "@alexkroman1/aai-cli/start";

await executeStart({ cwd: import.meta.dirname, expose: ["phone"] });
