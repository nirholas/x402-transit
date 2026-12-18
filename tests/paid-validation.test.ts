/**
 * The paywall verifies a payment, runs the route and settles only answers below
 * 400; input the service can reject is rejected even earlier, by the route
 * precheck, before the facilitator is asked to verify anything. These tests send
 * a well-formed x402 v2 PAYMENT-SIGNATURE header to a real app instance whose
 * facilitator and GTFS feed are local HTTP servers, and count how many times the
 * facilitator was asked to verify and settle.
 */
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";

const facilitatorCalls = { verify: 0, settle: 0 };
let settleFails = false;

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
}

const facilitator = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/supported") {
      res.end(
        JSON.stringify({
          kinds: [
            { x402Version: 2, scheme: "exact", network: "eip155:84532" },
            {
              x402Version: 2,
              scheme: "exact",
              network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
              extra: { feePayer: "CKPKJWNdJEqa81x7CkZ14BVPiY6y16Sxs7owznqtWYp5" },
            },
          ],
          extensions: [],
          signers: {},
        }),
      );
    } else if (req.url === "/verify") {
      facilitatorCalls.verify += 1;
      res.end(JSON.stringify({ isValid: true, payer: "0x1111111111111111111111111111111111111111" }));
    } else if (req.url === "/settle") {
      facilitatorCalls.settle += 1;
      res.end(
        JSON.stringify(
          settleFails
            ? {
                success: false,
                errorReason: "insufficient_funds",
                network: "eip155:84532",
                transaction: "",
                payer: "0x1111111111111111111111111111111111111111",
              }
            : {
                success: true,
                network: "eip155:84532",
                transaction: "0x" + "ab".repeat(32),
                payer: "0x1111111111111111111111111111111111111111",
              },
        ),
      );
    } else {
      res.statusCode = 404;
      res.end("{}");
    }
  });
});

/** A one-station GTFS feed in the MBTA V3 JSON:API shape the service reads. */
const feed = createServer((req, res) => {
  res.setHeader("content-type", "application/vnd.api+json");
  const url = new URL(req.url ?? "/", "http://feed.local");
  if (url.pathname === "/stops" && url.searchParams.get("filter[location_type]") === "1") {
    res.end(
      JSON.stringify({
        data: [
          {
            id: "place-test",
            type: "stop",
            attributes: { name: "Test Station", latitude: 42.35, longitude: -71.06, municipality: "Boston" },
          },
          {
            id: "place-other",
            type: "stop",
            attributes: { name: "Other Station", latitude: 42.4, longitude: -71.1, municipality: "Cambridge" },
          },
        ],
      }),
    );
  } else if (url.pathname.startsWith("/stops/")) {
    res.statusCode = 404;
    res.end(JSON.stringify({ errors: [{ status: "404" }] }));
  } else {
    res.end(JSON.stringify({ data: [] }));
  }
});

let appServer: Server;
let base = "";

/** A v2 PaymentPayload for the Base Sepolia entry of the route's own 402 challenge. */
async function paymentHeader(path: string): Promise<string> {
  const challenge = await fetch(base + path);
  const required = JSON.parse(
    Buffer.from(challenge.headers.get("payment-required") ?? "", "base64").toString("utf8"),
  ) as { resource: unknown; accepts: { network: string }[] };
  const accepted = required.accepts.find((a) => a.network === "eip155:84532");
  assert.ok(accepted, "the 402 offers Base Sepolia");
  const payload = {
    x402Version: 2,
    resource: required.resource,
    accepted,
    payload: {
      signature: "0x" + "11".repeat(65),
      authorization: {
        from: "0x1111111111111111111111111111111111111111",
        to: "0x40252CFDF8B20Ed757D61ff157719F33Ec332402",
        value: "2000",
        validAfter: "0",
        validBefore: String(Math.floor(Date.now() / 1000) + 600),
        nonce: "0x" + "22".repeat(32),
      },
    },
  };
  return Buffer.from(JSON.stringify(payload)).toString("base64");
}

async function paid(
  path: string,
): Promise<{ status: number; body: Record<string, unknown>; receipt: string | null }> {
  const res = await fetch(base + path, { headers: { "PAYMENT-SIGNATURE": await paymentHeader(path) } });
  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
    receipt: res.headers.get("payment-response"),
  };
}

before(async () => {
  const facilitatorPort = await listen(facilitator);
  const feedPort = await listen(feed);
  process.env.FACILITATOR_URL = `http://127.0.0.1:${facilitatorPort}`;
  process.env.GTFS_API_BASE = `http://127.0.0.1:${feedPort}`;
  const { app } = await import("../src/app.js");
  appServer = createServer(app);
  base = `http://127.0.0.1:${await listen(appServer)}`;
});

