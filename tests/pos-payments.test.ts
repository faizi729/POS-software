import test from "node:test";
import assert from "node:assert/strict";

import {
  cashChange,
  checkPaymentAmount,
  istTimestamp,
  makeMerchantTransactionId,
  mapSaleResponse,
  mapStatusResponse,
  orderPaymentStatus,
  remainingDuePaise,
  rupeesToPaise,
  sanitizePaytmResponse,
  splitRemainder
} from "../lib/pos/payment-math.ts";

test("paise: rupee totals convert without float drift", () => {
  assert.equal(rupeesToPaise(850), 85_000);
  assert.equal(rupeesToPaise(0.1 + 0.2), 30);
  assert.equal(rupeesToPaise(199.995), 20_000);
  assert.equal(rupeesToPaise(undefined), 0);
});

test("remaining due subtracts received AND amount already on the machine", () => {
  assert.equal(remainingDuePaise(85_000, 0, 0), 85_000);
  assert.equal(remainingDuePaise(85_000, 40_000, 0), 45_000);
  assert.equal(remainingDuePaise(85_000, 40_000, 45_000), 0);
  assert.equal(remainingDuePaise(85_000, 90_000, 0), 0);
});

test("order is paid only when successful payments cover the total", () => {
  assert.equal(orderPaymentStatus(0, 85_000), "unpaid");
  assert.equal(orderPaymentStatus(40_000, 85_000), "partial");
  assert.equal(orderPaymentStatus(84_999, 85_000), "partial");
  assert.equal(orderPaymentStatus(85_000, 85_000), "paid");
});

test("amount checks: no zero, no fractions, no overpay, nothing on a settled bill", () => {
  assert.equal(checkPaymentAmount(85_000, 85_000).ok, true);
  assert.equal(checkPaymentAmount(0, 85_000).ok, false);
  assert.equal(checkPaymentAmount(100.5, 85_000).ok, false);
  assert.equal(checkPaymentAmount(85_001, 85_000).ok, false); // overpay attempt
  assert.equal(checkPaymentAmount(100, 0).ok, false); // already paid
});

test("split: the other side is the exact remainder and both parts are > 0", () => {
  assert.deepEqual(splitRemainder(85_000, 45_000), { ok: true, otherPaise: 40_000 });
  assert.equal(splitRemainder(85_000, 85_000).ok, false);
  assert.equal(splitRemainder(85_000, 0).ok, false);
  const result = splitRemainder(85_000, 12_345);
  assert.ok(result.ok && result.otherPaise + 12_345 === 85_000);
});

test("cash: change = tendered − amount; short cash is rejected; blank means exact", () => {
  assert.deepEqual(cashChange(40_000, 50_000), { ok: true, changePaise: 10_000 });
  assert.deepEqual(cashChange(40_000), { ok: true, changePaise: 0 });
  assert.equal(cashChange(40_000, 39_999).ok, false);
});

test("sale response: ACCEPTED only means sent to machine — never paid", () => {
  const accepted = mapSaleResponse({ resultStatus: "A", resultCodeId: "0009", resultCode: "ACCEPTED_SUCCESS" });
  assert.equal(accepted.state, "sent_to_device");

  const busy = mapSaleResponse({ resultStatus: "F", resultCodeId: "0333" });
  assert.equal(busy.state, "failed");
  assert.equal(busy.terminalBusy, true);

  for (const code of ["0233", "0007", "0330", "0012", "9001", "0902", "0022"]) {
    assert.equal(mapSaleResponse({ resultStatus: "F", resultCodeId: code }).state, "failed", code);
  }
});

test("status enquiry: only explicit SUCCESS is paid; unclassified → unknown", () => {
  assert.equal(mapStatusResponse({ resultStatus: "S", resultCodeId: "0000", resultCode: "SUCCESS" }).state, "completed");
  assert.equal(mapStatusResponse({ resultCodeId: "0010", resultStatus: "PENDING" }).state, "sent_to_device");
  assert.equal(mapStatusResponse({ resultCodeId: "0030" }).state, "sent_to_device");
  assert.equal(mapStatusResponse({ resultCodeId: "0011", resultStatus: "F" }).state, "failed");
  assert.equal(mapStatusResponse({ resultCodeId: "0012", resultStatus: "F" }).state, "unknown");
  assert.equal(mapStatusResponse({ resultCodeId: "0404" }).state, "unknown");
  assert.equal(mapStatusResponse({}).state, "unknown");
  assert.equal(mapStatusResponse(null).state, "unknown");
});

test("merchantTransactionId: alphanumeric, 8–32 chars, different per attempt", () => {
  const a = makeMerchantTransactionId("POS-20261207-0042", 1, "x9k2");
  const b = makeMerchantTransactionId("POS-20261207-0042", 2, "x9k2");
  for (const id of [a, b, makeMerchantTransactionId("A", 1, "")]) {
    assert.match(id, /^[A-Za-z0-9]{8,32}$/);
  }
  assert.notEqual(a, b);
});

test("IST timestamp has Paytm's yyyy-MM-dd HH:mm:ss format", () => {
  assert.equal(istTimestamp(new Date("2026-12-07T00:00:00Z")), "2026-12-07 05:30:00");
  assert.match(istTimestamp(), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
});

test("stored Paytm responses keep references but never card numbers", () => {
  const kept = sanitizePaytmResponse({
    body: { acquirementId: "T1", retrievalReferenceNo: "R1", issuerMaskCardNo: "4111XXXXXXXX1111", authCode: "A1" }
  });
  assert.equal(kept.acquirementId, "T1");
  assert.equal(kept.issuerMaskCardNo, undefined);
});
