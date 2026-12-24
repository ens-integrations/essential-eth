import unfetch from 'isomorphic-unfetch';
import type { RPCError } from '../../classes/utils/fetchers';
import { buildFetchInit } from '../../classes/utils/fetchers';
import { hexlify } from '../../utils/bytes';
import { isAddress } from '../../utils/is-address';
import { keccak256 } from '../../utils/keccak256';
import { namehash } from '../../utils/namehash';
import { toChecksumAddress } from '../../utils/to-checksum-address';
import { toUtf8Bytes } from '../../utils/to-utf8-bytes';
import { toUtf8String } from '../../utils/to-utf8-string';
import type { BaseProvider } from '../BaseProvider';

/**
 * The ENS Universal Resolver, a proxy owned by the ENS DAO with the same address on every network ENS is deployed to.
 *
 * @see https://docs.ens.domains/resolvers/universal
 */
const UNIVERSAL_RESOLVER = '0xeeeeeeee14d718c2b47d9923deab1335e144eeee';

const RESOLVE_SELECTOR = '0x9061b923'; // resolve(bytes,bytes)
const REVERSE_SELECTOR = '0x5d78a217'; // reverse(bytes,uint256)
const ADDR_SELECTOR = '3b3b57de'; // addr(bytes32)
const ETH_COIN_TYPE = 60;

const OFFCHAIN_LOOKUP = '0x556f1830'; // OffchainLookup(address,string[],bytes,bytes4,bytes)
const MAX_OFFCHAIN_LOOKUPS = 10;

// Errors which mean "this name has no such record"
const NOT_FOUND_ERRORS = [
  '0x77209fe8', // ResolverNotFound(bytes)
  '0x1e9535f2', // ResolverNotContract(bytes,address)
  '0x7b1c461b', // UnsupportedResolverProfile(bytes4)
];
// Errors which mean "this address has no name which verifiably resolves back to it"
const REVERSE_ERRORS = [
  ...NOT_FOUND_ERRORS,
  '0x95c0c752', // ResolverError(bytes)
  '0xef9c03ce', // ReverseAddressMismatch(string,bytes)
  '0x01800152', // HttpError(uint16,string)
];

// The ABI helpers below take and return hex strings without the 0x prefix

const encodeWord = (value: number) => value.toString(16).padStart(64, '0');

const encodeBytes = (hex: string) =>
  encodeWord(hex.length / 2) + hex.padEnd(Math.ceil(hex.length / 64) * 64, '0');

// ABI-encodes two dynamic "bytes" arguments
const encodeTwoBytes = (a: string, b: string) => {
  const encodedA = encodeBytes(a);
  return (
    encodeWord(64) +
    encodeWord(64 + encodedA.length / 2) +
    encodedA +
    encodeBytes(b)
  );
};

// Reads the word at the given byte offset as a number
const readNumber = (hex: string, offset: number) =>
  parseInt(hex.slice(offset * 2, offset * 2 + 64), 16);

// Reads the "bytes" or "string" which starts at the given byte offset
const readBytes = (hex: string, offset: number) => {
  const start = (offset + 32) * 2;
  return hex.slice(start, start + readNumber(hex, offset) * 2);
};

// DNS-encodes a name. A label over 255 bytes does not fit, so its hash is used instead, like in viem
const dnsEncode = (name: string) =>
  name
    .split('.')
    .map((label) => {
      let bytes = toUtf8Bytes(label);
      if (bytes.length > 255) {
        bytes = toUtf8Bytes(`[${keccak256(bytes).slice(2)}]`);
      }
      return hexlify(bytes.length).slice(2) + hexlify(bytes).slice(2);
    })
    .join('') + '00';

/**
 * Asks the gateways of an OffchainLookup for a response, in order, until one succeeds
 *
 * @see https://eips.ethereum.org/EIPS/eip-3668#client-lookup-protocol
 * @param urls
 * @param sender
 * @param data
 */
