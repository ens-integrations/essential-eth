import { ethers } from 'ethers';
import * as unfetch from 'isomorphic-unfetch';
import { FallthroughProvider, JsonRpcProvider } from '../..';

vi.mock('isomorphic-unfetch');

const UNIVERSAL_RESOLVER = '0xeeeeeeee14d718c2b47d9923deab1335e144eeee';
const GATEWAY = 'https://gateway.example';
const address = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';
const zero = ethers.constants.AddressZero;

const abi = new ethers.utils.Interface([
  'function resolve(bytes name, bytes data) view returns (bytes, address)',
  'function reverse(bytes lookupAddress, uint256 coinType) view returns (string, address, address)',
  'function addr(bytes32 node) view returns (address)',
  'function callback(bytes response, bytes extraData)',
  'error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData)',
  'error ResolverNotFound(bytes name)',
  'error ResolverError(bytes errorData)',
  'error ReverseAddressMismatch(string primary, bytes primaryAddress)',
]);

const result = (data: string) => ({ result: data });
const revert = (name: string, args: unknown[]) => ({
  error: { code: 3, data: abi.encodeErrorResult(name, args) },
});
const resolved = result(
  abi.encodeFunctionResult('resolve', [
    abi.encodeFunctionResult('addr', [address]),
    zero,
  ]),
);
const offchainLookup = (sender = UNIVERSAL_RESOLVER) =>
  revert('OffchainLookup', [
    sender,
    ['x-batch-gateway:true', 'https://down.example', GATEWAY],
    '0x1234',
    abi.getSighash('callback'),
    '0xabcdef',
  ]);

/**
 * Responds to each request with the next response, and records the requests
 *
 * @param responses
 */
function mockResponses(...responses: unknown[]) {
  const requests: { url: string; body: any }[] = [];
  vi.spyOn(unfetch, 'default').mockImplementation(async (url, init) => {
    requests.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    const response = responses.shift();
    return {
      ok: response !== undefined,
      status: response === undefined ? 500 : 200,
      json: async () => response,
      text: async () => JSON.stringify(response),
    } as Response;
  });
  return requests;
}

describe('ENS Universal Resolver', () => {
  const provider = new JsonRpcProvider('https://rpc.example');

  it('should resolve a name', async () => {
    const requests = mockResponses(resolved);
    expect(await provider.resolveName('vitalik.eth')).toBe(address);
    expect(requests).toHaveLength(1);
    expect(requests[0].body.params[0]).toStrictEqual({
      to: UNIVERSAL_RESOLVER,
      data: abi.encodeFunctionData('resolve', [
        ethers.utils.dnsEncode('vitalik.eth'),
        abi.encodeFunctionData('addr', [ethers.utils.namehash('vitalik.eth')]),
      ]),
    });
  });

  it('should return null when there is no address', async () => {
    mockResponses(
      revert('ResolverNotFound', ['0x00']),
      result(
        abi.encodeFunctionResult('resolve', [
          abi.encodeFunctionResult('addr', [zero]),
          zero,
        ]),
      ),
      result('0x'),
    );
    expect(await provider.resolveName('missing.eth')).toBeNull();
    expect(await provider.resolveName('unset.eth')).toBeNull();
    expect(await provider.resolveName('no-ens-on-this-chain.eth')).toBeNull();
  });

  it('should not send names with an empty label', async () => {
    const requests = mockResponses();
    expect(await provider.resolveName('')).toBeNull();
    expect(await provider.resolveName('vitalik..eth')).toBeNull();
    expect(await provider.resolveName('vitalik.eth.')).toBeNull();
    expect(requests).toHaveLength(0);
  });

  it('should throw other errors', async () => {
    mockResponses(revert('ResolverError', ['0x']), {
      error: { code: -32005, message: 'rate limited' },
    });
    await expect(provider.resolveName('vitalik.eth')).rejects.toThrow();
    await expect(provider.resolveName('vitalik.eth')).rejects.toThrow(
      'rate limited',
    );
  });

  it('should follow offchain lookups, trying each gateway', async () => {
    const requests = mockResponses(
      offchainLookup(),
      undefined,
      { data: '0x5678' },
      resolved,
    );
    expect(await provider.resolveName('offchain.eth')).toBe(address);
    expect(requests.map(({ url }) => url)).toStrictEqual([
      'https://rpc.example',
      'https://down.example',
      GATEWAY,
      'https://rpc.example',
    ]);
    expect(requests[2].body).toStrictEqual({
      data: '0x1234',
      sender: UNIVERSAL_RESOLVER,
    });
    expect(requests[3].body.params[0].data).toBe(
      abi.encodeFunctionData('callback', ['0x5678', '0xabcdef']),
    );
  });

  it('should ignore offchain lookups from another sender', async () => {
    const requests = mockResponses(offchainLookup(address));
    await expect(provider.resolveName('offchain.eth')).rejects.toThrow();
    expect(requests).toHaveLength(1);
  });

  it('should look up a UTF-8 name', async () => {
    const requests = mockResponses(
      result(abi.encodeFunctionResult('reverse', ['🦇🔊.eth', zero, zero])),
    );
    expect(await provider.lookupAddress(address)).toBe('🦇🔊.eth');
    expect(requests[0].body.params[0]).toStrictEqual({
      to: UNIVERSAL_RESOLVER,
      data: abi.encodeFunctionData('reverse', [address, 60]),
    });
  });

  it('should return null when there is no verified name', async () => {
    mockResponses(
      result(abi.encodeFunctionResult('reverse', ['', zero, zero])),
      revert('ReverseAddressMismatch', ['vitalik.eth', zero]),
    );
    expect(await provider.lookupAddress(address)).toBeNull();
    expect(await provider.lookupAddress(address)).toBeNull();
    expect(await provider.lookupAddress('not an address')).toBeNull();
  });

  it('should not fall through to another rpc when a call reverts', async () => {
    const requests = mockResponses(revert('ResolverNotFound', ['0x00']));
    const fallthrough = new FallthroughProvider([
      'https://rpc.example',
      'https://bad.example',
    ]);
    expect(await fallthrough.resolveName('missing.eth')).toBeNull();
    expect(requests).toHaveLength(1);
  });
});
