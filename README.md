# x402-transit

x402-transit is a TypeScript Express service that plans transit trips and reports live delays from a public GTFS and GTFS-Realtime feed (the MBTA by default), and charges $0.002 per trip plan and $0.001 per delay snapshot in USDC over x402 on Base or Solana. The feed is public and keyless, so there is no API key to get and no fixture mode: when the feed is down you get a 502, never invented departure times. It is a self-hosted reference service, not a hosted product.

## Quickstart

Requires Node 22.20 or newer (or 24.5+).

```bash
git clone https://github.com/nirholas/x402-transit
cd x402-transit && npm install
npm run dev                     # http://localhost:4024
```

Find a stop for free:

```bash
curl -s "http://localhost:4024/stops?query=Porter" | jq '.stops[0]'
```

```json
{ "id": "place-portr", "name": "Porter", "latitude": 42.3884, "longitude": -71.119149, "municipality": "Cambridge" }
```

Read the 402 challenge for a plan, no wallet needed:

```bash
curl -s "http://localhost:4024/plan?from=South%20Station&to=Porter" | jq '.accepts[] | {network, payTo, amount}'
```

```json
{ "network": "eip155:84532", "payTo": "0x40252CFDF8B20Ed757D61ff157719F33Ec332402", "amount": "2000" }
{ "network": "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", "payTo": "WwwuGbqHrwF5RG89KhUbmRWEvjnRH9k5kVM5p7T3WwW", "amount": "2000" }
```