async function fetchFromGateways(
  urls: string[],
  sender: string,
  data: string,
): Promise<string> {
  let lastError: unknown = new Error('No supported CCIP-Read gateway');
  for (const url of urls) {
    // "x-batch-gateway:true" may be listed too, for clients with a built-in batch gateway
    if (!/^https?:/.test(url)) {
      continue;
    }
    try {
      const response = await unfetch(
        url.replace('{sender}', sender).replace('{data}', data),
        url.includes('{data}') ? undefined : buildFetchInit({ data, sender }),
      );
      if (!response.ok) {
        throw new Error(`CCIP-Read gateway responded with ${response.status}`);
      }
      return (await response.json()).data;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

/**
 * Calls the Universal Resolver, following any CCIP-Read (ERC-3668) lookups it asks for
 *
 * @param provider
 * @param data the calldata, 0x-prefixed
 * @param nullErrors selectors of the errors for which to return null
 * @returns the first return value, which is "bytes" or "string", without the 0x prefix. Null when there is none
 */
async function callUniversalResolver(
  provider: BaseProvider,
  data: string,
  nullErrors: string[],
): Promise<string | null> {
  for (let lookups = 0; ; lookups++) {
    try {
      const result = (
        await provider.call({ to: UNIVERSAL_RESOLVER, data })
      ).slice(2);
      // The result is empty on networks without ENS
      return result ? readBytes(result, readNumber(result, 0)) : null;
    } catch (error) {
      const revertData = (error as RPCError).data?.toLowerCase() || '';
      const selector = revertData.slice(0, 10);
      if (nullErrors.includes(selector)) {
        return null;
      }
      const lookup = revertData.slice(10);
      const sender = '0x' + lookup.slice(24, 64);
      if (
        selector !== OFFCHAIN_LOOKUP ||
        sender !== UNIVERSAL_RESOLVER ||
        lookups >= MAX_OFFCHAIN_LOOKUPS
      ) {
        throw error;
      }

      const urlsStart = readNumber(lookup, 32) + 32;
      const urls = Array.from(
        { length: readNumber(lookup, urlsStart - 32) },
        (_, i) =>
          toUtf8String(
            '0x' +
              readBytes(
                lookup,
                urlsStart + readNumber(lookup, urlsStart + i * 32),
              ),
          ),
      );
      const callData = '0x' + readBytes(lookup, readNumber(lookup, 64));
      const callback = lookup.slice(96 * 2, 96 * 2 + 8);
      const extraData = readBytes(lookup, readNumber(lookup, 128));

      const response = await fetchFromGateways(urls, sender, callData);
      data = '0x' + callback + encodeTwoBytes(response.slice(2), extraData);
    }
  }
}

/**
 * Resolves an ENS name to its Ethereum address
 *
 * @internal
 * @param provider the provider to make the calls with
 * @param name the ENS name to resolve
 * @returns the checksummed address, or null if not found
 */
export async function resolveAddress(
  provider: BaseProvider,
  name: string,
): Promise<string | null> {
  // An empty label is never valid, and would end the DNS-encoded name early
  if (name.split('.').includes('')) {
    return null;
  }
  const result = await callUniversalResolver(
    provider,
    RESOLVE_SELECTOR +
      encodeTwoBytes(dnsEncode(name), ADDR_SELECTOR + namehash(name).slice(2)),
    NOT_FOUND_ERRORS,
  );
  // Zero, or empty, when no address is set
  if (!result || /^0*$/.test(result)) {
    return null;
  }
  // The address is the last 20 bytes of a 32-byte word
  return toChecksumAddress('0x' + result.slice(24, 64));
}

/**
 * Finds the primary ENS name of an Ethereum address. The Universal Resolver verifies that the name resolves back to the address
 *
 * @internal
 * @param provider the provider to make the calls with
 * @param address the address to look up
 * @returns the name, or null if not found or verification fails
 */
export async function reverseAddress(
  provider: BaseProvider,
  address: string,
): Promise<string | null> {
  address = address.toLowerCase();
  if (!isAddress(address)) {
    return null;
  }
  const result = await callUniversalResolver(
    provider,
    REVERSE_SELECTOR +
      encodeWord(64) +
      encodeWord(ETH_COIN_TYPE) +
      encodeBytes(address.replace(/^0x/, '')),
    REVERSE_ERRORS,
  );
  return result ? toUtf8String('0x' + result) : null;
}
