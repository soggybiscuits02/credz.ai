/**
 * credz.ai contract deployment (full blueprint, end-to-end).
 *
 * Deploys the three on-chain contracts to any EVM JSON-RPC endpoint and writes
 * a deployment manifest (`data/deployments.<chainId>.json`) consumed by the
 * devnet bootstrapper (`scripts/dev.ts --chain`) and e2e tests:
 *
 *   1. MockUSDC            — 6-decimal test stablecoin (skipped if USDC_ADDRESS given)
 *   2. EnclaveRegistry     — approved TEE image measurements (48h timelock)
 *   3. CredzClearinghouse  — settlement, claims, staker bonds, TOPLOC slashes
 *
 * For a local devnet it also:
 *   - schedules + approves the reference enclave PCR0 (advancing the hardhat
 *     clock past the 48h timelock),
 *   - mints USDC to the demo accounts,
 *   - optionally posts a staker bond for the demo supplier wallet.
 *
 * Usage:
 *   npx hardhat node &                                   # or any RPC
 *   node --import tsx scripts/deploy.ts \
 *     --rpc http://127.0.0.1:8545 \
 *     --key 0xac0974...ff80 \
 *     --out data/deployments.31337.json
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  encodeAbiParameters,
  http,
  parseUnits,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type WalletClient,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { CLEARINGHOUSE_ABI, ENCLAVE_REGISTRY_ABI, ERC20_ABI } from '@credz/shared';

/** Artifact shape from hardhat compile output. */
interface Artifact {
  abi: unknown[];
  bytecode: string;
}

const ARTIFACTS: Record<string, string> = {
  MockUSDC: 'packages/contracts/artifacts/contracts/MockUSDC.sol/MockUSDC.json',
  EnclaveRegistry: 'packages/contracts/artifacts/contracts/EnclaveRegistry.sol/EnclaveRegistry.json',
  CredzClearinghouse: 'packages/contracts/artifacts/contracts/CredzClearinghouse.sol/CredzClearinghouse.json',
};

function loadArtifact(name: keyof typeof ARTIFACTS): Artifact {
  const path = ARTIFACTS[name];
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Artifact;
  } catch {
    throw new Error(`missing artifact ${path} — run \`npm run compile:contracts\` first`);
  }
}