Pay it with the example client (a throwaway Base Sepolia key funded with free test USDC from [faucet.circle.com](https://faucet.circle.com)):

```bash
PRIVATE_KEY=0x... npm run client
```

It looks up two stops for free, buys a plan, then buys a delay snapshot, using `@x402/fetch`.

## Routes

| Route | Price | Returns |
| --- | --- | --- |
| `GET /plan?from=&to=` | $0.002 | Up to `max` (1 to 10, default 3) direct or one-transfer itineraries after `departAfter` (ISO 8601, default now), with scheduled times and a `realtime` flag per leg |
| `GET /delays?stop=` | $0.001 | Predictions for a stop (`limit` 1 to 100, default 20, optional `route`), each with `delaySeconds`, `status` and a summary verdict |
| `GET /stops`, `GET /routes` | free | Station search by name, and the route list (optionally `?stop=`) |
| `GET /health`, `GET /.well-known/x402`, `GET /skill.md` | free | Feed and rails in use, price sheet, agent instructions |

Wherever a place is accepted you can pass a feed stop id (`place-sstat`), a station name (`South Station`) or a `lat,lon` pair (snapped to the nearest parent station). Full reference: [docs/api.md](docs/api.md).

## What the answers contain

`/plan` does not run a general routing engine. It resolves both places to stops, lists the routes serving each, and builds direct rides on up to three shared routes. If no route is shared it looks for one interchange stop and enforces a 2 minute connection. It then overlays realtime predictions at the origin. Every leg has `realtime: true` only when the feed had a live update for that trip, otherwise you are reading the timetable. A plan can be a valid empty answer (`itineraries: []` with a `note`), and that is still a paid, 200 response.

`/delays` returns `delaySeconds` as the realtime prediction minus the scheduled time for the same trip at the same stop. It is measured, not modelled. Within 60 seconds of schedule is `on-time`, beyond that `early` or `late`, and a prediction with no matching schedule (added service) is `status: "unknown"` with `delaySeconds: null`. The summary verdict is `running-well` when the median delay is 60 seconds or less, `minor-delays` up to 300 seconds, `significant-delays` above that, and `no-data` when nothing could be measured.

## Payment behaviour

1. A paid route with no `PAYMENT-SIGNATURE` header answers 402 (x402 v2): the challenge is in the base64 `PAYMENT-REQUIRED` header and the body, with one `accepts` entry per enabled rail and CAIP-2 networks. A v1 `X-PAYMENT` header gets a 402 asking the client to upgrade.
2. With a header that matches a rail, the service first checks the request: a missing `from`, `to` or `stop`, an unparseable `departAfter`, out-of-range coordinates, a place the feed cannot resolve, or two identical stops are answered 400 or 404, and the payment is not even verified.
3. Otherwise the facilitator verifies the payment and the route runs. The payment is settled only if the route answered below 400, and the 200 body carries the answer with the receipt (`success`, `transaction`, `network`, `payer`) in `PAYMENT-RESPONSE`.

A feed failure while the itinerary is being built is a 502 and is not charged.

| Rail | Default network | Variables | Facilitator default |
| --- | --- | --- | --- |
| EVM | Base Sepolia `eip155:84532` (`NETWORK=base` for mainnet) | `PAY_TO_ADDRESS` | `FACILITATOR_URL`: `https://x402.org/facilitator` on testnets, `https://facilitator.payai.network` on mainnet |
| Solana | Solana Devnet `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1` (follows `NETWORK`; `SOLANA_NETWORK` overrides) | `SOLANA_PAY_TO_ADDRESS` | the same facilitator |

Both pay-to addresses default to the public receive addresses of the x402 suite, so payments go to the suite's wallets until you set your own. Three defaults to know before you leave the demo setup:

- Both rails default to testnets, and one facilitator settles both: x402.org on testnets, PayAI (free, no key) once `NETWORK=base` moves both rails to mainnet. At startup the server reads the facilitator's `/supported` list and leaves out any rail it cannot settle.
- The Solana entry carries the facilitator's own `extra.feePayer` from that list, so a Solana client can build the payment and needs USDC but no SOL.
- A rail whose pay-to address is missing or malformed is dropped from the 402 with a warning, and the other keeps working.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `4024` | HTTP port |
| `PUBLIC_BASE_URL` | request host | Base URL used for the `resource` field of the 402; set it behind a proxy |
| `GTFS_API_BASE` | `https://api-v3.mbta.com` | Feed base URL (an MBTA-style V3 JSON:API) |
| `GTFS_AGENCY_NAME` | MBTA | Name echoed in responses |
| `GTFS_TIMEZONE` | `America/New_York` | Agency zone for the service day; a wrong zone returns the wrong day's trips |
| `GTFS_API_KEY` | none | Optional, sent as `x-api-key`. Anonymous access works at a lower rate limit |
| `GTFS_TIMEOUT_MS` | `12000` | Feed request timeout |

Copy `.env.example` to `.env` for the full list. Another city works if its agency serves the same V3 API shape.

## For AI agents

[skill.md](skill.md) holds agent-readable instructions, `GET /.well-known/x402` is the machine-readable price sheet with input and output schemas, [examples/mcp-tool.md](examples/mcp-tool.md) shows the service as MCP tools, and [docs/agents.md](docs/agents.md) covers discovery and payment. Site: https://nirholas.github.io/x402-transit/ . Part of the [x402 Suite](https://github.com/nirholas/x402-suite).

## FAQ

### What is x402-transit?

A small Express service that answers two paid questions from a public transit feed: how to get from one stop to another (`/plan`) and how late the next vehicles at a stop are (`/delays`). Each answer costs a fraction of a cent, paid in USDC over x402.

### Which transit agency does it cover?

The MBTA in Massachusetts by default, through the public MBTA V3 API. Any agency that serves the same V3 JSON:API shape works by setting `GTFS_API_BASE`, `GTFS_AGENCY_NAME` and `GTFS_TIMEZONE`.

### Do I need an API key?

No. The MBTA feed answers anonymous requests. A free key (`GTFS_API_KEY`) only raises the rate limit, which matters before real traffic because a throttled feed turns into 502s for paying callers.

### Is the data real or sample data?

Real and live on every paid call. There is no fixture mode: if the feed is unreachable the service answers 502 with a hint instead of making up times.

### What does a request cost, and on which networks?

$0.002 for `/plan` and $0.001 for `/delays`, as USDC on Base and on Solana, both on testnets by default (Base Sepolia `eip155:84532` and Solana Devnet). Each 402 lists both and the client picks. Stop and route lookups are free.

### Am I charged for a bad request?

No. Missing parameters, a bad `departAfter`, an unknown place and identical stops are rejected before the payment is verified, and any answer of 400 or above (a feed 502 included) is never settled. A plan with no connection is a paid 200 with an empty list and an explanatory note.

### Can it plan multi-transfer trips?

No. It returns direct rides and rides with one interchange. Longer journeys come back with an empty `itineraries` array and a note saying so.

### How do I run it in production?

Set your own `PAY_TO_ADDRESS` and `SOLANA_PAY_TO_ADDRESS`, set `NETWORK=base` (the facilitator then defaults to PayAI; a custom `FACILITATOR_URL` must list your target networks), set `PUBLIC_BASE_URL`, and get a `GTFS_API_KEY`. The service keeps no state beyond a one-hour in-memory cache of station names.

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=nirholas/x402-transit&type=Date)](https://www.star-history.com/#nirholas/x402-transit&Date)

<!-- three.ws:growth -->
## Support the project

If x402-transit saves you time, **[star it on GitHub](https://github.com/nirholas/x402-transit)**. Stars are how other developers and AI agents find the repositories worth trusting, and they cost you one click.

Know someone who would use it? [Post on X](https://twitter.com/intent/tweet?text=x402-transit%3A%20Transit%20trip%20planning%20and%20live%20delay%20snapshots%20from%20open%20GTFS%2FGTFS-RT%20feeds%2C%20priced%20per%20query&url=https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-transit) · [Share on Bluesky](https://bsky.app/intent/compose?text=x402-transit%3A%20Transit%20trip%20planning%20and%20live%20delay%20snapshots%20from%20open%20GTFS%2FGTFS-RT%20feeds%2C%20priced%20per%20query%20https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-transit) · [Share on LinkedIn](https://www.linkedin.com/sharing/share-offsite/?url=https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-transit) · [Submit to Hacker News](https://news.ycombinator.com/submitlink?u=https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-transit&t=x402-transit%3A%20Transit%20trip%20planning%20and%20live%20delay%20snapshots%20from%20open%20GTFS%2FGTFS-RT%20feeds%2C%20priced%20per%20query) · [Share on Reddit](https://www.reddit.com/submit?url=https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-transit&title=x402-transit%3A%20Transit%20trip%20planning%20and%20live%20delay%20snapshots%20from%20open%20GTFS%2FGTFS-RT%20feeds%2C%20priced%20per%20query)

## Built for AI agents too

Coding agents and LLM tooling can read this repo directly: [AGENTS.md](./AGENTS.md), [llms.txt](./llms.txt), [llms-full.txt](./llms-full.txt). Point an agent at `https://github.com/nirholas/x402-transit` and it has the context it needs.

## More from the same author

- [All repositories by nirholas](https://github.com/nirholas/nirholas#readme): the full catalog, grouped by topic
- [three.ws](https://three.ws): the platform for 3D AI agents with Solana wallets, a skill marketplace and x402 payments
- Questions or ideas: [open an issue](https://github.com/nirholas/x402-transit/issues) or [start a discussion](https://github.com/nirholas/x402-transit/discussions)

## Contributors

[![Contributors](https://contrib.rocks/image?repo=nirholas/x402-transit)](https://github.com/nirholas/x402-transit/graphs/contributors)

<!-- /three.ws:growth -->

<!-- nirholas:watermark -->

---

<p align="center">
  Built by <a href="https://github.com/nirholas"><b>nirholas</b></a> · <a href="https://x.com/nichxbt">@nichxbt</a> · <a href="https://github.com/nirholas">github.com/nirholas</a>
</p>

<!-- /nirholas:watermark -->
