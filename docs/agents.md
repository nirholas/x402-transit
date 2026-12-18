# For AI agents

How an autonomous agent discovers this service, pays, and what it gets back.

## Discovery

Three artifacts are published for machines:

1. **[`skill.md`](https://github.com/nirholas/x402-transit/blob/main/skill.md)**
   (repo root, also served at `{BASE_URL}/skill.md`) — plain-language
   instructions an LLM can read directly: endpoints, prices, params, response
   schemas, error codes, and budgeting notes.
2. **`{BASE_URL}/.well-known/x402`** — the machine-readable price sheet
   (`x402Version: 2`, the live payment rails, `resources[]` with price/networks/asset/input+output schemas).
   Each resource carries an `accepts[]` array listing **both rails**, so a
   budgeting agent knows before it spends whether it can pay from its Base
   balance, its Solana balance, or either. Registries like
   [x402scan.com](https://x402scan.com), the **x402 Bazaar**, and
   [agentic.market](https://agentic.market) index this format — submit your
   deployment URL there so agents find you without prior knowledge.
3. **`openapi.json`** (OpenAPI 3.1, including the 402 response schema) for
   codegen-style clients.

Every 402 also carries the x402 Bazaar discovery extension (`extensions.bazaar`)
with two halves: `input` describes how to build the request (method, path and query parameters)
and `output` is the JSON Schema of the 200 body you get once you have paid. Both
are generated from `openapi.json`, so a single 402 challenge is enough to call
`/plan` or `/delays` correctly without fetching anything else first.

## Protocol version

This service speaks **x402 v2**: `x402Version: 2` in every challenge, the
challenge in the `PAYMENT-REQUIRED` header (base64, same object as the body),
the payment in `PAYMENT-SIGNATURE`, the receipt in `PAYMENT-RESPONSE`, and
CAIP-2 network ids (`eip155:84532`, `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1`).
A v1 client that sends `X-PAYMENT` gets a 402 telling it to upgrade. Use a v2
client such as `@x402/fetch`.

## Paying — two rails, your pick

Every paid route answers an unpaid request with a 402 whose `accepts[]` array
holds one payment-requirements object per rail:

| Rail | Network (default, CAIP-2) | Asset | payTo |
| --- | --- | --- | --- |
| EVM | Base Sepolia `eip155:84532` (or Base `eip155:8453`) | USDC | `0x40252CFDF8B20Ed757D61ff157719F33Ec332402` |
| Solana | Solana Devnet `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1` (or mainnet `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`) | USDC | `WwwuGbqHrwF5RG89KhUbmRWEvjnRH9k5kVM5p7T3WwW` |

One facilitator settles both rails: `x402.org/facilitator` on testnets,
`facilitator.payai.network` on mainnet, unless the operator sets
`FACILITATOR_URL`. Match on `network`, sign for that chain, and retry with
`PAYMENT-SIGNATURE`. The price, the route, and the returned artifact are
identical either way. The payment is settled only if the route answers below
400, so a bad parameter or an upstream error costs nothing.

### EVM with `@x402/fetch`

```ts
import { x402Client, wrapFetchWithPayment } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const client = new x402Client().register(
  "eip155:*",
  new ExactEvmScheme(privateKeyToAccount(process.env.PRIVATE_KEY as `0x${string}`)),
);
// Refuse anything over $0.05 (50000 atomic units) before it is signed.
client.onBeforePaymentCreation(async ({ selectedRequirements }) =>
  BigInt(selectedRequirements.amount) > 50_000n ? { abort: true, reason: "over cap" } : undefined,
);
const payFetch = wrapFetchWithPayment(fetch, client);
const res = await payFetch(
  "https://transit.example.com/plan?from=South%20Station&to=Porter",
);
const { itineraries } = await res.json();   // delivered now, not queued
```

The wrapper handles 402 → sign EIP-3009 USDC authorization → retry with
`PAYMENT-SIGNATURE`.

### Solana

Register the official SVM scheme on the same client; it builds the SPL USDC
transfer for the Solana `accepts` entry, with the facilitator's
`extra.feePayer` paying the SOL network fee, so the caller needs only USDC:

```ts
import { ExactSvmScheme } from "@x402/svm/exact/client";
import { createKeyPairSignerFromBytes } from "@solana/kit";
import { base58 } from "@scure/base";

const signer = await createKeyPairSignerFromBytes(base58.decode(process.env.SOLANA_PRIVATE_KEY!));
const client = new x402Client().register("solana:*", new ExactSvmScheme(signer));
const payFetch = wrapFetchWithPayment(fetch, client);
const artifact = await (await payFetch(url)).json();
```

## Resolve stops for free first

`GET /stops?query=Porter` turns a name into `place-portr` at no cost, and
`GET /routes?stop=…` gives you a `routeId` for the `/delays` filter. Both paid
routes also accept a bare name or `lat,lon`, so this is a convenience — but
guessing stop ids wastes round trips. A request with a payment header and an unresolvable stop is answered 404 before the payment is even verified, so it costs no money, but resolving first is still cheaper.

## What you get back

- **`/plan`** — itineraries with full legs: route, headsign, trip id, origin and
  destination stops, scheduled times, realtime predictions where available, and
  per-leg duration.
- **`/delays`** — a per-arrival breakdown plus a summary verdict for the stop.
- The USDC settlement receipt is in the `PAYMENT-RESPONSE` response header —
  base64 JSON with `success`, `transaction`, `network` (CAIP-2) and `payer`.
  Decode with `decodePaymentResponseHeader` from `@x402/core/http`, or
  `JSON.parse(atob(header))`.

Nothing here is a job you come back for. Every paid response contains the thing
you bought.

## Two fields that determine whether you should trust a time

**`realtime` on a plan leg.** `true` means the feed had a live update for that
trip, so `predictedDeparture` / `predictedArrival` reflect reality. `false` means
you are reading the timetable. Report it as "scheduled", never as "on time".

**`status` on a delay entry.** `"unknown"` with `scheduled: null` is added or
unscheduled service — there is no timetable entry to measure against, so there is
no delay figure. It is not a delay of zero, and it is common. Use
`summary.withSchedule` rather than `summary.predictions` as the denominator when
you characterise how a line is running.

Getting these two wrong is the main way an agent turns correct data into a
confidently wrong answer.

## No fixtures, by design

Unlike the keyed services in this suite, there is no fallback data here. The GTFS
feeds are public and keyless, so they are always called live, and an unreachable
feed produces a `502` with an explanatory `hint`. Treat that as "I don't know"
and retry or degrade — never substitute a timetable guess for it.

## Budgeting

- Stop and route lookup: **free**.
- Plan a trip: **$0.002**.
- Delay snapshot: **$0.001**.
- `/delays` is cheap enough to poll, which makes it the runaway-loop risk. Bound
  the loop in your agent; a per-call spend cap will not catch it.
- Read `amount` from the 402 rather than hardcoding prices, so an
  operator's repricing never surprises you.

## MCP integration

To give Claude these abilities as tools (`find_stop`, `plan_trip`,
`check_delays`, plus a free `service_info`), see
[`examples/mcp-tool.md`](https://github.com/nirholas/x402-transit/blob/main/examples/mcp-tool.md) —
a complete MCP server plus the `claude_desktop_config.json` entry, and the system
prompt lines that keep a model honest about `realtime` and `status`.

## Operator checklist for agent traffic

- Keep `/.well-known/x402` accurate — agents budget from it before paying, and it
  must list both rails if you accept both.
- Keep both `PAY_TO_ADDRESS` and `SOLANA_PAY_TO_ADDRESS` set unless you mean to
  turn a rail off; dropping one halves the wallets that can pay you.
- Set a free `GTFS_API_KEY`. Anonymous feed access is rate-limited, and a
  throttled feed becomes 502s for your paying callers.
- Set `GTFS_TIMEZONE` to the agency's zone if you point at another city —
  schedule queries filter by local service day, and a wrong zone silently returns
  the wrong day's trips.
- Set `PUBLIC_BASE_URL` in production so the `resource` in your 402 matches your
  real URL.
- List the deployment on x402scan.com / the x402 Bazaar / agentic.market.

Questions or listing help: **nichxbt@gmail.com**
