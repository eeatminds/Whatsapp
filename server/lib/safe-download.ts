import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';

/**
 * Downloads a file from a link someone else gave us (a calling service's recording link), without
 * letting that link reach this server's own network: https only, on the standard port, and every
 * address the name resolves to — checked again on each redirect and at the moment of connecting —
 * must be a public internet address. Size and time are capped, and no cookies or credentials of
 * ours are ever sent.
 */

const blocked = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
] as const) {
  blocked.addSubnet(net, bits, 'ipv4');
}
for (const [net, bits] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  blocked.addSubnet(net, bits, 'ipv6');
}

/** True for an address on the public internet (not this machine, a private network, or reserved). */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, 'ipv4');
  if (family === 6) {
    // An IPv4 address written as IPv6 (::ffff:10.0.0.1, ::ffff:a00:1) is judged as the IPv4 address it is.
    // (Node's BlockList would match it against IPv6 rules only.)
    const mapped = /^::ffff:(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/i.exec(address);
    if (mapped) {
      const v4 = mapped[1] ?? [parseInt(mapped[2], 16) >> 8, parseInt(mapped[2], 16) & 255, parseInt(mapped[3], 16) >> 8, parseInt(mapped[3], 16) & 255].join('.');
      return !blocked.check(v4, 'ipv4');
    }
    return !blocked.check(address, 'ipv6');
  }
  return false;
}

export class UnsafeLinkError extends Error {}

/** Resolves a name for a connection and refuses it when any of its addresses isn't public. */
export const publicOnlyLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (error, addresses: LookupAddress[]) => {
    if (error) return (callback as (e: Error) => void)(error);
    if (!addresses.length || addresses.some(a => !isPublicAddress(a.address))) {
      return (callback as (e: Error) => void)(new UnsafeLinkError('The link points to a private address'));
    }
    if ((options as { all?: boolean }).all) return (callback as (e: null, a: LookupAddress[]) => void)(null, addresses);
    (callback as (e: null, a: string, f: number) => void)(null, addresses[0].address, addresses[0].family);
  });
};

function checkUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UnsafeLinkError('Not a valid link');
  }
  if (url.protocol !== 'https:') throw new UnsafeLinkError('Only https links are downloaded');
  if (url.port && url.port !== '443') throw new UnsafeLinkError('Only links on the standard https port are downloaded');
  if (url.username || url.password) throw new UnsafeLinkError('Links with a user name or password are not downloaded');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && !isPublicAddress(host)) throw new UnsafeLinkError('The link points to a private address');
  if (!isIP(host) && !host.includes('.')) throw new UnsafeLinkError('The link has no internet address');
  return url;
}

export interface DownloadOptions {
  maxBytes: number;
  timeoutMs: number;
  maxRedirects?: number;
}

/** GETs a public https link, following up to a few redirects (each checked the same way). */
export async function downloadPublic(link: string, options: DownloadOptions): Promise<Buffer> {
  let url = checkUrl(link);
  const deadline = Date.now() + options.timeoutMs;
  for (let hop = 0; ; hop++) {
    const result = await getOnce(url, options.maxBytes, Math.max(1000, deadline - Date.now()));
    if ('data' in result) return result.data;
    if (hop >= (options.maxRedirects ?? 3)) throw new Error('The link redirected too many times');
    url = checkUrl(new URL(result.location, url).toString());
  }
}

function getOnce(url: URL, maxBytes: number, timeoutMs: number): Promise<{ data: Buffer } | { location: string }> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      url,
      { method: 'GET', lookup: publicOnlyLookup, headers: { 'user-agent': 'WA-Reach/1.0 (call recordings)', accept: 'audio/*, */*' }, agent: false },
      res => {
        const status = res.statusCode ?? 0;
        if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
          res.resume();
          return resolve({ location: res.headers.location });
        }
        if (status !== 200) {
          res.resume();
          return reject(new Error(status === 403 || status === 404 ? 'The recording link has expired or was removed' : `The recording link answered ${status}`));
        }
        const declared = Number(res.headers['content-length'] ?? 0);
        if (declared > maxBytes) {
          req.destroy();
          return reject(new Error('The recording is too large'));
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            req.destroy(new Error('The recording is too large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => resolve({ data: Buffer.concat(chunks) }));
        res.on('error', reject);
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error('The recording took too long to download')));
    req.on('error', reject);
    req.end();
  });
}
