/**
 * The only way this app talks to an MCP server.
 *
 * Someone types the server's address into a form, and this app shares a network
 * with its own database, file storage and model server. So every request, sign-in
 * discovery included, goes through `mcpFetch`, which:
 *
 * - needs https, and refuses any address that is not public;
 * - checks the address the socket is about to use, not an earlier lookup, so a
 *   name that resolves differently the second time gets nowhere;
 * - never follows a redirect, which would otherwise be a way around both;
 * - stops reading a reply that is too large.
 *
 * An MCP server on the private network is allowed by naming its host in
 * MCP_PRIVATE_HOSTS, which only whoever runs the server can set.
 *
 * Built on node:https rather than global fetch because fetch has no hook for
 * the address without adding undici as a dependency.
 */

import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Readable, Transform } from "node:stream";

const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const HEADERS_TIMEOUT_MS = 30_000;

/** The address is not one this app will connect to. The message is safe to show. */
export class McpAddressError extends Error {
  constructor(message = "That address is on a private network, so the app won't connect to it.") {
    super(message);
    this.name = "McpAddressError";
  }
}

const notPublic = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const) {
  notPublic.addSubnet(network, prefix, "ipv4");
}
// Public IPv6 is 2000::/3. These are the ranges inside it that carry an IPv4
// address or are reserved; everything outside it is refused in isPublicAddress.
for (const [network, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
] as const) {
  notPublic.addSubnet(network, prefix, "ipv6");
}
const globalIpv6 = new BlockList();
globalIpv6.addSubnet("2000::", 3, "ipv6");

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !notPublic.check(address, "ipv4");
  if (family === 6) return globalIpv6.check(address, "ipv6") && !notPublic.check(address, "ipv6");
  return false;
}

function isApprovedPrivateHost(hostname: string): boolean {
  return (process.env.MCP_PRIVATE_HOSTS ?? "")
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean)
    .includes(hostname.toLowerCase());
}

/** Parses and checks an address, throwing `McpAddressError` with a sentence to show. */
export function checkMcpUrl(raw: string | URL): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new McpAddressError("That is not a web address. It should look like https://example.com/mcp.");
  }
  if (url.username || url.password) {
    throw new McpAddressError("Leave the user name and password out of the address.");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (isApprovedPrivateHost(hostname) && (url.protocol === "https:" || url.protocol === "http:")) return url;
  if (url.protocol !== "https:") throw new McpAddressError("The address must start with https://.");
  if (isIP(hostname) && !isPublicAddress(hostname)) throw new McpAddressError();
  return url;
}

/** Resolves a name for the socket, refusing it if any of its addresses is not public. */
const publicLookup: LookupFunction = (hostname, options, callback) => {
  const attempt = (left: number) => {
    dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
      // The server's DNS is known to time out now and then.
      if (error?.code === "EAI_AGAIN" && left > 0) return attempt(left - 1);
      if (error) return callback(error, "", 0);
      if (addresses.length === 0 || !addresses.every(({ address }) => isPublicAddress(address))) {
        return callback(new McpAddressError(), "", 0);
      }
      if (options.all) return callback(null, addresses);
      callback(null, addresses[0].address, addresses[0].family);
    });
  };
  attempt(2);
};

export async function mcpFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  const url = checkMcpUrl(input);
  const request = new Request(url, init);
  const body = request.body ? Buffer.from(await request.arrayBuffer()) : null;
  const headers = { ...Object.fromEntries(request.headers), "accept-encoding": "identity" };
  const lookup = isApprovedPrivateHost(url.hostname.replace(/^\[|\]$/g, "")) ? undefined : publicLookup;

  return new Promise((resolve, reject) => {
    const outgoing = (url.protocol === "https:" ? https : http).request(
      url,
      { method: request.method, headers, signal: init?.signal ?? undefined, ...(lookup ? { lookup } : {}) },
      (incoming) => {
        clearTimeout(timer);
        const status = incoming.statusCode ?? 502;
        const replyHeaders = new Headers();
        for (const [name, value] of Object.entries(incoming.headers)) {
          for (const item of [value ?? []].flat()) replyHeaders.append(name, item);
        }
        if (status === 204 || status === 205 || status === 304) {
          incoming.resume();
          return resolve(new Response(null, { status, headers: replyHeaders }));
        }
        let received = 0;
        const capped = new Transform({
          transform(chunk: Buffer, _encoding, done) {
            received += chunk.length;
            if (received > MAX_RESPONSE_BYTES) done(new Error("The MCP server's reply was too large."));
            else done(null, chunk);
          },
        });
        incoming.on("error", (error) => capped.destroy(error));
        capped.on("error", () => incoming.destroy());
        capped.on("close", () => incoming.destroy());
        resolve(
          new Response(Readable.toWeb(incoming.pipe(capped)) as ReadableStream, { status, headers: replyHeaders })
        );
      }
    );
    const timer = setTimeout(
      () => outgoing.destroy(new Error("The MCP server took too long to answer.")),
      HEADERS_TIMEOUT_MS
    );
    outgoing.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    outgoing.end(body ?? undefined);
  });
}
