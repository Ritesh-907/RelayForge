import dnsCallback, { type LookupAddress } from "node:dns";
import dns from "node:dns/promises";
import type { LookupFunction } from "node:net";
import ipaddr from "ipaddr.js";
import { Agent } from "undici";
import { ssrfRejected, validationError } from "../shared/errors.js";

const ALLOWED_SCHEMES = new Set(["http:", "https:"]);
const BLOCKED_HOSTNAMES = new Set(["localhost", "ip6-localhost", "ip6-loopback"]);
const BLOCKED_HOSTNAME_SUFFIXES = [".localhost", ".local", ".internal"];

const BLOCKED_RANGES = new Set([
  "unspecified",
  "broadcast",
  "multicast",
  "linkLocal",
  "loopback",
  "carrierGradeNat",
  "private",
  "reserved",
  "uniqueLocal",
  "ipv4Mapped",
  "rfc6145",
  "6to4",
  "teredo",
  "amt",
  "as112",
  "as112v6",
  "benchmarking",
  "orchid2",
  "deprecated"
]);

export class SsrfBlockedError extends Error {
  public readonly code = "SSRF_BLOCKED";

  constructor(message: string) {
    super(message);
    this.name = "SsrfBlockedError";
  }
}

/**
 * Returns true when an IP address belongs to loopback, private, link-local,
 * multicast, carrier-grade NAT, or reserved ranges (including IPv4-mapped IPv6).
 */
export function isBlockedIpAddress(rawIp: string): boolean {
  let addr: ipaddr.IPv4 | ipaddr.IPv6;
  try {
    addr = ipaddr.parse(rawIp);
  } catch {
    return true;
  }

  if (addr.kind() === "ipv6") {
    const v6 = addr as ipaddr.IPv6;
    if (v6.isIPv4MappedAddress()) {
      const v4 = v6.toIPv4Address();
      return BLOCKED_RANGES.has(v4.range());
    }
    return BLOCKED_RANGES.has(v6.range());
  }

  return BLOCKED_RANGES.has(addr.range());
}

export function isBlockedHostname(rawHostname: string): boolean {
  const hostname = rawHostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    BLOCKED_HOSTNAMES.has(hostname) ||
    BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
  );
}

export interface DestinationValidationOptions {
  allowPrivateTargets?: boolean;
  dnsLookup?: (hostname: string) => Promise<LookupAddress[]>;
}

/**
 * Validates that a webhook destination URL uses http/https, has no embedded
 * credentials, does not target blocked hostnames or reserved/private IP ranges,
 * and resolves only to public IPs (unless explicitly allowed in dev/test).
 */
export async function validateDestinationUrl(
  rawUrl: string,
  options: DestinationValidationOptions = {}
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw validationError("Invalid destination URL format", [
      { path: "url", message: "Must be a valid URL" }
    ]);
  }

  if (!ALLOWED_SCHEMES.has(parsed.protocol)) {
    throw validationError("Destination URL must use http or https", [
      { path: "url", message: "Only http and https schemes are allowed" }
    ]);
  }

  if (parsed.username || parsed.password) {
    throw validationError("Destination URL must not contain embedded credentials", [
      { path: "url", message: "Remove username/password from URL" }
    ]);
  }

  const allowPrivate = options.allowPrivateTargets ?? false;
  if (allowPrivate) {
    return parsed;
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (isBlockedHostname(hostname)) {
    throw ssrfRejected("Destination hostname resolves to a restricted internal target");
  }

  if (ipaddr.isValid(hostname)) {
    if (isBlockedIpAddress(hostname)) {
      throw ssrfRejected("Destination IP address is in a blocked private or reserved range");
    }
    return parsed;
  }

  const lookupFn =
    options.dnsLookup ??
    ((host: string) => dns.lookup(host, { all: true, verbatim: true }));

  let addresses: LookupAddress[];
  try {
    addresses = await lookupFn(hostname);
  } catch {
    throw validationError("Destination hostname could not be resolved", [
      { path: "url", message: "DNS lookup failed for destination host" }
    ]);
  }

  if (addresses.length === 0) {
    throw validationError("Destination hostname resolved to zero addresses", [
      { path: "url", message: "DNS lookup returned no addresses" }
    ]);
  }

  for (const entry of addresses) {
    if (isBlockedIpAddress(entry.address)) {
      throw ssrfRejected(
        "Destination hostname resolved to a blocked private or reserved IP address"
      );
    }
  }

  return parsed;
}

