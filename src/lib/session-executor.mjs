/**
 * Non-custodial 0-Gas TradingSession pairing & ~250ms order executor for `ours-extension`.
 *
 * Security invariants:
 * 1. The TradingSession private key is generated exclusively inside the extension (`chrome.storage.local` with
 *    `TRUSTED_CONTEXTS`) and is NEVER exposed to web pages, DOM attributes, or `postMessage` payloads.
 * 2. Web pairing payloads are accepted ONLY when `sessionAddress` AND CSPRNG `state` match an unexpired
 *    `pendingExtensionPair` (< 15 minutes old) initiated by this extension.
 * 3. On-chain `TradingSessionRegistry` enforces non-custodial execution (cannot withdraw or transfer to third parties);
 *    local guardrails (`maxMarginPerOrderUsdc`, `maxLeverage`, `paused`) enforce client-side limits before signing.
 */
import {
  OURS_CHANNEL_TAG_MAGIC,
  ZERO_ADDRESS,
  ZERO_HASH,
  bytesToHex,
  channelKeyOfSlug,
  decodeExchangeRouterSteps,
  generateSessionPrivateKey,
  getAddress,
  hashGaslessCancelOrders,
  hashGaslessCreateOrders,
  hashSequencerCreateOrder,
  isOursChannelTag,
  packOursChannelTag,
  privateKeyToAddress,
  randomBytes,
  randomOrderNonce,
  signDigest,
} from './evm-crypto.mjs';

export { OURS_CHANNEL_TAG_MAGIC, channelKeyOfSlug, isOursChannelTag, packOursChannelTag };
import { USDC_DECIMALS } from './radar-core.mjs';

export const PAIR_TOKEN_PREFIX = 'ours_pair_v1_';
export const PENDING_PAIR_TTL_MS = 15 * 60 * 1000;
export const MAX_LOCAL_SERVICE_FEE_USDC = 5n;
export const MAX_EXECUTION_FEE_WEI = 10n ** 16n; // 0.01 BNB per order hard ceiling
const MAX_REASONABLE_PERP_PRICE = 10n ** 36n; // USD <= 1e12 at (30 - indexDecimals)

/**
 * Known official deployment addresses (Ours v1 BSC Testnet, chainId 97).
 * Prevents a compromised or MITM'd API from tricking the extension into signing EIP-712 digests for a spoofed contract.
 * Before BSC mainnet launch, all 6 mainnet contract addresses MUST be hardcoded under `56` (TOFU is disabled).
 */
export const KNOWN_PINNED_CONTRACTS = {
  97: {
    sequencerRouter: '0xD4c0b5A96C0c07E007B7B4DcB852CD6DF004EBd3',
    sequencerVault: '0x918C8908486C57608DB45a733481674Ef4c3dc3E',
    gaslessOrders: '0xED3B2495613893c1eB7368e403b19D7F7C5102Cb',
    orderVault: '0x8d486AaA949927777F1D26d2ecbB8e24cbE27106',
    exchangeRouter: '0xeD76290aAb7c092d2bc654cEE1fa07A49af83C9d',
    usdc: '0x1779d6e43F77d3079f79Ab02B1a54177235391D3',
  },
  56: {
    /* populated by exportV2Config.mjs on mainnet deploy */
    usdc: '0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d',
  },
};

export const OFFICIAL_USDC_BY_CHAIN = {
  97: KNOWN_PINNED_CONTRACTS[97].usdc,
  56: KNOWN_PINNED_CONTRACTS[56].usdc,
};

function readKnownPinnedContract(cid, kind) {
  const map = KNOWN_PINNED_CONTRACTS[cid];
  if (!map || typeof map !== 'object') return undefined;
  if (kind === 'sequencerRouter') {
    return map.sequencerRouter ?? map.sequencedSettlementRouter ?? map.SequencedSettlementRouter;
  }
  if (kind === 'usdc') {
    return map.usdc ?? map.USDC;
  }
  return map[kind] ?? map[kind[0].toUpperCase() + kind.slice(1)];
}

function hasCompleteValidPinnedSet(pins, cid) {
  if (!pins || typeof pins !== 'object') return false;
  const officialUsdc = OFFICIAL_USDC_BY_CHAIN[cid];
  for (const key of PINNABLE_CONTRACT_KEYS) {
    const raw =
      key === 'sequencerRouter'
        ? (pins.sequencerRouter ?? pins.sequencedSettlementRouter ?? pins.SequencedSettlementRouter)
        : key === 'usdc'
          ? (pins.usdc ?? pins.USDC)
          : (pins[key] ?? pins[key[0].toUpperCase() + key.slice(1)]);
    if (typeof raw !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(raw.trim())) return false;
    const lower = raw.trim().toLowerCase();
    if (lower === ZERO_ADDRESS) return false;
    if (key === 'usdc' && officialUsdc && lower !== officialUsdc.toLowerCase()) return false;
  }
  return true;
}

export function clearRuntimePinnedContracts() {
  // Retained as a no-op export for test compatibility; runtime TOFU pinning is permanently disabled.
}

const PINNABLE_CONTRACT_KEYS = [
  'sequencerRouter',
  'sequencerVault',
  'gaslessOrders',
  'orderVault',
  'exchangeRouter',
  'usdc',
];

export function sanitizePinnedContracts(raw, forbiddenAddrs = [], chainId) {
  if (!raw || typeof raw !== 'object') return {};
  const forbidden = new Set(
    forbiddenAddrs
      .filter((a) => typeof a === 'string' && a)
      .map((a) => a.toLowerCase()),
  );
  const cid = chainId !== undefined ? Number(chainId) : undefined;
  const officialUsdc = cid !== undefined ? OFFICIAL_USDC_BY_CHAIN[cid] : undefined;
  const out = {};
  for (const key of PINNABLE_CONTRACT_KEYS) {
    const val =
      key === 'sequencerRouter'
        ? (raw.sequencerRouter ?? raw.sequencedSettlementRouter ?? raw.SequencedSettlementRouter)
        : key === 'usdc'
          ? (raw.usdc ?? raw.USDC)
          : (raw[key] ?? raw[key[0].toUpperCase() + key.slice(1)]);
    if (typeof val !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(val.trim())) continue;
    const checksummed = getAddress(val.trim());
    const lower = checksummed.toLowerCase();
    if (lower === ZERO_ADDRESS || forbidden.has(lower)) {
      throw new Error(`Invalid or account-conflicting ${key} contract address in pairing payload`);
    }
    if (key === 'usdc' && officialUsdc && lower !== officialUsdc.toLowerCase()) {
      throw new Error(`Pairing payload USDC address (${checksummed}) does not match pinned official USDC (${officialUsdc})`);
    }
    if (cid !== undefined) {
      // Never allow TOFU during pairing: any contract address in the pairing payload must strictly match hardcoded KNOWN_PINNED_CONTRACTS[cid],
      // and never accept or persist external contract addresses that are not hardcoded (e.g. unpopulated BSC mainnet contracts).
      const hardcodedRaw = readKnownPinnedContract(cid, key);
      if (typeof hardcodedRaw !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(hardcodedRaw.trim()) || hardcodedRaw.trim().toLowerCase() === ZERO_ADDRESS) {
        throw new Error(`Contract pinning failed: ${key} on chain (${cid}) has no hardcoded official address (TOFU disabled)`);
      }
      const hardcodedChecksum = getAddress(hardcodedRaw.trim());
      if (lower !== hardcodedChecksum.toLowerCase()) {
        throw new Error(`Contract pinning failed: pairing ${key} (${checksummed}) does not match official pinned contract (${hardcodedChecksum}) on chain (${cid})`);
      }
    }
    out[key] = checksummed;
  }
  return out;
}