/** Hardhat's deterministic default mnemonic accounts (local devnet only). */
export const HARDHAT_ACCOUNTS: Array<{ address: Address; privateKey: Hex }> = [
  { address: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266', privateKey: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' },
  { address: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8', privateKey: '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' },
  { address: '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC', privateKey: '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a' },
  { address: '0x90F79bf6EB2c4f870365E785982E1f101E93b906', privateKey: '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6' },
  { address: '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65', privateKey: '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a' },
  { address: '0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc', privateKey: '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba' },
  { address: '0x976EA74026E726554dB657fA54763abd0C3a0aa9', privateKey: '0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e' },
  { address: '0x14dC79964da2C08b23698B3D3cc7Ca32193d9955', privateKey: '0x4bbbf85ce3377467afe5d46f804f221813b2bb87f24d81f60f1fcdbf7cbf4356' },
  { address: '0x23618e81E3f5cDf7d54C61439Bca4D4c1bD81a6e', privateKey: '0xdbda1821b80551c9d65939329250298aa3472ba22feea921c0cf5d620ea67b97' },
  { address: '0xa0Ee7A142d267C1f36714E4a8F75612F20a79720', privateKey: '0x2a871d0798f97d79848a013d4936a73bf4cc922c825d33c1cf7073dff6d409c6' },
];

export interface DeployManifest {
  chainId: number;
  rpcUrl: string;
  deployedAt: number;
  deployer: Address;
  usdc: Address;
  clearinghouse: Address;
  enclaveRegistry: Address;
  /** The enclave measurement approved in the registry (48-byte PCR0 hex). */
  approvedPcr0: Hex;
  /** Challenge window (seconds) configured on the clearinghouse. */
  challengeWindow: number;
  /** Settler bond (micro-USDC) required to propose epochs. */
  settlerBond: string;
}

export interface DeployOptions {
  rpcUrl: string;
  privateKey: Hex;
  /** Chain id (default: read from eth_chainId). */
  chainId?: number;
  /** Existing USDC (skip MockUSDC deployment when given). */
  usdc?: Address;
  /** Treasury address receiving fees/slashed bonds (default: deployer). */
  treasury?: Address;
  /** Enclave PCR0 to schedule+approve (default: the SDK-pinned reference image). */
  pcr0?: Hex;
  /** Settler bond in USDC (default 25). */
  settlerBondUsdc?: number;
  /** Optimistic challenge window seconds (default 60 on devnet for fast e2e). */
  challengeWindowSeconds?: number;
  /** Addresses to mint 10,000 test USDC to (MockUSDC only). */
  fundAddresses?: Address[];
  /** Advance the hardhat clock past the 48h registry timelock (local devnets only). */
  skipRegistryTimelock?: boolean;
  logger?: (msg: string) => void;
}

export const DEFAULT_ENCLAVE_PCR0 =
  '0x4c49a9083f4f314e36c50f2c645eef2f0ea7564df7052972ae28599c337ef4c4fc7f868853047f2c03188fb40b8f665f';

async function send(
  client: WalletClient,
  pub: PublicClient,
  account: ReturnType<typeof privateKeyToAccount>,
  req: { data: Hex },
): Promise<Hex> {
  const hash = await client.sendTransaction({ ...req, account } as never);
  await pub.waitForTransactionReceipt({ hash });
  return hash;
}

export async function deployContracts(opts: DeployOptions): Promise<DeployManifest> {
  const log = opts.logger ?? ((m: string) => console.log(`[deploy] ${m}`));
  const transport = http(opts.rpcUrl);
  const pub = createPublicClient({ transport }) as PublicClient;
  const chainId = opts.chainId ?? Number(await pub.getChainId());
  const chain: Chain = defineChain({
    id: chainId,
    name: chainId === 31337 ? 'credz-hardhat' : `credz-chain-${chainId}`,
    nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [opts.rpcUrl] } },
  });
  const account = privateKeyToAccount(opts.privateKey);
  const wallet = createWalletClient({ chain, transport, account }) as WalletClient;
  const pubOnChain = createPublicClient({ chain, transport }) as PublicClient;

  const deploy = async (name: string, abi: unknown[], bytecode: string, args: unknown[] = []): Promise<Address> => {
    const txHash = await send(wallet, pubOnChain, account, {
      data: `${bytecode}${args.length > 0 ? encodeArgs(abi, args) : ''}` as Hex,
    });
    const receipt = await pubOnChain.getTransactionReceipt({ hash: txHash });
    if (!receipt.contractAddress) throw new Error(`${name} deployment produced no address`);
    log(`${name} deployed at ${receipt.contractAddress} (tx ${txHash})`);
    return receipt.contractAddress;
  };

  // 1. USDC
  let usdc = opts.usdc;
  const usdcArt = loadArtifact('MockUSDC');
  if (!usdc) {
    usdc = await deploy('MockUSDC', usdcArt.abi, usdcArt.bytecode);
  } else {
    log(`using existing USDC at ${usdc}`);
  }

  // 2. EnclaveRegistry
  const regArt = loadArtifact('EnclaveRegistry');
  const enclaveRegistry = await deploy('EnclaveRegistry', regArt.abi, regArt.bytecode, [account.address]);

  // 3. CredzClearinghouse(usdc, treasury, settlerBond, challengeWindow)
  const chArt = loadArtifact('CredzClearinghouse');
  const settlerBond = parseUnits(String(opts.settlerBondUsdc ?? 25), 6);
  const challengeWindow = BigInt(opts.challengeWindowSeconds ?? 60);
  const clearinghouse = await deploy('CredzClearinghouse', chArt.abi, chArt.bytecode, [
    usdc,
    opts.treasury ?? account.address,
    settlerBond,
    challengeWindow,
  ]);

  // 4. Approve the reference enclave measurement (48h timelock).
  const pcr0 = (opts.pcr0 ?? DEFAULT_ENCLAVE_PCR0) as Hex;
  if (opts.skipRegistryTimelock !== false) {
    const sched = await wallet.writeContract({
      address: enclaveRegistry,
      abi: ENCLAVE_REGISTRY_ABI,
      functionName: 'scheduleMeasurement',
      args: [pcr0, 'credz-router-enclave-v1'],
      chain,
      account,
    });
    await pubOnChain.waitForTransactionReceipt({ hash: sched });
    // Advance the local clock past the 48h timelock.
    await pubOnChain.request({ method: 'evm_increaseTime' as never, params: [48 * 3600 + 60] as never } as never);
    await pubOnChain.request({ method: 'evm_mine' as never, params: [] as never } as never);
    const approve = await wallet.writeContract({
      address: enclaveRegistry,
      abi: ENCLAVE_REGISTRY_ABI,
      functionName: 'approveMeasurement',
      args: [pcr0],
      chain,
      account,
    });
    await pubOnChain.waitForTransactionReceipt({ hash: approve });
    log(`EnclaveRegistry approved PCR0 ${pcr0.slice(0, 18)}…`);
  }

  // 4b. Settler bond collateral: proposeEpoch pulls `settlerBond` USDC from the
  //     proposer (the router's settler key = deployer on devnet). Mint the
  //     deployer USDC and approve the clearinghouse so epochs can be proposed.
  if (!opts.usdc) {
    const mintSettler = await wallet.writeContract({
      address: usdc,
      abi: ERC20_ABI,
      functionName: 'mint',
      args: [account.address, settlerBond * 4n],
      chain,
      account,
    });
    await pubOnChain.waitForTransactionReceipt({ hash: mintSettler });
    const approveSettler = await wallet.writeContract({
      address: usdc,
      abi: ERC20_ABI,
      functionName: 'approve',
      args: [clearinghouse, settlerBond * 4n],
      chain,
      account,
    });
    await pubOnChain.waitForTransactionReceipt({ hash: approveSettler });
    log(`settler funded and approved for ${(settlerBond * 4n).toString()} micro-USDC bond collateral`);
  }

  // 4c. Fund devnet wallets with native ETH for gas (local chains only).
  if (opts.fundAddresses && chainId === 31337) {
    for (const to of opts.fundAddresses) {
      const bal = await pubOnChain.getBalance({ address: to });
      if (bal < 10n ** 18n) {
        const txHash = await send(wallet, pubOnChain, account, { to, value: 10n ** 19n } as never);
        void txHash;
      }
    }
    log(`funded ${opts.fundAddresses.length} wallets with 10 ETH for gas`);
  }

  // 5. Fund devnet accounts with MockUSDC.
  if (!opts.usdc && opts.fundAddresses) {
    for (const to of opts.fundAddresses) {
      const tx = await wallet.writeContract({
        address: usdc,
        abi: ERC20_ABI,
        functionName: 'mint',
        args: [to, parseUnits('10000', 6)],
        chain,
        account,
      });
      await pubOnChain.waitForTransactionReceipt({ hash: tx });
    }
    log(`minted 10,000 mUSDC to ${opts.fundAddresses.length} accounts`);
  }

  const manifest: DeployManifest = {
    chainId,
    rpcUrl: opts.rpcUrl,
    deployedAt: Date.now(),
    deployer: account.address,
    usdc,
    clearinghouse,
    enclaveRegistry,
    approvedPcr0: pcr0,
    challengeWindow: Number(challengeWindow),
    settlerBond: settlerBond.toString(),
  };
  return manifest;
}

