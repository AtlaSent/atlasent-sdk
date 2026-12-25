import os

from atlasent import AtlaSent, NotAuthorisedError

# The address comes from ATLASENT_URL.
atlasent = AtlaSent(os.environ["ATLASENT_KEY"])


# Stands in for your own code.
def issue_refund(refund):
    print(f"Refunded {refund['amount']} {refund['currency']} on order {refund['order']}.")


try:
    atlasent.protect(
        {"action": "refund.issue", "actor": "billing-worker", "payload": {"order": "7781", "amount": 40, "currency": "USD"}},
        issue_refund,
        wait_for_approval_seconds=30 * 60,
        on_waiting=lambda decision: print(f"Waiting for: {', '.join(decision['approvers'])}."),
    )
except NotAuthorisedError as error:
    print(error)
