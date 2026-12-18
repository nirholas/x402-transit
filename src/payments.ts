/**
 * Dual-rail x402 v2 paywall: pay in USDC on **Base (EVM)** or **Solana**.
 * The client picks the rail; the 402 challenge advertises both.
 *
 * Flow:
 *   1. No `PAYMENT-SIGNATURE` header → 402 with the x402 v2 `PaymentRequired`
 *      object in the `PAYMENT-REQUIRED` header (base64) and as the JSON body.
 *      `accepts` holds one `exact` USDC requirement per enabled rail (CAIP-2
 *      networks); the route's request/response schema rides along as the
 *      Bazaar discovery extension (`extensions.bazaar`).
 *   2. `PAYMENT-SIGNATURE` present  → decode the v2 `PaymentPayload`, match its
 *      `accepted` requirement, run the route's `precheck` (input errors are
 *      answered here, before the facilitator is even asked to verify), then
 *      verify it with the facilitator.
 *   3. Verified                     → the route handler runs. The payment is
 *      settled only if the handler answered below 400, so a bad query, an
 *      unknown stop or a feed outage costs the buyer nothing. The receipt goes
 *      back in `PAYMENT-RESPONSE`.
 *   4. Anything else                → 402 again with the reason. A rail whose
 *      address is missing or malformed, or that the facilitator cannot settle,
 *      is dropped from `accepts`, never a crash.
 *
 * The protocol details (headers, CAIP-2, asset addresses, the Solana fee payer,
 * the Bazaar extension) live in `./x402.ts`, built on the official `@x402/*`
 * packages, so x402 v2 clients such as `@x402/fetch` work against it unchanged.
 *
 * This file is intentionally identical in shape across the x402 suite: an agent
 * that can pay one of these services can pay all of them.
 */
import type { NextFunction, Request, RequestHandler, Response } from "express";
import * as x402 from "./x402.js";
import type { Network } from "./x402.js";

export { DEFAULT_EVM_PAY_TO, DEFAULT_SOLANA_PAY_TO, X402_VERSION } from "./x402.js";

/** One paid route. Keys look like `"GET /search"` or `"GET /buy/:sku"`. */
export interface RouteSpec {
  /** Human price, e.g. `"$0.005"`. Converted to USDC atomic units (6 decimals). */
  price: string;
  /** Shown in the 402 challenge and in discovery listings. */
  description: string;
  mimeType?: string;
  /**
   * Route schema `{ input, output }`, published as the x402 v2 Bazaar
   * discovery extension (`extensions.bazaar`) in the 402 challenge.
   */
  outputSchema?: Record<string, unknown>;
  maxTimeoutSeconds?: number;
  /**
   * Runs after the `PAYMENT-SIGNATURE` header parsed and matched an accepted
   * rail, and before the facilitator verifies it. Return a problem to answer
   * with that status and body; nothing is verified or settled. The paywall
   * also settles only answers below 400, but rejecting known-bad input here
   * saves the facilitator round trip (a missing parameter, an unknown stop).
   */
  precheck?: (req: Request, res: Response) => Promise<RoutePrecheckProblem | null>;
}

/** A request the route would reject, answered before any payment is taken. */
export interface RoutePrecheckProblem {
  status: number;
  body: Record<string, unknown>;
}

export type RoutePrices = Record<string, RouteSpec>;

export interface RailConfig {
  id: "evm" | "solana";
  /** CAIP-2 network id, e.g. `eip155:84532` or `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1`. */
  network: Network;
  payTo: string;
  /** One facilitator settles both rails (see `FACILITATOR_URL` in `.env.example`). */
  facilitatorUrl: string;
}

/** Settlement details kept on `res.locals.x402` for the route handler. */
export interface PaymentReceipt {
  success: true;
  rail: "evm" | "solana";
  network: string;
  /** Empty until settlement: this paywall settles after the route succeeds. */
  transaction: string;
  payer: string | null;
  /** USDC atomic units (6 decimals). */
  amount: string;
  asset: "USDC";
}

const env = (key: string, fallback = ""): string => (process.env[key] ?? fallback).trim();

/**
 * The enabled rails from the environment. A rail with a missing or malformed
 * address is dropped with a warning (by `./x402.ts`): the service keeps selling
 * over whatever rail remains rather than failing to boot. Solana follows the
 * EVM network (Devnet with Base Sepolia, mainnet with Base) unless
 * `SOLANA_NETWORK` is set.
 */
export function buildRails(): RailConfig[] {
  const out: RailConfig[] = x402.configuredRailList().map((r) => ({
    id: r.rail,
    network: r.network,
    payTo: r.payTo,
    facilitatorUrl: x402.facilitatorUrl(),
  }));

  if (out.length === 0) {
    console.warn("[x402] No payment rails enabled — every paid route will answer 402 forever.");
  }
  if (!env("PAY_TO_ADDRESS") || !env("SOLANA_PAY_TO_ADDRESS")) {
    console.log(
      "[x402] Using suite default payTo — set PAY_TO_ADDRESS / SOLANA_PAY_TO_ADDRESS to receive funds yourself.",
    );
  }
  return out;
}

