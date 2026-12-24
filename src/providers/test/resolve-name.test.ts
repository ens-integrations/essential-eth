import { describe, expect, it } from 'vitest';
import { jsonRpcProvider } from '../..';
import { rpcUrls } from './rpc-urls';

// These are integration tests that require network access.
// They will call the ENS Universal Resolver on mainnet.
describe('provider.resolveName', () => {
  const provider = jsonRpcProvider(rpcUrls.mainnet);

  it('should resolve vitalik.eth to the correct address', async () => {
    const address = await provider.resolveName('vitalik.eth');
    expect(address).toBe('0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045');
  });

  it('should resolve daws.eth to a valid address', async () => {
    const address = await provider.resolveName('daws.eth');
    expect(address).not.toBeNull();
    expect(address).toMatch(/^0x[0-9a-fA-F]{40}$/);
  });

  // https://docs.ens.domains/web/ensv2-readiness
  it('should use the Universal Resolver', async () => {
    const address = await provider.resolveName('ur.integration-tests.eth');
    expect(address).toBe('0x2222222222222222222222222222222222222222');
  });

  it('should resolve an offchain name with CCIP-Read', async () => {
    const address = await provider.resolveName('test.offchaindemo.eth');
    expect(address).toBe('0x779981590E7Ccc0CFAe8040Ce7151324747cDb97');
  });

  it('should return null for a non-existent name', async () => {
    const address = await provider.resolveName('thisshouldnotexist12345.eth');
    expect(address).toBeNull();
  });
});
