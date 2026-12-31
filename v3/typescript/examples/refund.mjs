import { AtlaSent, NotAuthorisedError } from "@atlasent/sdk";

// The address comes from ATLASENT_URL.
const atlasent = new AtlaSent({ apiKey: process.env.ATLASENT_KEY ?? "" });

// Stands in for your own code.
async function issueRefund(refund) {
  console.log(`Refunded ${refund.amount} ${refund.currency} on order ${refund.order}.`);
}

try {
  await atlasent.protect(
    { action: "refund.issue", actor: "billing-worker", payload: { order: "7781", amount: 40, currency: "USD" } },
    (approved) => issueRefund(approved),
    { waitForApprovalMs: 30 * 60_000, onWaiting: (decision) => console.log(`Waiting for: ${decision.approvers.join(", ")}.`) },
  );
} catch (error) {
  if (!(error instanceof NotAuthorisedError)) throw error;
  console.log(error.message);
}
