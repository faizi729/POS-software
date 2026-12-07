# Paytm EDC at the POS counter

> **Currently PAUSED.** The counter takes **Cash / UPI / Card** (UPI on your own QR, card on your own machine; the cashier confirms after seeing the money).
> Split works with Cash / UPI / Card parts. Paytm EDC is hidden and every Paytm route answers "not set up" until you add `PAYTM_EDC_ENABLED=true` (plus the five `PAYTM_*` values below) to `.env` and restart.

POS bills can be paid by **Cash**, **Paytm EDC** (the card/UPI machine at the counter) or **Split** (part EDC, part cash).
This covers POS orders only. Hotel folios, room charges, banquet and WhatsApp payments are separate and unchanged.

The integration is Paytm's **Wireless (cloud) ECR**: the server sends the bill to Paytm's cloud, Paytm pushes it to the machine, and the server asks Paytm for the result.

## 1. Setup (staging first)

Add these to `.env` on the server. Never commit them, and never prefix them with `NEXT_PUBLIC_`:

```env
PAYTM_POS_BASE_URL=https://securegw-stage.paytmpayments.in   # staging; no trailing slash
PAYTM_MID=your-staging-MID
PAYTM_TID=your-machine-TID          # 8-character Terminal ID of the counter machine
PAYTM_CHANNEL_ID=channel-id-from-Paytm
PAYTM_MERCHANT_KEY=merchant-key     # secret
PAYTM_POS_VERSION=                  # optional, only if Paytm asks for head.version
```

- Also set `PAYTM_EDC_ENABLED=true`. Without it (or if **any** of the five values is blank), "Paytm EDC" is hidden in the Settle window; Cash / UPI / Card and Split (between those) still work. When on, Paytm EDC also appears as a choice inside Split.
- Restart the app after changing `.env`.
- Paytm's docs show two staging hosts (`securegw-stage.paytmpayments.in` and `securestage.paytmpayments.com`). Use the one Paytm confirms for your account.

**Run the migration once per deploy.** It is safe to run again and changes nothing the second time:

```bash
node scripts/migrate-pos-payments-paise.js --dry   # report only
node scripts/migrate-pos-payments-paise.js         # apply
```

It does three things:
- fills `amountPaise` on old payment rows
- fills `paidAmountPaise` and `pendingPaise` on orders
- creates the two Payment indexes: a unique `merchantTransactionId`, and one pending sale per terminal

## 2. Going live (production)

1. Get the production MID, TID, channel ID, merchant key and **production base URL** from Paytm.
2. Replace the five values in the production `.env` and restart.
3. Do one small real payment (e.g. ₹1) and check the Settle window, the printed bill and the Reports → Sales "Paytm EDC" filter.

No URL is hard-coded anywhere. Staging and production differ only in `.env`.

## 3. How a payment works

| Step | What happens | Counts as paid? |
|---|---|---|
| Send | Server reserves the amount on the bill, creates a Payment (`initiated`), calls **Sale** | No |
| Accepted | Paytm answers `A` / `0009`, so the status becomes `sent_to_device` (the machine shows the bill) | **No.** "Accepted" is not "paid" |
| Polling | The screen calls **Status Enquiry** every 2.5 s | No |
| Success | Status `0000` / SUCCESS for the same transaction id **and amount**, so the status becomes `completed` | **Yes**, added once |
| Failed | Status `0011`, so the status becomes `failed`, the amount is released and a new attempt is allowed | No |
| Unknown | No answer, an unrecognised code, or more than 2.5 minutes, so the status becomes `unknown` | No. The machine stays locked until resolved |

Rules the server enforces:
- The amount due always comes from the database.
- A payment can't be zero, can't exceed the remaining amount, and can't be made on a paid or cancelled bill.
- **Only one pending EDC payment per machine**, enforced by a unique database index (`pendingTid`).
- Checking the status twice never counts the money twice. The Payment status change and the order update are one transaction, and they apply only on the change from pending to `completed`.
- Money is integer **paise** in every payment field. Order prices stay in rupees and are converted once with `Math.round(total × 100)`.
- A successful payment is stored with status `completed` and the rupee `amount` filled in, so the existing dashboard, Sales report, Payments page and customer tracking count it with no changes. Split bills are counted correctly because reports add up payment rows.
- No card data is stored. Only transaction id, Paytm/bank reference (acquirementId / RRN), pay method, result code and message are saved.

### Cancel and void
- **Still waiting on the machine:** press **Cancel on the Paytm machine**, then tap **Check status**. The attempt becomes `failed` and the amount is released. Paytm has no API to cancel a pending request.
- **Already successful (same day):** an owner or manager uses **Void** in the Settle window.
  - The amount comes off the bill **only after** Paytm confirms the void (Status Enquiry with `event=VOID`).
  - Tapping Void again while it's in progress only re-checks; it never sends a second void.

## 4. Troubleshooting

| Message / code | Meaning | What to do |
|---|---|---|
| "Paytm EDC is not set up on the server" | One of the `PAYTM_*` values is blank | Fill `.env`, restart |
| `0330` Checksum rejected | Wrong `PAYTM_MERCHANT_KEY`, or Paytm expects a different signing method | Re-copy the key; ask Paytm to confirm the checksum for ECR JSON (we sign the exact JSON string of `body`) |
| `0007` Machine not active | The TID isn't active or the machine is offline | Switch on the machine, check its network, confirm the TID |
| `0333` Another payment pending on this machine | The machine already has a request open (maybe from another system) | Finish or cancel it on the machine |
| `0233` Duplicate transaction id | Very rare: an id clash | Tap "Try again" (a new id is generated) |
| `9001` / `0902` / `0022` | Merchant configuration problem or merchant blocked on Paytm | Contact Paytm |
| `0012` System error | Paytm-side issue | Wait and tap Check status, or try again |
| Stuck on **Unknown** | No final answer from Paytm | Look at the machine. If the customer paid, tap Check status until it shows Paid. If not, cancel on the machine, then Check status. A new attempt is blocked until it resolves |
| "Too many payment attempts" | More than 10 starts per minute per cashier | Wait a minute |
| Amber "Paytm payment pending" banner after a reload | An attempt is still open | Tap **Open**; the window picks up checking again |

Things to confirm with Paytm before go-live:
- The exact checksum method for the ECR JSON APIs.
- The production base URL.
- That Status Enquiry result codes match the mapping in `lib/pos/payment-math.ts`. Anything unrecognised is safely treated as `unknown`.

## 5. Code map

| File | What it is |
|---|---|
| `lib/payments/paytm-edc.ts` | Paytm HTTP client: Sale, Status Enquiry, Void, checksum (server-only) |
| `lib/pos/payment-math.ts` | Paise maths, split / change, result-code mapping (pure, unit-tested) |
| `server/services/pos-payments.ts` | Atomic order money updates, payment summary |
| `server/services/edc-flow.ts` | Start / check / void an EDC attempt |
| `app/api/orders/[id]/payments/...` | `GET` summary, `cash`, `edc/start`, `edc/[paymentId]/status`, `edc/[paymentId]/cancel` |
| `components/pos/payment-dialog.tsx` | The Settle window |
| `scripts/migrate-pos-payments-paise.js` | Migration |
| `tests/pos-payments.test.ts`, `tests/paytm-edc.test.ts` | Unit tests (`npm test`) |