after(() => {
  appServer.close();
  facilitator.close();
  feed.close();
});

beforeEach(() => {
  facilitatorCalls.verify = 0;
  facilitatorCalls.settle = 0;
  settleFails = false;
});

describe("a paid request that the service would reject is rejected before settlement", () => {
  it("GET /plan without from and to is a 400 and nothing is settled", async () => {
    const { status, body } = await paid("/plan");
    assert.equal(status, 400);
    assert.equal(body.error, "bad_request");
    assert.deepEqual(facilitatorCalls, { verify: 0, settle: 0 });
  });

  it("GET /plan with an unparseable departAfter is a 400 and nothing is settled", async () => {
    const { status } = await paid("/plan?from=42.35,-71.06&to=42.36,-71.05&departAfter=tomorrow-ish");
    assert.equal(status, 400);
    assert.deepEqual(facilitatorCalls, { verify: 0, settle: 0 });
  });

  it("GET /plan with out-of-range coordinates is a 400 and nothing is settled", async () => {
    const { status } = await paid("/plan?from=95,10&to=42.36,-71.05");
    assert.equal(status, 400);
    assert.deepEqual(facilitatorCalls, { verify: 0, settle: 0 });
  });

  it("GET /plan with a station name the feed does not know is a 404 and nothing is settled", async () => {
    const { status, body } = await paid("/plan?from=Test%20Station&to=Nowhere%20At%20All");
    assert.equal(status, 404);
    assert.equal(body.error, "not_found");
    assert.deepEqual(facilitatorCalls, { verify: 0, settle: 0 });
  });

  it("GET /delays without a stop is a 400 and nothing is settled", async () => {
    const { status } = await paid("/delays");
    assert.equal(status, 400);
    assert.deepEqual(facilitatorCalls, { verify: 0, settle: 0 });
  });

  it("GET /delays for an unknown stop is a 404 and nothing is settled", async () => {
    const { status } = await paid("/delays?stop=Nowhere%20At%20All");
    assert.equal(status, 404);
    assert.deepEqual(facilitatorCalls, { verify: 0, settle: 0 });
  });
});

describe("a valid paid request still settles once", () => {
  it("GET /delays for a known station verifies and settles exactly once", async () => {
    const { status, receipt } = await paid("/delays?stop=Test%20Station");
    assert.equal(status, 200);
    assert.ok(receipt, "PAYMENT-RESPONSE receipt is present");
    assert.deepEqual(facilitatorCalls, { verify: 1, settle: 1 });
  });

  it("GET /plan between two known stations verifies and settles exactly once", async () => {
    const { status } = await paid("/plan?from=Test%20Station&to=Other%20Station");
    assert.equal(status, 200);
    assert.deepEqual(facilitatorCalls, { verify: 1, settle: 1 });
  });

  it("GET /plan with both ends on the same station is a 400 and nothing is settled", async () => {
    const { status } = await paid("/plan?from=Test%20Station&to=42.35,-71.06");
    assert.equal(status, 400);
    assert.deepEqual(facilitatorCalls, { verify: 0, settle: 0 });
  });

  it("an unpaid request is still a 402 challenge and touches no facilitator", async () => {
    const res = await fetch(base + "/plan");
    assert.equal(res.status, 402);
    assert.ok(res.headers.get("payment-required"), "PAYMENT-REQUIRED header is present");
    assert.deepEqual(facilitatorCalls, { verify: 0, settle: 0 });
  });
});

describe("x402 v2 wire details", () => {
  it("a v1 X-PAYMENT header is refused with an upgrade error and touches no facilitator", async () => {
    const res = await fetch(base + "/delays?stop=Test%20Station", { headers: { "X-PAYMENT": "e30=" } });
    assert.equal(res.status, 402);
    assert.match(String(((await res.json()) as { error?: string }).error), /PAYMENT-SIGNATURE/);
    assert.deepEqual(facilitatorCalls, { verify: 0, settle: 0 });
  });

  it("a failed settlement answers 402 with no artifact", async () => {
    settleFails = true;
    const { status, body } = await paid("/delays?stop=Test%20Station");
    assert.equal(status, 402);
    assert.equal(body.error, "insufficient_funds");
    assert.equal(body.stop, undefined);
    assert.deepEqual(facilitatorCalls, { verify: 1, settle: 1 });
  });
});