export function verifyPinnedVerifyingContract({
  chainId,
  kind,
  rawAddress,
  session,
}) {
  if (typeof rawAddress !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(rawAddress)) {
    throw new Error(`Invalid contract address format returned by server for ${kind}`);
  }
  const normalized = getAddress(rawAddress);
  const lower = normalized.toLowerCase();
  if (lower === ZERO_ADDRESS) {
    throw new Error(`Server returned zero address for ${kind}`);
  }
  if (
    (session?.account && lower === String(session.account).toLowerCase()) ||
    (session?.sessionAddress && lower === String(session.sessionAddress).toLowerCase())
  ) {
    throw new Error(`Server returned ${kind} address conflicting with account EOA; signing aborted`);
  }

  const cid = Number(chainId);
  // Kept 100% aligned with ours-mcp/lib/signing-policy.mjs: only trust the hardcoded 6-contract list in KNOWN_PINNED_CONTRACTS[cid],
  // never fall back to external pinnedContracts from pairing payloads or local storage (TOFU permanently disabled).
  const hardcodedMap = KNOWN_PINNED_CONTRACTS[cid];
  const hardcodedRaw = hasCompleteValidPinnedSet(hardcodedMap, cid)
    ? readKnownPinnedContract(cid, kind)
    : undefined;

  if (!hardcodedRaw) {
    throw new Error(`Contract pinning failed: chain (${cid}) lacks hardcoded official ${kind} address; signing blocked (TOFU disabled)`);
  }
  const expected = getAddress(hardcodedRaw);
  if (lower !== expected.toLowerCase()) {
    throw new Error(`Contract pinning failed: ${kind} (${normalized}) does not match pinned official contract (${expected}); signing blocked`);
  }
  return normalized;
}

function maxMarginRawForGuard(guard) {
  const microUsdc = BigInt(Math.round(Number(guard.maxMarginPerOrderUsdc) * 1_000_000));
  return microUsdc * 10n ** (USDC_DECIMALS - 6n);
}

const MAX_LOCAL_SERVICE_FEE_RAW = MAX_LOCAL_SERVICE_FEE_USDC * 10n ** USDC_DECIMALS;

function resolveExpectedUsdcAddress(chainId, session, pinnedContracts) {
  const cid = Number(chainId);
  const official = OFFICIAL_USDC_BY_CHAIN[cid];
  if (!official || !/^0x[0-9a-fA-F]{40}$/.test(String(official)) || String(official).toLowerCase() === ZERO_ADDRESS) {
    throw new Error(`Missing pinned official USDC contract address for chain (${cid})`);
  }
  const officialChecksum = getAddress(String(official));
  const officialLower = officialChecksum.toLowerCase();
  for (const cand of [pinnedContracts?.usdc, session?.pinnedContracts?.usdc, session?.usdcAddress]) {
    if (typeof cand === 'string' && cand.trim()) {
      if (!/^0x[0-9a-fA-F]{40}$/.test(cand.trim()) || cand.trim().toLowerCase() !== officialLower) {
        throw new Error(`Session/pairing USDC address (${cand}) does not match pinned official USDC (${officialChecksum}); signing blocked`);
      }
    }
  }
  return officialChecksum;
}

function resolvePerpDecimalsForUsd(rawPrice, targetUsd, pinnedDecimals) {
  if (typeof rawPrice !== 'bigint' || rawPrice <= 0n || rawPrice > MAX_REASONABLE_PERP_PRICE) return null;
  if (!Number.isFinite(targetUsd) || targetUsd <= 0) return null;
  const candidates =
    Number.isInteger(pinnedDecimals) && pinnedDecimals >= 0 && pinnedDecimals <= 24
      ? [pinnedDecimals]
      : Array.from({ length: 25 }, (_, i) => i);
  for (const d of candidates) {
    const impliedUsd = Number(rawPrice) / 10 ** (30 - d);
    if (Math.abs(impliedUsd - targetUsd) / targetUsd <= 0.003) return d;
  }
  return null;
}

function verifyOrderPriceBounds(action, createOrders, args, guard, built) {
  const guardSlip = Number(guard?.maxSlippagePct) > 0 ? Number(guard.maxSlippagePct) : 2;
  const reqSlip =
    args.slippagePct !== undefined && args.slippagePct !== null ? Number(args.slippagePct) : guardSlip;
  if (!Number.isFinite(reqSlip) || reqSlip <= 0 || reqSlip > guardSlip * (1 + 1e-9)) {
    throw new Error(`Slippage exceeds local guardrail cap (max ${guardSlip}%)`);
  }
  const effectiveSlipPct = Math.min(guardSlip, reqSlip);
  const slipBps = BigInt(Math.round(effectiveSlipPct * 100)) + 25n;

  let pinnedDec =
    Number.isInteger(built?.indexDecimals) && built.indexDecimals >= 0 && built.indexDecimals <= 24
      ? built.indexDecimals
      : null;
  const refUsd = Number(args.referencePrice ?? built?.estimatedPrice);
  const builtAcceptableUsd = Number(built?.acceptablePrice);

  for (const o of createOrders) {
    const orderType = Number(o.orderType);
    const isLong = Boolean(o.flags?.isLong ?? o.isLong);
    const acceptablePrice = BigInt(o.numbers?.acceptablePrice ?? 0n);
    const triggerPrice = BigInt(o.numbers?.triggerPrice ?? 0n);
    const sizeDeltaUsd = BigInt(o.numbers?.sizeDeltaUsd ?? 0n);

    if (acceptablePrice < 0n || acceptablePrice > MAX_REASONABLE_PERP_PRICE) {
      throw new Error('Order acceptablePrice exceeds safe price ceiling; signing blocked');
    }
    if (triggerPrice < 0n || triggerPrice > MAX_REASONABLE_PERP_PRICE) {
      throw new Error('Order triggerPrice exceeds safe price ceiling; signing blocked');
    }

    if (orderType === 2 || orderType === 4) {
      if (triggerPrice !== 0n) {
        throw new Error('Market order must not include a non-zero triggerPrice; signing blocked');
      }
      if (sizeDeltaUsd > 0n && acceptablePrice <= 0n) {
        throw new Error('Market order missing valid acceptablePrice; signing blocked');
      }
      if (sizeDeltaUsd > 0n && Number.isFinite(refUsd) && refUsd > 0) {
        const candidates = pinnedDec !== null ? [pinnedDec] : Array.from({ length: 25 }, (_, i) => i);
        let matchedDec = null;
        let impliedUsd = 0;
        for (const d of candidates) {
          const candUsd = Number(acceptablePrice) / 10 ** (30 - d);
          if (candUsd >= refUsd * 0.5 && candUsd <= refUsd * 1.5) {
            matchedDec = d;
            impliedUsd = candUsd;
            break;
          }
        }
        if (matchedDec === null) {
          throw new Error('Built acceptablePrice deviates too far from reference price; signing blocked');
        }
        if (pinnedDec === null) pinnedDec = matchedDec;
        const isBuy = (orderType === 2 && isLong) || (orderType === 4 && !isLong);
        if (isBuy) {
          if (impliedUsd > refUsd * (1 + effectiveSlipPct / 100 + 0.0025) || impliedUsd < refUsd * 0.8) {
            throw new Error(`Built acceptablePrice exceeds local slippage ceiling (${effectiveSlipPct}%); signing blocked`);
          }
        } else if (impliedUsd < refUsd * (1 - effectiveSlipPct / 100 - 0.0025) || impliedUsd > refUsd * 1.2) {
          throw new Error(`Built acceptablePrice below local slippage floor (${effectiveSlipPct}%); signing blocked`);
        }
      }
      if (sizeDeltaUsd > 0n && Number.isFinite(builtAcceptableUsd) && builtAcceptableUsd > 0) {
        const d = resolvePerpDecimalsForUsd(acceptablePrice, builtAcceptableUsd, pinnedDec);
        if (d === null) {
          throw new Error('Calldata acceptablePrice does not match build summary; signing blocked');
        }
        if (pinnedDec === null) pinnedDec = d;
      }
    } else if (orderType === 3) {
      const limitUsd = Number(args.limitPrice);
      if (!Number.isFinite(limitUsd) || limitUsd <= 0 || triggerPrice <= 0n || acceptablePrice <= 0n) {
        throw new Error('Limit order missing valid triggerPrice or acceptablePrice; signing blocked');
      }
      const d = resolvePerpDecimalsForUsd(triggerPrice, limitUsd, pinnedDec);
      if (d === null) {
        throw new Error('Limit order triggerPrice does not match requested limitPrice; signing blocked');
      }
      if (pinnedDec === null) pinnedDec = d;
      if (isLong) {
        if (acceptablePrice * 10000n > triggerPrice * (10000n + slipBps) || acceptablePrice * 10000n < triggerPrice * 8000n) {
          throw new Error('Limit buy acceptablePrice exceeds local slippage guardrail; signing blocked');
        }
      } else if (acceptablePrice * 10000n < triggerPrice * (10000n - slipBps) || acceptablePrice * 10000n > triggerPrice * 12000n) {
        throw new Error('Limit sell acceptablePrice exceeds local slippage guardrail; signing blocked');
      }
    } else if (orderType === 5 || orderType === 6) {
      const targetTriggerUsd = Number(orderType === 5 ? args.takeProfit : args.stopLoss);
      if (!Number.isFinite(targetTriggerUsd) || targetTriggerUsd <= 0 || triggerPrice <= 0n || acceptablePrice <= 0n) {
        throw new Error('TP/SL order missing valid triggerPrice or acceptablePrice; signing blocked');
      }
      const d = resolvePerpDecimalsForUsd(triggerPrice, targetTriggerUsd, pinnedDec);
      if (d === null) {
        throw new Error('TP/SL order triggerPrice does not match requested trigger price; signing blocked');
      }
      if (pinnedDec === null) pinnedDec = d;
      const exitSlipPct = orderType === 6 ? Math.max(effectiveSlipPct, 1) : effectiveSlipPct;
      const exitSlipBps = BigInt(Math.round(exitSlipPct * 100)) + 25n;
      if (isLong) {
        if (acceptablePrice * 10000n < triggerPrice * (10000n - exitSlipBps) || acceptablePrice * 10000n > triggerPrice * 10050n) {
          throw new Error('TP/SL order acceptablePrice exceeds slippage tolerance; signing blocked');
        }
      } else if (acceptablePrice * 10000n > triggerPrice * (10000n + exitSlipBps) || acceptablePrice * 10000n < triggerPrice * 9950n) {
        throw new Error('TP/SL order acceptablePrice exceeds slippage tolerance; signing blocked');
      }
    }
  }
}