/**
 * Creates a socket-level DNS lookup hook that resolves hostnames once,
 * validates every returned IP against SSRF blocklists, and pins the validated
 * IP directly to the TCP connection to prevent DNS rebinding (TOCTOU).
 */
export function createSsrfSafeLookup(
  options: DestinationValidationOptions = {}
): LookupFunction {
  const allowPrivate = options.allowPrivateTargets ?? false;
  const resolveAll =
    options.dnsLookup ??
    ((host: string) => dns.lookup(host, { all: true, verbatim: true }));

  return (hostname, lookupOpts, callback) => {
    if (allowPrivate) {
      dnsCallback.lookup(hostname, lookupOpts, callback);
      return;
    }

    const cleanHost = hostname.toLowerCase().replace(/^\[|\]$/g, "");
    const returnAll =
      typeof lookupOpts === "object" &&
      lookupOpts !== null &&
      lookupOpts.all === true;
    const requestedFamily =
      typeof lookupOpts === "number"
        ? lookupOpts
        : typeof lookupOpts === "object" && lookupOpts !== null
          ? lookupOpts.family
          : undefined;

    const deliverError = (err: Error) => {
      if (returnAll) {
        (
          callback as (
            err: NodeJS.ErrnoException | null,
            addresses: LookupAddress[]
          ) => void
        )(err as NodeJS.ErrnoException, []);
      } else {
        (
          callback as (
            err: NodeJS.ErrnoException | null,
            address: string,
            family: number
          ) => void
        )(err as NodeJS.ErrnoException, "", 4);
      }
    };

    if (isBlockedHostname(cleanHost)) {
      deliverError(
        new SsrfBlockedError("Blocked internal hostname at connection time")
      );
      return;
    }

    if (ipaddr.isValid(cleanHost)) {
      if (isBlockedIpAddress(cleanHost)) {
        deliverError(
          new SsrfBlockedError("Blocked private or reserved IP at connection time")
        );
        return;
      }
      const parsed = ipaddr.parse(cleanHost);
      const family = parsed.kind() === "ipv6" ? 6 : 4;
      if (returnAll) {
        (
          callback as (
            err: NodeJS.ErrnoException | null,
            addresses: LookupAddress[]
          ) => void
        )(null, [{ address: cleanHost, family }]);
      } else {
        (
          callback as (
            err: NodeJS.ErrnoException | null,
            address: string,
            family: number
          ) => void
        )(null, cleanHost, family);
      }
      return;
    }

    void resolveAll(cleanHost)
      .then((addresses) => {
        if (addresses.length === 0) {
          deliverError(new Error(`DNS lookup returned no addresses for ${cleanHost}`));
          return;
        }

        // Validate ALL returned addresses before connecting to any of them
        for (const entry of addresses) {
          if (isBlockedIpAddress(entry.address)) {
            deliverError(
              new SsrfBlockedError(
                "Destination hostname resolved to a blocked private or reserved IP"
              )
            );
            return;
          }
        }

        const filtered =
          requestedFamily === 4 || requestedFamily === 6
            ? addresses.filter((a) => a.family === requestedFamily)
            : addresses;

        if (filtered.length === 0) {
          deliverError(
            new Error(`No IPv${requestedFamily} addresses found for ${cleanHost}`)
          );
          return;
        }

        if (returnAll) {
          (
            callback as (
              err: NodeJS.ErrnoException | null,
              addresses: LookupAddress[]
            ) => void
          )(null, filtered);
        } else {
          const chosen = filtered[0]!;
          (
            callback as (
              err: NodeJS.ErrnoException | null,
              address: string,
              family: number
            ) => void
          )(null, chosen.address, chosen.family);
        }
      })
      .catch((err) => {
        deliverError(err instanceof Error ? err : new Error(String(err)));
      });
  };
}

/**
 * Builds an `undici` Agent configured with SSRF-safe DNS pinning.
 */
export function createSsrfSafeAgent(
  options: DestinationValidationOptions = {}
): Agent {
  return new Agent({
    connect: {
      lookup: createSsrfSafeLookup(options)
    }
  });
}