/** `"GET /buy/:sku"` → a method + path matcher. */
function compile(key: string): { method: string; test: (path: string) => boolean } {
  const [rawMethod, rawPath = "/"] = key.trim().split(/\s+/);
  const source =
    "^" +
    rawPath
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/:[A-Za-z0-9_]+/g, "[^/]+")
      .replace(/\*/g, ".*") +
    "/?$";
  const re = new RegExp(source);
  return { method: rawMethod.toUpperCase(), test: (p) => re.test(p) };
}

/** Absolute URL of the resource being purchased — goes into the challenge. */
function resourceUrl(req: Request): string {
  const base = env("PUBLIC_BASE_URL") || `${req.protocol}://${req.get("host") ?? "localhost"}`;
  return `${base.replace(/\/$/, "")}${req.originalUrl.split("?")[0]}`;
}

/**
 * The paywall. Mount once with the whole route map; routes absent from the map
 * are free.
 *
 * ```ts
 * app.use(paywall({ "GET /search": { price: "$0.005", description: "Flight offers" } }));
 * ```
 */
export function paywall(
  routePrices: RoutePrices,
  rails: RailConfig[] = buildRails(),
): RequestHandler {
  const compiled = Object.entries(routePrices).map(([key, route]) => ({
    route,
    ...compile(key),
  }));
  const networks = new Set<string>(rails.map((r) => r.network));
  const payTo: Partial<Record<RailConfig["id"], string>> = {};
  for (const r of rails) payTo[r.id] = r.payTo;

  return async function x402Paywall(req: Request, res: Response, next: NextFunction) {
    const match = compiled.find((c) => c.method === req.method.toUpperCase() && c.test(req.path));
    if (!match) return next(); // free route

    // Let browser clients read the challenge and the receipt.
    res.setHeader("Access-Control-Expose-Headers", x402.X402_CORS.exposeHeaders.join(", "));

    const resource: x402.ResourceDescription = {
      url: resourceUrl(req),
      description: match.route.description,
      mimeType: match.route.mimeType ?? "application/json",
    };

    let accepts: x402.PaymentRequirements[];
    try {
      accepts = (
        await x402.buildAccepts({
          price: match.route.price,
          payTo,
          maxTimeoutSeconds: match.route.maxTimeoutSeconds ?? 60,
        })
      ).filter((a) => networks.has(a.network));
    } catch (err) {
      res.status(503).json({
        error: "facilitator_unavailable",
        message: `Cannot reach the x402 facilitator: ${(err as Error).message}`,
      });
      return;
    }

    const extensions = x402.bazaarExtension(
      match.route.outputSchema as Parameters<typeof x402.bazaarExtension>[0],
    );
    const challenge = async (error: string): Promise<void> =>
      x402.sendPaymentRequired(res, await x402.paymentRequired(accepts, resource, error, extensions));

    const payment = x402.readPayment(req);
    if (payment.status === "none") {
      return challenge("PAYMENT-SIGNATURE header required — pay in USDC on Base or Solana, your pick.");
    }
    if (payment.status === "invalid") return challenge(payment.error);

    const selected = x402.matchRequirement(accepts, payment.payload);
    if (!selected) {
      return challenge(
        `No accepted requirements match network "${payment.payload.accepted.network}" / scheme "${payment.payload.accepted.scheme}".`,
      );
    }

    if (match.route.precheck) {
      let problem: RoutePrecheckProblem | null;
      try {
        problem = await match.route.precheck(req, res);
      } catch (err) {
        console.error(err);
        res.status(500).json({ error: "internal_error" });
        return;
      }
      if (problem) {
        res.status(problem.status).json(problem.body);
        return;
      }
    }

    try {
      const verification = await x402.verifyPayment(payment.payload, selected);
      if (!verification.isValid) {
        return challenge(`Payment invalid: ${verification.invalidReason ?? "unknown reason"}`);
      }

      const receipt: PaymentReceipt = {
        success: true,
        rail: x402.isSolana(selected.network) ? "solana" : "evm",
        network: selected.network,
        transaction: "",
        payer: verification.payer ?? null,
        amount: selected.amount,
        asset: "USDC",
      };
      res.locals.x402 = receipt;
      // Plans and delay snapshots are read-only, so settle only once the
      // handler has answered below 400: the buyer is never charged for an error.
      x402.settleOnSuccess(res, payment.payload, selected, {
        onSettled: (s) => {
          receipt.transaction = s.transaction;
          receipt.payer = s.payer ?? receipt.payer;
        },
      });
    } catch (err) {
      return challenge(`Facilitator error: ${(err as Error).message}`);
    }

    return next();
  };
}

/** One line per rail, for the startup banner. */
export function describeRails(rails: RailConfig[]): string[] {
  return rails.map(
    (r) =>
      `${r.id.padEnd(7)}${String(r.network).padEnd(40)}USDC → ${r.payTo}  via ${r.facilitatorUrl}`,
  );
}