function assertCollateralMatchesRequestedUsdc(effectiveCollRaw, requestedUsdcNum, label) {
  const requestedRaw = BigInt(Math.round(Number(requestedUsdcNum) * 1_000_000)) * 10n ** (USDC_DECIMALS - 6n);
  const diff = effectiveCollRaw >= requestedRaw ? effectiveCollRaw - requestedRaw : requestedRaw - effectiveCollRaw;
  const maxTolerance = requestedRaw / 200n > 2n ? requestedRaw / 200n : 2n; // <= 0.5% or <= 2 raw units
  if (diff > maxTolerance) {
    throw new Error(`${label} amount deviates more than 0.5% from requested collateralUsdc=${requestedUsdcNum}; signing blocked`);
  }
}

function verifyDecodedOrdersAgainstIntent({
  action,
  args,
  guard,
  chainId,
  session,
  pinnedContracts,
  built,
  steps,
  createOrders,
  sendTokensCalls,
  cancelKeys,
}) {
  const expectedChainId = Number(chainId);
  if (expectedChainId !== 56 && expectedChainId !== 97) {
    throw new Error(`Invalid session chain ID (${chainId}); only BSC Mainnet (56) and Testnet (97) are supported`);
  }
  for (const st of steps || []) {
    if (st?.chainId !== undefined && Number(st.chainId) !== expectedChainId) {
      throw new Error(`Returned step chain ID (${st.chainId}) does not match authorized session chain (${expectedChainId})`);
    }
    if (String(st?.data || '').slice(0, 10).toLowerCase() !== '0x095ea7b3') {
      verifyPinnedVerifyingContract({
        chainId: expectedChainId,
        kind: 'exchangeRouter',
        rawAddress: st?.to,
        session,
        pinnedContracts,
      });
    }
  }
  if (Array.isArray(cancelKeys) && cancelKeys.length > 0) {
    throw new Error('Non-cancel action must not include cancelOrder instructions; signing blocked');
  }
  if (args.side !== 'long' && args.side !== 'short') {
    throw new Error('Order side must be long or short');
  }
  const expectedIsLong = args.side === 'long';
  const expectedUsdcLower = resolveExpectedUsdcAddress(expectedChainId, session, pinnedContracts).toLowerCase();
  for (const c of sendTokensCalls || []) {
    if (String(c.token || '').toLowerCase() !== expectedUsdcLower) {
      throw new Error(`sendTokens token (${c.token}) does not match pinned official USDC; signing blocked`);
    }
    verifyPinnedVerifyingContract({
      chainId: expectedChainId,
      kind: 'orderVault',
      rawAddress: c.receiver,
      session,
      pinnedContracts,
    });
  }
  const maxMarginRaw = maxMarginRawForGuard(guard);
  const collateralRaw = (sendTokensCalls || []).reduce((s, c) => s + BigInt(c.amount), 0n);
  if (collateralRaw < 0n || collateralRaw > maxMarginRaw) {
    throw new Error(`Built collateral transfer exceeds local guardrail cap ($${guard.maxMarginPerOrderUsdc} USDC)`);
  }

  for (const o of createOrders) {
    const hasInvalidDataList =
      o.dataList &&
      !(o.dataList.length === 0 || (o.dataList.length === 1 && isOursChannelTag(o.dataList[0])));
    if ((o.addresses?.swapPath && o.addresses.swapPath.length > 0) || hasInvalidDataList) {
      throw new Error('Order contains non-empty swapPath or invalid dataList; signing blocked');
    }
    if (String(o.addresses?.initialCollateralToken || '').toLowerCase() !== expectedUsdcLower) {
      throw new Error(`Order collateral token (${o.addresses?.initialCollateralToken}) does not match pinned official USDC; signing blocked`);
    }
  }

  const primaryMarketLower = String(createOrders[0]?.addresses?.market || '').toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(primaryMarketLower) || primaryMarketLower === ZERO_ADDRESS) {
    throw new Error('Build result missing valid target market contract address');
  }
  const requestedMarketRaw = typeof args.market === 'string' ? args.market.trim() : '';
  if (!requestedMarketRaw) {
    throw new Error('Missing target market parameter');
  }
  if (/^0x[0-9a-fA-F]{40}$/.test(requestedMarketRaw)) {
    if (primaryMarketLower !== requestedMarketRaw.toLowerCase()) {
      throw new Error(`Server target market (${createOrders[0].addresses.market}) does not match requested market (${args.market}); signing blocked`);
    }
  }
  if (built?.market?.market) {
    if (String(built.market.market).toLowerCase() !== primaryMarketLower) {
      throw new Error(`Server summary market (${built.market.market}) does not match order market (${createOrders[0].addresses.market}); signing blocked`);
    }
    if (!/^0x[0-9a-fA-F]{40}$/.test(requestedMarketRaw)) {
      const normalizedReq = requestedMarketRaw.replace(/^\$+/, '').toLowerCase();
      const aliases = [built.market.slug, built.market.symbol, built.market.sym, built.market.under];
      if (!aliases.some((v) => typeof v === 'string' && v.toLowerCase() === normalizedReq)) {
        throw new Error(`Server target market (${built.market.slug || built.market.symbol || built.market.market}) does not match requested market (${args.market}); signing blocked`);
      }
    }
  }

  if (action === 'open') {
    const hasTpSl =
      (args.takeProfit !== undefined && args.takeProfit !== null) ||
      (args.stopLoss !== undefined && args.stopLoss !== null);
    const maxOrders = 1 + (args.takeProfit ? 1 : 0) + (args.stopLoss ? 1 : 0);
    if (createOrders.length < 1 || createOrders.length > maxOrders) {
      throw new Error('Server returned unexpected open sub-order count; signing blocked');
    }
    const primary = createOrders[0];
    const allowedPrimaryType = args.limitPrice !== undefined && args.limitPrice !== null ? 3 : 2;
    if (primary.orderType !== allowedPrimaryType) {
      throw new Error(`Unexpected primary open orderType=${primary.orderType}; signing blocked`);
    }
    if (primary.isLong !== expectedIsLong) {
      throw new Error('Server open direction (isLong) does not match requested side; signing blocked');
    }
    const effectiveCollRaw = collateralRaw > 0n ? collateralRaw : BigInt(primary.numbers.initialCollateralDeltaAmount || 0n);
    if (effectiveCollRaw <= 0n || effectiveCollRaw > maxMarginRaw) {
      throw new Error(`Open margin exceeds local guardrail cap ($${guard.maxMarginPerOrderUsdc} USDC)`);
    }
    assertCollateralMatchesRequestedUsdc(effectiveCollRaw, args.collateralUsdc, 'Open margin');
    const collateralUsd30 = effectiveCollRaw * 10n ** (30n - USDC_DECIMALS);
    const sizeDeltaUsd = BigInt(primary.numbers.sizeDeltaUsd || 0n);
    // 1) Hard guardrail ceiling: sizeDeltaUsd / collateralUsd <= guard.maxLeverage * 1.02
    const maxLevScaled = BigInt(Math.round(Number(guard.maxLeverage) * 102));
    if (sizeDeltaUsd <= 0n || sizeDeltaUsd * 100n > collateralUsd30 * maxLevScaled) {
      throw new Error(`Implied leverage exceeds local guardrail cap (max ${guard.maxLeverage}x); signing blocked`);
    }
    // 2) Per-trade intent binding: implied leverage must match requested `args.leverage` within ±3%
    const reqLevMinScaled = BigInt(Math.max(1, Math.floor(Number(args.leverage) * 97)));
    const reqLevMaxScaled = BigInt(Math.ceil(Number(args.leverage) * 103));
    if (sizeDeltaUsd * 100n < collateralUsd30 * reqLevMinScaled || sizeDeltaUsd * 100n > collateralUsd30 * reqLevMaxScaled) {
      throw new Error(`Implied leverage deviates more than +-3% from requested ${args.leverage}x; signing blocked`);
    }
    for (let i = 1; i < createOrders.length; i++) {
      const child = createOrders[i];
      if (!hasTpSl || (child.orderType !== 5 && child.orderType !== 6)) {
        throw new Error('Attached open orders may only be TP/SL decrease orders (LimitDecrease / StopLossDecrease)');
      }
      if (BigInt(child.numbers.initialCollateralDeltaAmount || 0n) !== 0n) {
        throw new Error('Attached TP/SL order must not carry additional collateral delta');
      }
      if (String(child.addresses?.market || '').toLowerCase() !== primaryMarketLower) {
        throw new Error('Attached TP/SL market address does not match primary open order; signing blocked');
      }
      const childIsLong = Boolean(child.flags?.isLong ?? child.isLong);
      if (childIsLong !== expectedIsLong) {
        throw new Error('Attached TP/SL direction (isLong) does not match primary open order; signing blocked');
      }
    }
    verifyNonAddressMarketFallback(requestedMarketRaw, built);
    verifyOrderPriceBounds(action, createOrders, args, guard, built);
    return;
  }

  if (action === 'close') {
    if (collateralRaw !== 0n || createOrders.length !== 1) {
      throw new Error('Close action must not transfer extra collateral or bundle multiple orders');
    }
    const closeOrder = createOrders[0];
    if (closeOrder.orderType !== 4 || closeOrder.isLong !== expectedIsLong) {
      throw new Error('Server close order type or direction does not match request; signing blocked');
    }
    verifyNonAddressMarketFallback(requestedMarketRaw, built);
    verifyOrderPriceBounds(action, createOrders, args, guard, built);
    return;
  }

  if (action === 'add_margin') {
    if (createOrders.length !== 1) {
      throw new Error('Top-up margin allows only a single order');
    }
    const addOrder = createOrders[0];
    if (
      addOrder.orderType !== 2 ||
      addOrder.isLong !== expectedIsLong ||
      BigInt(addOrder.numbers.sizeDeltaUsd || 0n) !== 0n
    ) {
      throw new Error('Top-up margin order must be a same-side MarketIncrease with sizeDeltaUsd=0');
    }
    const effColl = collateralRaw > 0n ? collateralRaw : BigInt(addOrder.numbers.initialCollateralDeltaAmount || 0n);
    if (effColl <= 0n || effColl > maxMarginRaw) {
      throw new Error(`Top-up margin exceeds local guardrail cap ($${guard.maxMarginPerOrderUsdc} USDC)`);
    }
    assertCollateralMatchesRequestedUsdc(effColl, args.collateralUsdc, 'Top-up margin');
    verifyNonAddressMarketFallback(requestedMarketRaw, built);
    verifyOrderPriceBounds(action, createOrders, args, guard, built);
  }
}

