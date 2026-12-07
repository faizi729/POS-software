import test from "node:test";
import assert from "node:assert/strict";
import PaytmChecksum from "paytmchecksum";

import { createPaytmEdcClient, readPaytmConfig, type PaytmConfig } from "../lib/payments/paytm-edc.ts";
import { mapVoidResponse, mapVoidStatusResponse, istDay } from "../lib/pos/payment-math.ts";

const config: PaytmConfig = {
  baseUrl: "https://paytm.test",
  mid: "TESTMID00000000000001",
  tid: "12345678",
  channelId: "EDC",
  merchantKey: "abcdEFGH1234ijkl" // AES-128 needs 16 chars
};

type Captured = { url: string; body: string };

/** Fake Paytm: records each request and answers with the given JSON (or throws). */
function fakeFetch(reply: unknown | (() => never), captured: Captured[]) {
  return (async (url: string | URL, init?: RequestInit) => {
    captured.push({ url: String(url), body: String(init?.body ?? "") });
    if (typeof reply === "function") (reply as () => never)();
    return new Response(JSON.stringify(reply), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;
}

const accepted = { head: {}, body: { resultInfo: { resultStatus: "A", resultCodeId: "0009", resultCode: "ACCEPTED_SUCCESS", resultMsg: "ACCEPTED_SUCCESS" } } };

test("config: missing env disables EDC instead of half-working", () => {
  assert.equal(readPaytmConfig({}), null);
  assert.equal(readPaytmConfig({ PAYTM_POS_BASE_URL: "x", PAYTM_MID: "m", PAYTM_TID: "t", PAYTM_CHANNEL_ID: "c" }), null);
  const full = {
    PAYTM_POS_BASE_URL: "https://stage.example/",
    PAYTM_MID: "m",
    PAYTM_TID: "t",
    PAYTM_CHANNEL_ID: "c",
    PAYTM_MERCHANT_KEY: "k"
  };
  // Paused unless explicitly switched on, even with every key present.
  assert.equal(readPaytmConfig(full), null);
  assert.equal(readPaytmConfig({ ...full, PAYTM_EDC_ENABLED: "false" }), null);
  const ok = readPaytmConfig({
    PAYTM_EDC_ENABLED: "true",
    PAYTM_POS_BASE_URL: "https://stage.example/",
    PAYTM_MID: "m",
    PAYTM_TID: "t",
    PAYTM_CHANNEL_ID: "c",
    PAYTM_MERCHANT_KEY: "k"
  });
  assert.equal(ok?.baseUrl, "https://stage.example"); // trailing slash trimmed
});

test("sale: correct endpoint, body fields, amount as a paise string, checksum over the exact body sent", async () => {
  const captured: Captured[] = [];
  let signed = "";
  const client = createPaytmEdcClient(config, {
    fetchImpl: fakeFetch(accepted, captured),
    sign: async (bodyJson) => {
      signed = bodyJson;
      return "CHECKSUM123";
    },
    now: () => new Date("2026-12-07T06:30:00Z")
  });

  const res = await client.sale({
    merchantTransactionId: "POS0042A1ABCD1234",
    merchantReferenceNo: "POS-0042",
    amountPaise: 85000,
    transactionDateTime: "2026-12-07 12:00:00"
  });

  assert.equal(res.reached, true);
  assert.equal(captured[0].url, "https://paytm.test/ecr/payment/request");
  const sent = JSON.parse(captured[0].body);
  assert.deepEqual(sent.body, {
    paytmMid: config.mid,
    paytmTid: config.tid,
    transactionDateTime: "2026-12-07 12:00:00",
    merchantTransactionId: "POS0042A1ABCD1234",
    merchantReferenceNo: "POS-0042",
    transactionAmount: "85000"
  });
  assert.equal(sent.head.checksum, "CHECKSUM123");
  assert.equal(sent.head.channelId, "EDC");
  assert.equal(sent.head.requestTimeStamp, "2026-12-07 12:00:00");
  // The signed string is byte-for-byte the body inside the payload.
  assert.ok(captured[0].body.includes(`"body":${signed}`));
  assert.equal(signed, JSON.stringify(sent.body));
});

test("checksum: real PaytmChecksum signature verifies against the body string", async () => {
  const captured: Captured[] = [];
  const client = createPaytmEdcClient(config, { fetchImpl: fakeFetch(accepted, captured) });
  await client.sale({ merchantTransactionId: "ABCDEFGH1", merchantReferenceNo: "R1", amountPaise: 100, transactionDateTime: "2026-12-07 12:00:00" });
  const sent = JSON.parse(captured[0].body);
  const valid = await PaytmChecksum.verifySignature(JSON.stringify(sent.body), config.merchantKey, sent.head.checksum);
  assert.equal(valid, true);
});

test("status: V2 endpoint, event=VOID only when asked", async () => {
  const captured: Captured[] = [];
  const client = createPaytmEdcClient(config, { fetchImpl: fakeFetch(accepted, captured), sign: async () => "C" });
  await client.status({ merchantTransactionId: "ABCDEFGH1", transactionDateTime: "2026-12-07 12:00:00" });
  await client.status({ merchantTransactionId: "ABCDEFGH1", transactionDateTime: "2026-12-07 12:00:00", event: "VOID" });
  assert.equal(captured[0].url, "https://paytm.test/ecr/V2/payment/status");
  assert.equal(JSON.parse(captured[0].body).body.event, undefined);
  assert.equal(JSON.parse(captured[1].body).body.event, "VOID");
});

test("void: /ecr/void with MID, TID, txn id and original date-time", async () => {
  const captured: Captured[] = [];
  const client = createPaytmEdcClient(config, { fetchImpl: fakeFetch(accepted, captured), sign: async () => "C" });
  await client.void({ merchantTransactionId: "ABCDEFGH1", transactionDateTime: "2026-12-07 12:00:00" });
  assert.equal(captured[0].url, "https://paytm.test/ecr/void");
  assert.deepEqual(Object.keys(JSON.parse(captured[0].body).body).sort(), [
    "merchantTransactionId",
    "paytmMid",
    "paytmTid",
    "transactionDateTime"
  ]);
});

test("network failure / garbage response = not reached (caller treats as UNKNOWN, never failed or paid)", async () => {
  const down = createPaytmEdcClient(config, {
    fetchImpl: fakeFetch(() => {
      throw new TypeError("fetch failed");
    }, []),
    sign: async () => "C"
  });
  const a = await down.sale({ merchantTransactionId: "ABCDEFGH1", merchantReferenceNo: "R", amountPaise: 100, transactionDateTime: "x" });
  assert.equal(a.reached, false);

  const garbage = createPaytmEdcClient(config, { fetchImpl: fakeFetch({ hello: "world" }, []), sign: async () => "C" });
  const b = await garbage.status({ merchantTransactionId: "ABCDEFGH1", transactionDateTime: "x" });
  assert.equal(b.reached, false);
});

test("errors never leak the merchant key", async () => {
  const client = createPaytmEdcClient(config, {
    fetchImpl: fakeFetch(() => {
      throw new Error(`boom ${config.merchantKey}`);
    }, []),
    sign: async () => "C"
  });
  const res = await client.sale({ merchantTransactionId: "ABCDEFGH1", merchantReferenceNo: "R", amountPaise: 1, transactionDateTime: "x" });
  assert.ok(!String(res.error).includes(config.merchantKey));
});

test("void mapping: accepted vs declined; confirmation via status event=VOID", () => {
  assert.equal(mapVoidResponse({ resultStatus: "A", resultCodeId: "0009" }).accepted, true);
  assert.equal(mapVoidResponse({ resultStatus: "F", resultCodeId: "0182" }).accepted, false);
  assert.equal(mapVoidStatusResponse({ resultCodeId: "0000", resultCode: "SUCCESS" }).state, "voided");
  assert.equal(mapVoidStatusResponse({ resultCodeId: "0090" }).state, "failed");
  assert.equal(mapVoidStatusResponse({ resultCodeId: "0180" }).state, "pending");
  assert.equal(mapVoidStatusResponse({ resultCodeId: "0012" }).state, "unknown");
});

test("same-day rule uses the IST calendar day", () => {
  assert.equal(istDay(new Date("2026-12-06T18:29:00Z")), "2026-12-06"); // 23:59 IST
  assert.equal(istDay(new Date("2026-12-06T18:31:00Z")), "2026-12-07"); // 00:01 IST
});
