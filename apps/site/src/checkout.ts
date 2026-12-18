import type { TraceRecord } from "../../../packages/pinpoint/src/types.ts";
import { parseHumanInput, resolveHumanSpans } from "../../../packages/pinpoint/src/view/human.ts";

// Example annotations for the two recorded checkouts, in the same format an agent
// pipes to pinpoint human. The trace supplies the calls, timings and error states.
export function checkoutSpans(record: TraceRecord) {
  if (!record.inbound) return [];
  const paid = record.status === 200;
  return resolveHumanSpans(record, parseHumanInput([
    {
      title: paid ? "Confirm payment for cart 41" : "Return 500 for cart 42",
      description: paid ? "POST /checkout/41 returned 200 with paid: ch_1." : "checkout let the payment error reach the route handler.",
      calls: [1, 2],
      details: paid
        ? "The route returned a successful response after checkout returned a charge ID."
        : "chargeCard threw “card declined”. The route returned 500, so the client never saw the payment provider’s 402.",
    },
    {
      title: paid ? "Load cart 41" : "Load cart 42",
      description: paid ? "loadCart returned cus_4, coupon WELCOME and total 2000." : "loadCart returned cus_9, coupon SPRING10 and total 5997.",
      calls: [3],
      details: paid
        ? "loadCart returned customer cus_4 and total 2000. Both went into chargeCard."
        : "loadCart returned customer cus_9 and total 5997. Both went into chargeCard.",
    },
    {
      title: paid ? "Charge 2000 to cus_4" : "Charge 5997 to cus_9",
      description: paid ? "POST /charges returned 200 and charge ID ch_1." : "POST /charges returned 402 with card_declined.",
      calls: [4],
      details: paid
        ? "POST /charges returned charge ID ch_1. Checkout passed that ID to markPaid."
        : 'POST /charges returned {"error":"card_declined"}. The provider gave no further reason. Checkout stopped before markPaid.',
    },
    ...(paid ? [{
      title: "Mark cart 41 as paid",
      description: "markPaid(41, ch_1) completed without an error.",
      calls: [5],
      details: "The charge ID came from the payment response. This call is absent from the declined checkout.",
    }] : []),
  ], record));
}