function verifyNonAddressMarketFallback(requestedMarketRaw, built) {
  if (/^0x[0-9a-fA-F]{40}$/.test(requestedMarketRaw) || built?.market?.market) return;
  const normalizedReq = requestedMarketRaw.replace(/^\$+/, '').toLowerCase();
  const summaryText =
    typeof built?.summary === 'string'
      ? built.summary.toLowerCase()
      : typeof built?.summary?.market === 'string'
        ? built.summary.market.toLowerCase()
        : '';
  if (!summaryText.includes(normalizedReq)) {
    throw new Error(`Server build missing market metadata matching (${requestedMarketRaw}); signing blocked`);
  }
}

export const DEFAULT_EXTENSION_GUARDRAILS = {
  paused: false,
  maxMarginPerOrderUsdc: 500,
  maxLeverage: 50,
  maxSlippagePct: 2,
};

const bigReplacer = (_k, v) => (typeof v === 'bigint' ? v.toString() : v);

export function normalizeGuardrails(raw) {
  const g = raw && typeof raw === 'object' ? raw : {};
  const maxOrder = Number(g.maxMarginPerOrderUsdc);
  const maxLev = Number(g.maxLeverage);
  const maxSlip = Number(g.maxSlippagePct);
  return {
    paused: Boolean(g.paused),
    maxMarginPerOrderUsdc:
      Number.isFinite(maxOrder) && maxOrder >= 1 ? Math.min(10_000_000, maxOrder) : DEFAULT_EXTENSION_GUARDRAILS.maxMarginPerOrderUsdc,
    maxLeverage:
      Number.isFinite(maxLev) && maxLev >= 1 ? Math.min(50, Math.round(maxLev)) : DEFAULT_EXTENSION_GUARDRAILS.maxLeverage,
    maxSlippagePct:
      Number.isFinite(maxSlip) && maxSlip >= 0.05 ? Math.min(20, maxSlip) : DEFAULT_EXTENSION_GUARDRAILS.maxSlippagePct,
  };
}

export function createPendingExtensionPair(opts = {}) {
  const privateKey = generateSessionPrivateKey();
  const sessionAddress = privateKeyToAddress(privateKey);
  const state = 'ext_' + bytesToHex(randomBytes(16)).slice(2);
  const days = Math.max(1, Math.min(30, Math.round(Number(opts.days || 7))));
  const depositUsdc = Math.max(0, Number(opts.depositUsdc || 0));
  const guardrails = normalizeGuardrails(opts.guardrails);
  return {
    privateKey,
    sessionAddress,
    state,
    envId: opts.envId || 'mainnet',
    days,
    depositUsdc,
    guardrails,
    createdAt: Date.now(),
  };
}

export function buildExtensionPairUrl(siteUrl, pending) {
  const base = String(siteUrl || 'https://ours.meme').replace(/\/+$/, '');
  const u = new URL(`${base}/agent`);
  u.searchParams.set('pair', '1');
  u.searchParams.set('ext', '1');
  u.searchParams.set('session', pending.sessionAddress);
  u.searchParams.set('state', pending.state);
  u.searchParams.set('days', String(pending.days || 7));
  if (pending.guardrails?.maxMarginPerOrderUsdc) {
    u.searchParams.set('maxOrder', String(pending.guardrails.maxMarginPerOrderUsdc));
  }
  if (pending.guardrails?.maxLeverage) {
    u.searchParams.set('maxLev', String(pending.guardrails.maxLeverage));
  }
  return u.href;
}