// Minimal ABI encoder for deployment constructor args (uses viem under the hood).
function encodeArgs(abi: unknown[], args: unknown[]): string {
  // Find the constructor inputs on the artifact ABI.
  const ctor = (abi as Array<{ type: string; inputs?: Array<{ type: string }> }>).find((x) => x.type === 'constructor');
  if (!ctor || !ctor.inputs || ctor.inputs.length === 0) return '';
  const types = ctor.inputs.map((i) => i.type);
  const encoded = encodeAbiParameters(types.map((t) => ({ type: t })) as never, args as never);
  return encoded.slice(2);
}

// CLI entry (only when executed directly).
const isMain = (() => {
  try {
    return process.argv[1] && /deploy\.ts$/.test(process.argv[1]);
  } catch {
    return false;
  }
})();

if (isMain) {
  const argv = process.argv.slice(2);
  const argOf = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const rpcUrl = argOf('rpc') ?? process.env.CREDZ_RPC_URL ?? 'http://127.0.0.1:8545';
  const key = (argOf('key') ?? process.env.CREDZ_DEPLOYER_KEY ?? HARDHAT_ACCOUNTS[0].privateKey) as Hex;
  const out = argOf('out') ?? `data/deployments.${argOf('chain-id') ?? 'local'}.json`;
  const fund = (argOf('fund') ?? HARDHAT_ACCOUNTS.slice(0, 4).map((a) => a.address).join(','))
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean) as Address[];
  deployContracts({
    rpcUrl,
    privateKey: key,
    ...(argOf('chain-id') ? { chainId: Number(argOf('chain-id')) } : {}),
    ...(argOf('usdc') ? { usdc: argOf('usdc') as Address } : {}),
    ...(argOf('treasury') ? { treasury: argOf('treasury') as Address } : {}),
    ...(argOf('pcr0') ? { pcr0: argOf('pcr0') as Hex } : {}),
    ...(argOf('challenge-window') ? { challengeWindowSeconds: Number(argOf('challenge-window')) } : {}),
    ...(argOf('settler-bond') ? { settlerBondUsdc: Number(argOf('settler-bond')) } : {}),
    fundAddresses: fund,
  })
    .then((manifest) => {
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, JSON.stringify(manifest, null, 2) + '\n');
      console.log(`manifest written to ${out}`);
      console.log(JSON.stringify(manifest, null, 2));
    })
    .catch((err) => {
      console.error('deploy failed:', err);
      process.exit(1);
    });
}