function fromBase64UrlUtf8(b64url) {
  const pad = '='.repeat((4 - (b64url.length % 4)) % 4);
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/') + pad;
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

export function decodePairingToken(tokenStr) {
  const clean = String(tokenStr || '').trim();
  if (!clean.startsWith(PAIR_TOKEN_PREFIX)) {
    throw new Error('Invalid pairing token (must start with ours_pair_v1_)');
  }
  const rawJson = fromBase64UrlUtf8(clean.slice(PAIR_TOKEN_PREFIX.length));
  const parsed = JSON.parse(rawJson);
  if (!parsed || typeof parsed !== 'object') throw new Error('Invalid pairing token payload');
  return parsed;
}

export function validateAndActivatePairedSession(pending, payload, nowMs = Date.now()) {
  if (!pending || !pending.privateKey || !pending.sessionAddress || !pending.state) {
    throw new Error('No pending extension pairing request found; please restart 1-click pairing from the extension');
  }
  if (nowMs - Number(pending.createdAt || 0) > PENDING_PAIR_TTL_MS) {
    throw new Error('Pairing request expired (>15 min); please restart 1-click pairing');
  }
  if (!payload || typeof payload !== 'object') {
    throw new Error('Empty pairing response');
  }
  const accountRaw = String(payload.account || '').trim();
  const sessionRaw = String(payload.sessionAddress || '').trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(accountRaw) || accountRaw.toLowerCase() === ZERO_ADDRESS) {
    throw new Error('Invalid main wallet address in pairing response');
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(sessionRaw)) {
    throw new Error('Invalid session address in pairing response');
  }
  if (sessionRaw.toLowerCase() !== pending.sessionAddress.toLowerCase()) {
    throw new Error('Pairing session address does not match local extension key');
  }
  if (accountRaw.toLowerCase() === sessionRaw.toLowerCase()) {
    throw new Error('Main wallet address cannot equal temporary session address');
  }
  if (!payload.state || String(payload.state) !== String(pending.state)) {
    throw new Error('Pairing anti-CSRF state mismatch; rejected');
  }
  const expiresAt = Number(payload.expiresAt || 0);
  const nowSec = Math.floor(nowMs / 1000);
  if (!Number.isFinite(expiresAt) || expiresAt <= nowSec + 30) {
    throw new Error('On-chain TradingSession is expired or has an invalid expiry');
  }
  const chainId = Number(payload.chainId || (pending.envId === 'mainnet' ? 56 : 97));
  const envId = chainId === 56 ? 'mainnet' : 'testnet';
  const localGuard = normalizeGuardrails(pending.guardrails);
  const remoteGuard =
    payload.guardrails && typeof payload.guardrails === 'object'
      ? normalizeGuardrails(payload.guardrails)
      : localGuard;
  const guardrails = normalizeGuardrails({
    paused: Boolean(pending.guardrails?.paused || payload.guardrails?.paused),
    maxMarginPerOrderUsdc: Math.min(localGuard.maxMarginPerOrderUsdc, remoteGuard.maxMarginPerOrderUsdc),
    maxLeverage: Math.min(localGuard.maxLeverage, remoteGuard.maxLeverage),
    maxSlippagePct: Math.min(localGuard.maxSlippagePct, remoteGuard.maxSlippagePct),
  });
  const pinnedContracts = sanitizePinnedContracts(
    payload.pinnedContracts,
    [accountRaw, pending.sessionAddress],
    chainId,
  );

  return {
    account: getAddress(accountRaw).toLowerCase(),
    chainId,
    envId,
    sessionAddress: getAddress(pending.sessionAddress),
    privateKey: pending.privateKey,
    expiresAt: Math.floor(expiresAt),
    pairedAt: nowMs,
    guardrails,
    ...(Object.keys(pinnedContracts).length > 0 ? { pinnedContracts } : {}),
    ...(typeof payload.apiKey === 'string' && payload.apiKey.startsWith('mpk_') ? { apiKey: payload.apiKey.trim() } : {}),
  };
}

export function redactTradingSession(session, nowMs = Date.now()) {
  if (!session || !session.account || !session.sessionAddress || !session.privateKey) {
    return { active: false, paired: false };
  }
  const nowSec = Math.floor(nowMs / 1000);
  const expired = Boolean(session.expiresAt && Number(session.expiresAt) <= nowSec + 30);
  const guardrails = normalizeGuardrails(session.guardrails);
  return {
    paired: true,
    active: !expired && !guardrails.paused,
    expired,
    account: String(session.account).toLowerCase(),
    chainId: Number(session.chainId || 97),
    envId: session.envId || (Number(session.chainId) === 56 ? 'mainnet' : 'testnet'),
    sessionAddress: session.sessionAddress,
    expiresAt: Number(session.expiresAt || 0),
    pairedAt: Number(session.pairedAt || 0),
    guardrails,
  };
}

export function buildAuthHeaders({ apiKey, jwtToken } = {}) {
  const cleanKey = String(apiKey || '').trim();
  if (cleanKey) return { 'X-API-Key': cleanKey };
  const cleanJwt = String(jwtToken || '').trim();
  if (cleanJwt) return { Authorization: `Bearer ${cleanJwt}` };
  return {};
}

async function fetchApiJson(apiBase, path, init = {}, auth = {}, fetchImpl = fetch, timeoutMs = 15_000) {
  const method = String(init.method || 'GET').toUpperCase();
  const channelHeaders =
    method !== 'GET'
      ? {
          'X-Ours-Wallet-Channel': 'ours_extension',
          ...(auth?.trafficChannel ? { 'X-Ours-Traffic-Channel': String(auth.trafficChannel).trim().toLowerCase() } : {}),
        }
      : {};
  const headers = {
    'Content-Type': 'application/json',
    ...buildAuthHeaders(auth),
    ...channelHeaders,
    ...(init.headers || {}),
  };
  const res = await fetchImpl(`${apiBase}${path}`, {
    ...init,
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 120)}`);
  }
  if (
    !res.ok ||
    (typeof json?.code === 'number' && json.code !== 0) ||
    (json?.data && typeof json.data === 'object' && json.data.ok === false)
  ) {
    const msg =
      json?.data?.message ||
      json?.data?.error ||
      json?.data?.reason ||
      json?.msg ||
      json?.message ||
      `HTTP ${res.status}`;
    const err = new Error(String(msg));
    err.reason = json?.data?.reason;
    err.status = res.status;
    throw err;
  }
  return json.data !== undefined ? json.data : json;
}

async function waitSequencerIntent(apiBase, digest, auth, fetchImpl = fetch, timeoutMs = 20_000) {
  const start = Date.now();
  const until = start + timeoutMs;
  while (Date.now() <= until) {
    const waitMs = Date.now() - start < 4_000 ? 2_500 : 0;
    const qs = waitMs > 0 ? `?waitMs=${waitMs}` : '';
    const rec = await fetchApiJson(apiBase, `/v1/sequencer/intents/${digest}${qs}`, { method: 'GET' }, auth, fetchImpl).catch(
      () => null,
    );
    if (rec?.status === 'settled') return rec;
    if (rec?.status === 'failed') {
      throw new Error(`Sequencer rejected or reverted: ${rec.reason || 'execution reverted'}`);
    }
    if (rec?.status === 'stranded') return rec;
    await new Promise((r) => setTimeout(r, 200));
  }
  return { digest, status: 'received' };
}

function resolveSessionOrderDataList(order, options = {}) {
  if (options?.includeChannelTag === false) return [];
  if (options?.channelTag !== undefined && options?.channelTag !== null) {
    if (!isOursChannelTag(options.channelTag)) {
      throw new Error('Invalid OURS channel tag (must start with 0x4f555253 and be 32 bytes)');
    }
    return [String(options.channelTag).toLowerCase()];
  }
  const trafficSlug = options?.trafficChannel ?? options?.auth?.trafficChannel ?? null;
  const walletSlug = options?.walletChannel !== undefined ? options.walletChannel : 'ours_ext';
  const packed = packOursChannelTag(trafficSlug, walletSlug);
  if (packed) return [packed];
  if (Array.isArray(order?.dataList) && order.dataList.length === 1 && isOursChannelTag(order.dataList[0])) {
    return [String(order.dataList[0]).toLowerCase()];
  }
  return [];
}

async function submitViaSequencer({
  apiBase,
  session,
  auth,
  chainId,
  order,
  collateralRaw,
  allowVaultClose = false,
  channelOptions,
  pinnedContracts,
  onPinContract,
  fetchImpl = fetch,
}) {
  const expectedChainId = Number(session.chainId);
  if (Number(chainId) !== expectedChainId) {
    throw new Error(`Sequencer chain ID (${chainId}) does not match session chain (${expectedChainId})`);
  }
  const [status, fee] = await Promise.all([
    fetchApiJson(apiBase, '/v1/sequencer/status', { method: 'GET' }, auth, fetchImpl),
    fetchApiJson(apiBase, '/v1/sequencer/fee', { method: 'GET' }, auth, fetchImpl),
  ]);
  if (!status?.enabled || !status?.leader || !status?.router || !status?.vault) {
    throw new Error('Sequencer fast path temporarily unavailable; please retry');
  }
  if (status.chainId !== undefined && Number(status.chainId) !== expectedChainId) {
    throw new Error(`Sequencer status chain ID (${status.chainId}) does not match session chain (${expectedChainId})`);
  }
  const verifiedRouter = verifyPinnedVerifyingContract({
    chainId: expectedChainId,
    kind: 'sequencerRouter',
    rawAddress: status.router,
    session,
    pinnedContracts,
    onPinContract,
  });
  const verifiedVault = verifyPinnedVerifyingContract({
    chainId: expectedChainId,
    kind: 'sequencerVault',
    rawAddress: status.vault,
    session,
    pinnedContracts,
    onPinContract,
  });
  if (verifiedVault.toLowerCase() === verifiedRouter.toLowerCase()) {
    throw new Error('Sequencer router and vault addresses collide; signing rejected');
  }
  const expectedUsdc = resolveExpectedUsdcAddress(expectedChainId, session, pinnedContracts);
  if (!fee?.token || !/^0x[0-9a-fA-F]{40}$/.test(String(fee.token)) || String(fee.token).toLowerCase() !== expectedUsdc.toLowerCase()) {
    throw new Error(`Sequencer fee token (${fee?.token}) does not match pinned official USDC (${expectedUsdc}); signing rejected`);
  }

  const localFeeCap = MAX_LOCAL_SERVICE_FEE_RAW;
  let feeAmount = BigInt(fee.amount);
  if (fee.sessionMaxServiceFee !== undefined) {
    const cap = BigInt(fee.sessionMaxServiceFee);
    if (feeAmount > cap) {
      if (BigInt(fee.minAccepted) <= cap) feeAmount = cap;
      else throw new Error('Current on-chain gas exceeds session service fee cap');
    }
  }
  if (feeAmount > localFeeCap) {
    if (fee.minAccepted !== undefined && BigInt(fee.minAccepted) <= localFeeCap) {
      feeAmount = localFeeCap;
    } else {
      throw new Error('Sequencer service fee exceeds local hard cap (5 USDC); signing rejected');
    }
  }
  if (feeAmount < 0n) {
    throw new Error('Invalid Sequencer service fee amount');
  }

  const usdc = order.addresses.initialCollateralToken;
  const increase = order.orderType === 2;
  const margin = await fetchApiJson(
    apiBase,
    `/v1/sequencer/margin?account=${session.account}&token=${usdc}`,
    { method: 'GET' },
    auth,
    fetchImpl,
  );
  const avail = BigInt(margin.available || '0');
  const minAcceptedRaw = fee.minAccepted !== undefined ? BigInt(fee.minAccepted) : feeAmount;
  if (minAcceptedRaw < 0n || minAcceptedRaw > localFeeCap) {
    throw new Error('Sequencer minimum service fee exceeds local hard cap (5 USDC); signing rejected');
  }
  const need = increase ? collateralRaw + feeAmount : minAcceptedRaw;
  if (avail < need) {
    const fmt = (v) => (Number(v) / Number(10n ** USDC_DECIMALS)).toFixed(2);
    throw new Error(`Insufficient SequencerVault balance (available $${fmt(avail)} USDC, required $${fmt(need)} USDC); please deposit first`);
  }

  const sendAttempt = async (vaultClose) => {
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 300);
    const relayParams = {
      oracleParams: { tokens: [], providers: [], data: [] },
      externalCalls: {
        sendTokens: [],
        sendAmounts: [],
        externalCallTargets: [],
        externalCallDataList: [],
        refundTokens: [],
        refundReceivers: [],
      },
      tokenPermits: [],
      fee: { feeToken: expectedUsdc, feeAmount, feeSwapPath: [] },
      userNonce: randomOrderNonce(),
      deadline,
      desChainId: BigInt(expectedChainId),
    };
    const params = {
      addresses: {
        receiver: !increase && vaultClose ? verifiedRouter : session.account,
        cancellationReceiver: session.account,
        callbackContract: verifiedRouter,
        uiFeeReceiver: ZERO_ADDRESS,
        market: order.addresses.market,
        initialCollateralToken: usdc,
        swapPath: [],
      },
      numbers: {
        sizeDeltaUsd: order.numbers.sizeDeltaUsd,
        initialCollateralDeltaAmount: increase ? collateralRaw : order.numbers.initialCollateralDeltaAmount,
        triggerPrice: 0n,
        acceptablePrice: order.numbers.acceptablePrice,
        executionFee: 0n,
        callbackGasLimit: 0n,
        minOutputAmount: 0n,
        validFromTime: 0n,
      },
      orderType: order.orderType,
      decreasePositionSwapType: 0,
      isLong: order.isLong,
      shouldUnwrapNativeToken: false,
      autoCancel: false,
      referralCode: order.referralCode || ZERO_HASH,
      dataList: resolveSessionOrderDataList(order, { ...channelOptions, auth }),
    };
    const digestToSign = hashSequencerCreateOrder(expectedChainId, verifiedRouter, relayParams, params);
    const signature = signDigest(digestToSign, session.privateKey);
    const submitted = await fetchApiJson(
      apiBase,
      '/v1/sequencer/intents',
      {
        method: 'POST',
        body: JSON.stringify({ account: session.account, relayParams: { ...relayParams, signature }, params }, bigReplacer),
      },
      auth,
      fetchImpl,
    );
    return submitted.digest;
  };

  let digest;
  if (!increase && allowVaultClose) {
    try {
      digest = await sendAttempt(true);
    } catch (err) {
      if (err?.reason === 'receiver' || err?.reason === 'session' || /receiver/i.test(String(err?.message || ''))) {
        digest = await sendAttempt(false);
      } else {
        throw err;
      }
    }
  } else {
    digest = await sendAttempt(false);
  }

  const settled = await waitSequencerIntent(apiBase, digest, auth, fetchImpl);
  return {
    channel: 'sequencer',
    gasPaidByUser: '0 BNB',
    digest,
    status: settled.status,
    txHash: settled.txHash || null,
    orderKey: settled.orderKey || null,
    executionPrice: settled.executionPrice || null,
  };
}

async function submitViaGaslessRelay({
  apiBase,
  session,
  auth,
  chainId,
  createOrders,
  sendTokensCalls,
  cancelKeys = [],
  channelOptions,
  pinnedContracts,
  onPinContract,
  fetchImpl = fetch,
}) {
  const expectedChainId = Number(session.chainId);
  if (Number(chainId) !== expectedChainId) {
    throw new Error(`Gasless chain ID (${chainId}) does not match session chain (${expectedChainId})`);
  }
  let quote = await fetchApiJson(apiBase, `/v1/relay/quote?account=${session.account}`, { method: 'GET' }, auth, fetchImpl);
  if (quote?.chainId !== undefined && Number(quote.chainId) !== expectedChainId) {
    throw new Error(`Gasless quote chain ID (${quote.chainId}) does not match session chain (${expectedChainId})`);
  }
  const effectiveChainId = expectedChainId;
  const gaslessOrders = verifyPinnedVerifyingContract({
    chainId: effectiveChainId,
    kind: 'gaslessOrders',
    rawAddress: quote?.gaslessOrders,
    session,
    pinnedContracts,
    onPinContract,
  });

  let cancelTxHash = null;
  if (Array.isArray(cancelKeys) && cancelKeys.length > 0) {
    const cancelNonce = BigInt(quote.nonce);
    const cancelMessage = {
      account: session.account,
      nonce: cancelNonce,
      deadline: BigInt(Math.floor(Date.now() / 1000) + 1200),
      keys: cancelKeys,
    };
    const cancelDigest = hashGaslessCancelOrders(effectiveChainId, gaslessOrders, cancelMessage);
    const cancelSignature = signDigest(cancelDigest, session.privateKey);
    const cancelRes = await fetchApiJson(
      apiBase,
      '/v1/relay',
      {
        method: 'POST',
        body: JSON.stringify({ action: 'cancelOrders', intent: { ...cancelMessage, signature: cancelSignature } }, bigReplacer),
      },
      auth,
      fetchImpl,
    );
    cancelTxHash = cancelRes?.txHash || null;
    if (createOrders.length > 0) {
      const refreshed = await fetchApiJson(
        apiBase,
        `/v1/relay/quote?account=${session.account}`,
        { method: 'GET' },
        auth,
        fetchImpl,
      ).catch(() => null);
      if (refreshed && BigInt(refreshed.nonce) > cancelNonce) {
        quote = refreshed;
      } else {
        quote = { ...quote, ...(refreshed || {}), nonce: (cancelNonce + 1n).toString() };
      }
    }
  }

  const nonce = BigInt(quote.nonce);
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 1200);
  const serviceFeePerOrder = BigInt(quote.serviceFeePerOrder);
  const localFeeCap = MAX_LOCAL_SERVICE_FEE_RAW;
  if (serviceFeePerOrder < 0n || serviceFeePerOrder > localFeeCap) {
    throw new Error('Gasless per-order service fee exceeds local hard cap (5 USDC); signing rejected');
  }
  const incExecFee = BigInt(quote.executionFee.increase);
  const decExecFee = BigInt(quote.executionFee.decrease);
  if (incExecFee < 0n || incExecFee > MAX_EXECUTION_FEE_WEI || decExecFee < 0n || decExecFee > MAX_EXECUTION_FEE_WEI) {
    throw new Error('Gasless executionFee exceeds local safety cap (0.01 BNB); signing rejected');
  }

  const collateralPool = sendTokensCalls.reduce((sum, c) => sum + c.amount, 0n);
  let assignedCollateral = false;

  const orders = createOrders.map((o) => {
    const isIncrease = o.orderType === 2 || o.orderType === 3 || o.orderType === 8;
    const collateral =
      isIncrease && !assignedCollateral ? ((assignedCollateral = true), collateralPool) : o.numbers.initialCollateralDeltaAmount;
    return {
      addresses: {
        receiver: session.account,
        cancellationReceiver: session.account,
        callbackContract: gaslessOrders,
        uiFeeReceiver: ZERO_ADDRESS,
        market: o.addresses.market,
        initialCollateralToken: o.addresses.initialCollateralToken,
        swapPath: [],
      },
      numbers: {
        sizeDeltaUsd: o.numbers.sizeDeltaUsd,
        initialCollateralDeltaAmount: collateral,
        triggerPrice: o.numbers.triggerPrice,
        acceptablePrice: o.numbers.acceptablePrice,
        executionFee: isIncrease ? incExecFee : decExecFee,
        callbackGasLimit: 0n,
        minOutputAmount: 0n,
        validFromTime: 0n,
      },
      orderType: BigInt(o.orderType),
      decreasePositionSwapType: 0n,
      isLong: o.isLong,
      shouldUnwrapNativeToken: false,
      autoCancel: Boolean(o.autoCancel),
      referralCode: o.referralCode || ZERO_HASH,
      dataList: resolveSessionOrderDataList(o, { ...channelOptions, auth }),
    };
  });

  const message = {
    account: session.account,
    nonce,
    deadline,
    serviceFee: serviceFeePerOrder * BigInt(orders.length),
    orders,
    permit: {
      token: ZERO_ADDRESS,
      owner: ZERO_ADDRESS,
      spender: ZERO_ADDRESS,
      value: 0n,
      deadline: 0n,
      v: 0,
      r: ZERO_HASH,
      s: ZERO_HASH,
    },
  };
  const digest = hashGaslessCreateOrders(effectiveChainId, gaslessOrders, message);
  const signature = signDigest(digest, session.privateKey);
  const res = await fetchApiJson(
    apiBase,
    '/v1/relay',
    {
      method: 'POST',
      body: JSON.stringify({ action: 'createOrders', intent: { ...message, signature } }, bigReplacer),
    },
    auth,
    fetchImpl,
  );
  return {
    channel: 'gasless_relay',
    gasPaidByUser: '0 BNB',
    txHash: res.txHash,
    orderKeys: res.orderKeys || [],
    ...(cancelKeys.length > 0 ? { cancelledOrderKeys: cancelKeys, cancelTxHash } : {}),
  };
}

function assertUsableSession(session, expectedWallet, expectedEnvId) {
  if (!session || !session.account || !session.privateKey || !session.sessionAddress) {
    throw new Error('No active 0-Gas trading session; click "1-Click Enable 0-Gas Trading" first');
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (session.expiresAt && Number(session.expiresAt) <= nowSec + 30) {
    throw new Error('Local 0-Gas trading session expired; please re-authorize');
  }
  if (expectedWallet && session.account.toLowerCase() !== String(expectedWallet).toLowerCase()) {
    throw new Error('Watched wallet does not match paired 0-Gas session wallet; please re-pair');
  }
  const sesEnv = session.envId || (Number(session.chainId) === 56 ? 'mainnet' : 'testnet');
  if (expectedEnvId && sesEnv !== expectedEnvId) {
    throw new Error(`Current network (${expectedEnvId}) does not match 0-Gas session network (${sesEnv}); switch network or re-pair`);
  }
  const guard = normalizeGuardrails(session.guardrails);
  if (guard.paused) {
    throw new Error('Local 0-Gas session is paused; re-pair to resume');
  }
  return guard;
}

function isFatalContractPinningError(err) {
  const msg = String(err?.message || '');
  return /Contract pinning failed|pinned official USDC|conflicting with account EOA|addresses collide|Invalid contract address format|zero address|chain ID/.test(msg);
}

export async function executeExtensionSessionAction(action, args = {}, ctx = {}) {
  const {
    env,
    session,
    walletAddress,
    auth = {},
    trafficChannel,
    walletChannel,
    channelTag,
    includeChannelTag,
    pinnedContracts,
    onPinContract,
    fetchImpl = fetch,
  } = ctx;
  const effectiveAuth = trafficChannel && !auth?.trafficChannel ? { ...auth, trafficChannel } : auth;
  const channelOptions = { trafficChannel, walletChannel, channelTag, includeChannelTag };
  const guard = assertUsableSession(session, walletAddress, env?.id);
  const expectedChainId = Number(session.chainId);
  const expectedSessionEnv = expectedChainId === 56 ? 'mainnet' : expectedChainId === 97 ? 'testnet' : null;
  if (!expectedSessionEnv || (env?.chainId !== undefined && Number(env.chainId) !== expectedChainId)) {
    throw new Error(`Session chain ID (${session.chainId}) does not match active environment (${env?.chainId}); please re-pair`);
  }
  const apiBase = env.apiBase;

  const persistPin = async () => {
    // Runtime & pairing TOFU pinning is permanently disabled; only hardcoded KNOWN_PINNED_CONTRACTS are trusted.
  };

  if (action === 'open') {
    const collateralUsdc = Number(args.collateralUsdc);
    const leverage = Number(args.leverage);
    const slippagePct = args.slippagePct !== undefined ? Number(args.slippagePct) : 0.3;
    if (!Number.isFinite(collateralUsdc) || collateralUsdc < 10) {
      throw new Error('Minimum open margin is 10 USDC');
    }
    if (collateralUsdc > guard.maxMarginPerOrderUsdc) {
      throw new Error(`Per-order margin exceeds local guardrail cap ($${guard.maxMarginPerOrderUsdc} USDC)`);
    }
    if (!Number.isFinite(leverage) || leverage < 1 || leverage > guard.maxLeverage) {
      throw new Error(`Leverage exceeds local guardrail cap (max ${guard.maxLeverage}x)`);
    }
    if (!Number.isFinite(slippagePct) || slippagePct <= 0 || slippagePct > guard.maxSlippagePct) {
      throw new Error(`Slippage exceeds local guardrail cap (max ${guard.maxSlippagePct}%)`);
    }

    const built = await fetchApiJson(
      apiBase,
      '/agent/tools/build_open_position',
      {
        method: 'POST',
        body: JSON.stringify({
          account: session.account,
          market: args.market,
          side: args.side,
          collateralUsdc,
          leverage,
          ...(args.limitPrice !== undefined && args.limitPrice !== null ? { limitPrice: Number(args.limitPrice) } : {}),
          ...(args.takeProfit !== undefined && args.takeProfit !== null ? { takeProfit: Number(args.takeProfit) } : {}),
          ...(args.stopLoss !== undefined && args.stopLoss !== null ? { stopLoss: Number(args.stopLoss) } : {}),
          slippagePct,
        }),
      },
      effectiveAuth,
      fetchImpl,
    );
    const { sendTokensCalls, createOrders, cancelKeys } = decodeExchangeRouterSteps(built.steps);
    if (!createOrders.length) throw new Error('Failed to build valid open order data');
    verifyDecodedOrdersAgainstIntent({
      action: 'open',
      args,
      guard,
      chainId: expectedChainId,
      session,
      pinnedContracts,
      built,
      steps: built.steps,
      createOrders,
      sendTokensCalls,
      cancelKeys,
    });
    const collateralRaw = sendTokensCalls.reduce((s, c) => s + c.amount, 0n);

    let execution;
    if (createOrders[0].orderType === 2 && createOrders.length === 1) {
      execution = await submitViaSequencer({
        apiBase,
        session,
        auth: effectiveAuth,
        chainId: expectedChainId,
        order: createOrders[0],
        collateralRaw,
        channelOptions,
        pinnedContracts,
        onPinContract: persistPin,
        fetchImpl,
      });
    } else if (createOrders[0].orderType === 2 && createOrders.length > 1) {
      // [EXT-H1] Market open with TP/SL: execute collateral-funded MarketIncrease via SequencerVault,
      // then submit zero-collateral TP/SL child decrease orders via GaslessRelay (never sending MarketIncrease to GaslessOrders!).
      const primaryExec = await submitViaSequencer({
        apiBase,
        session,
        auth: effectiveAuth,
        chainId: expectedChainId,
        order: createOrders[0],
        collateralRaw,
        channelOptions,
        pinnedContracts,
        onPinContract: persistPin,
        fetchImpl,
      });
      const childExec = await submitViaGaslessRelay({
        apiBase,
        session,
        auth: effectiveAuth,
        chainId: expectedChainId,
        createOrders: createOrders.slice(1),
        sendTokensCalls: [],
        cancelKeys: [],
        channelOptions,
        pinnedContracts,
        onPinContract: persistPin,
        fetchImpl,
      });
      execution = {
        ...primaryExec,
        tpSlExecution: childExec,
        orderKeys: [
          ...(primaryExec.orderKey ? [primaryExec.orderKey] : []),
          ...(childExec.orderKeys || []),
        ],
      };
    } else {
      execution = await submitViaGaslessRelay({
        apiBase,
        session,
        auth: effectiveAuth,
        chainId: expectedChainId,
        createOrders,
        sendTokensCalls,
        cancelKeys: [],
        channelOptions,
        pinnedContracts,
        onPinContract: persistPin,
        fetchImpl,
      });
    }
    return { summary: built.summary, execution };
  }

  if (action === 'close') {
    const slippagePct = args.slippagePct !== undefined ? Number(args.slippagePct) : 0.4;
    if (!Number.isFinite(slippagePct) || slippagePct <= 0 || slippagePct > guard.maxSlippagePct) {
      throw new Error(`Slippage exceeds local guardrail cap (max ${guard.maxSlippagePct}%)`);
    }
    const built = await fetchApiJson(
      apiBase,
      '/agent/tools/build_close_position',
      {
        method: 'POST',
        body: JSON.stringify({
          account: session.account,
          market: args.market,
          side: args.side,
          ...(args.sizeUsd !== undefined && args.sizeUsd !== null ? { sizeUsd: Number(args.sizeUsd) } : {}),
          slippagePct,
        }),
      },
      effectiveAuth,
      fetchImpl,
    );
    const { sendTokensCalls, createOrders, cancelKeys } = decodeExchangeRouterSteps(built.steps);
    if (!createOrders.length) throw new Error('Failed to build close order data');
    verifyDecodedOrdersAgainstIntent({
      action: 'close',
      args,
      guard,
      chainId: expectedChainId,
      session,
      pinnedContracts,
      built,
      steps: built.steps,
      createOrders,
      sendTokensCalls,
      cancelKeys,
    });
    let execution;
    if (createOrders.length === 1 && createOrders[0].orderType === 4) {
      try {
        execution = await submitViaSequencer({
          apiBase,
          session,
          auth: effectiveAuth,
          chainId: expectedChainId,
          order: createOrders[0],
          collateralRaw: 0n,
          allowVaultClose: false,
          channelOptions,
          pinnedContracts,
          onPinContract: persistPin,
          fetchImpl,
        });
      } catch (seqErr) {
        if (isFatalContractPinningError(seqErr)) {
          throw seqErr;
        }
        // [EXT-H1] Zero-Vault-Balance close rescue: fall back to GaslessRelay (0 fee when collateral==0 && hasOpenPosition)
        execution = await submitViaGaslessRelay({
          apiBase,
          session,
          auth: effectiveAuth,
          chainId: expectedChainId,
          createOrders,
          sendTokensCalls: [],
          cancelKeys: [],
          channelOptions,
          pinnedContracts,
          onPinContract: persistPin,
          fetchImpl,
        });
      }
    } else {
      execution = await submitViaGaslessRelay({
        apiBase,
        session,
        auth: effectiveAuth,
        chainId: expectedChainId,
        createOrders,
        sendTokensCalls,
        cancelKeys: [],
        channelOptions,
        pinnedContracts,
        onPinContract: persistPin,
        fetchImpl,
      });
    }
    return { summary: built.summary, execution };
  }

  if (action === 'add_margin') {
    const collateralUsdc = Number(args.collateralUsdc);
    if (!Number.isFinite(collateralUsdc) || collateralUsdc <= 0) {
      throw new Error('Enter a valid top-up margin amount');
    }
    if (collateralUsdc > guard.maxMarginPerOrderUsdc) {
      throw new Error(`Top-up margin exceeds guardrail cap ($${guard.maxMarginPerOrderUsdc} USDC)`);
    }
    const built = await fetchApiJson(
      apiBase,
      '/agent/tools/build_add_margin',
      {
        method: 'POST',
        body: JSON.stringify({
          account: session.account,
          market: args.market,
          side: args.side,
          collateralUsdc,
        }),
      },
      effectiveAuth,
      fetchImpl,
    );
    const { sendTokensCalls, createOrders, cancelKeys } = decodeExchangeRouterSteps(built.steps);
    if (!createOrders.length) throw new Error('Failed to build top-up margin order');
    verifyDecodedOrdersAgainstIntent({
      action: 'add_margin',
      args,
      guard,
      chainId: expectedChainId,
      session,
      pinnedContracts,
      built,
      steps: built.steps,
      createOrders,
      sendTokensCalls,
      cancelKeys,
    });
    const collateralRaw = sendTokensCalls.reduce((s, c) => s + c.amount, 0n);
    const execution = await submitViaSequencer({
      apiBase,
      session,
      auth: effectiveAuth,
      chainId: expectedChainId,
      order: createOrders[0],
      collateralRaw,
      channelOptions,
      pinnedContracts,
      onPinContract: persistPin,
      fetchImpl,
    });
    return { summary: built.summary, execution };
  }

  if (action === 'cancel_orders') {
    const keys = Array.isArray(args.orderKeys) ? args.orderKeys : [];
    if (!keys.length) throw new Error('No pending orders specified for cancellation');
    const quote = await fetchApiJson(apiBase, `/v1/relay/quote?account=${session.account}`, { method: 'GET' }, effectiveAuth, fetchImpl);
    if (quote?.chainId !== undefined && Number(quote.chainId) !== expectedChainId) {
      throw new Error(`Gasless cancel quote chain ID (${quote.chainId}) does not match session chain (${expectedChainId})`);
    }
    const verifiedGasless = verifyPinnedVerifyingContract({
      chainId: expectedChainId,
      kind: 'gaslessOrders',
      rawAddress: quote?.gaslessOrders,
      session,
      pinnedContracts,
      onPinContract: persistPin,
    });
    const message = {
      account: session.account,
      nonce: BigInt(quote.nonce),
      deadline: BigInt(Math.floor(Date.now() / 1000) + 1200),
      keys,
    };
    const digest = hashGaslessCancelOrders(expectedChainId, verifiedGasless, message);
    const signature = signDigest(digest, session.privateKey);
    const res = await fetchApiJson(
      apiBase,
      '/v1/relay',
      {
        method: 'POST',
        body: JSON.stringify({ action: 'cancelOrders', intent: { ...message, signature } }, bigReplacer),
      },
      effectiveAuth,
      fetchImpl,
    );
    return {
      summary: `Cancelled ${keys.length} order(s) with 0-Gas`,
      execution: { channel: 'gasless_relay', gasPaidByUser: '0 BNB', txHash: res.txHash },
    };
  }

  throw new Error(`Unsupported session action: ${action}`);
}
