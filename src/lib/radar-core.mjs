/**
 * Pure, zero-dependency Token Radar, RWA Trading-Session Clock, Anti-Sell Guardrail & Position Health logic
 * for `ours-extension`. Shared across MV3 Service Worker, Popup, Side Panel, Content Scripts, and Node unit tests.
 */

export const ENVIRONMENTS = {
  testnet: {
    id: 'testnet',
    chainId: 97,
    label: 'BSC Testnet (97)',
    siteUrl: 'https://test.ours.meme',
    apiBase: 'https://devapi.ours.meme/api',
  },
  mainnet: {
    id: 'mainnet',
    chainId: 56,
    label: 'BSC Mainnet (56)',
    siteUrl: 'https://ours.meme',
    apiBase: 'https://api.ours.meme/api',
  },
};

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const MIN_QUICK_MARKET_POOL_USD = 100_000;
const MAX_QUICK_MEMES = 3;
export const SUPPORTED_UNDERS = ['BTC', 'ETH', 'BNB', 'SOL', 'XAU'];
export const PINNED_UNDERS = ['BTC', 'ETH', 'XAU'];

export const US_EQUITY_UNDERS = new Set([]);

export const RWA_24X5_UNDERS = new Set([
  'XPT', 'XPD', 'XCU', 'EUR', 'GBP', 'AUD', 'NZD', 'JPY', 'CAD', 'CHF', 'WTI', 'BRENT',
]);

const BSC_QUOTE_BASES = new Set([
  '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c', // WBNB
  '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d', // BSC USDC
  '0x55d398326f99059ff775485246999027b3197955', // BSC USDT
  '0xe9e7cea3dedca5984780bafc599bd69add087d56', // BUSD
]);

export const OFFICIAL_EXTENSION_HOSTS = new Set([
  'ours.meme',
  'www.ours.meme',
  'test.ours.meme',
  'perp.ours.meme',
  'api.ours.meme',
  'devapi.ours.meme',
]);

const RADAR_TRAFFIC_HOST_RULES = [
  ['dexscreener.com', 'dexscreener'],
  ['gmgn.ai', 'gmgn'],
  ['ave.ai', 'ave'],
  ['dextools.io', 'dextools'],
  ['coingecko.com', 'coingecko'],
  ['geckoterminal.com', 'geckoterminal'],
  ['coinmarketcap.com', 'coinmarketcap'],
  ['defillama.com', 'defillama'],
  ['tradingview.com', 'tradingview'],
  ['birdeye.so', 'birdeye'],
  ['pancakeswap.finance', 'pancakeswap'],
  ['finance.yahoo.com', 'yahoo_finance'],
  ['bscscan.com', 'bscscan'],
  ['x.com', 'x_radar'],
  ['twitter.com', 'x_radar'],
];

export function inferRadarTrafficChannel(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const u = new URL(rawUrl.trim());
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (!host || OFFICIAL_EXTENSION_HOSTS.has(host) || host.endsWith('.ours.meme')) return null;
    for (const [domain, channelId] of RADAR_TRAFFIC_HOST_RULES) {
      if (host === domain || host.endsWith(`.${domain}`)) return channelId;
    }
    return null;
  } catch {
    return null;
  }
}

export function isLocalDevUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const u = new URL(rawUrl.trim());
    if (u.username || u.password) return false;
    const h = u.hostname.toLowerCase();
    return (h === 'localhost' || h === '127.0.0.1') && (u.protocol === 'http:' || u.protocol === 'https:');
  } catch {
    return false;
  }
}

const CREATOR_SUBDOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ours\.meme$/;

export function isAllowedExtensionUrl(rawUrl, opts = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const u = new URL(rawUrl.trim());
    if (u.username || u.password) return false;
    const h = u.hostname.toLowerCase();
    if (h === 'localhost' || h === '127.0.0.1') {
      return Boolean(opts && opts.allowLocal === true) && (u.protocol === 'http:' || u.protocol === 'https:');
    }
    if (u.protocol !== 'https:') return false;
    if (opts && opts.allowCreatorSubdomains === true) {
      if (h === 'api.ours.meme' || h === 'devapi.ours.meme') return false;
      return OFFICIAL_EXTENSION_HOSTS.has(h) || CREATOR_SUBDOMAIN_RE.test(h);
    }
    return OFFICIAL_EXTENSION_HOSTS.has(h);
  } catch {
    return false;
  }
}

export function sanitizeAllowedExtensionUrl(rawUrl, fallbackUrl, opts = {}) {
  if (typeof rawUrl === 'string' && rawUrl.trim() && isAllowedExtensionUrl(rawUrl, opts)) {
    const u = new URL(rawUrl.trim());
    const cleaned = `${u.origin}${u.pathname}`.replace(/\/+$/, '');
    return cleaned || u.origin;
  }
  return String(fallbackUrl || '').replace(/\/+$/, '');
}

export function resolveSafeSidepanelUrl(targetPath, siteUrl = ENVIRONMENTS.mainnet.siteUrl, opts = {}) {
  if (typeof targetPath !== 'string') return null;
  const trimmed = targetPath.trim();
  if (!trimmed) return null;
  const safeBase = sanitizeAllowedExtensionUrl(siteUrl, ENVIRONMENTS.mainnet.siteUrl, opts);
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) return null;
    try {
      const baseOrigin = new URL(safeBase).origin;
      const resolved = new URL(trimmed, `${baseOrigin}/`);
      if (resolved.origin !== baseOrigin) return null;
      return resolved.href;
    } catch {
      return null;
    }
  }
  if (!isAllowedExtensionUrl(trimmed, opts)) return null;
  try {
    return new URL(trimmed).href;
  } catch {
    return null;
  }
}

// USDC uses 18 decimals on both supported BSC networks.
export const USDC_DECIMALS = 18n;

export function formatVaultUsdc(rawStr, { fractionDigits = 2 } = {}) {
  try {
    const raw = BigInt(rawStr || '0');
    if (raw <= 0n) return fractionDigits > 0 ? `0.${'0'.repeat(fractionDigits)}` : '0';
    const scale = 10n ** USDC_DECIMALS;
    const whole = raw / scale;
    if (fractionDigits <= 0) return whole.toString();
    const fracScale = 10n ** BigInt(fractionDigits);
    const frac = ((raw % scale) * fracScale) / scale;
    return `${whole.toString()}.${frac.toString().padStart(fractionDigits, '0')}`;
  } catch {
    return fractionDigits > 0 ? `0.${'0'.repeat(fractionDigits)}` : '0';
  }
}

export function resolveEnvironment(envId = 'mainnet', customSiteUrl = '', customApiBase = '', opts = {}) {
  const preset = ENVIRONMENTS[envId] || ENVIRONMENTS.mainnet;
  return {
    ...preset,
    siteUrl: sanitizeAllowedExtensionUrl(customSiteUrl, preset.siteUrl, opts),
    apiBase: sanitizeAllowedExtensionUrl(customApiBase, preset.apiBase, opts),
  };
}

export function buildPopupSettingsPatch(prevStored = {}, nextForm = {}) {
  const envId = String(nextForm.envId || 'mainnet').trim();
  const walletAddress = String(nextForm.walletAddress || '').trim().toLowerCase();
  const apiKey = String(nextForm.apiKey || '').trim();
  const radarEnabled = Boolean(nextForm.radarEnabled);

  const prevEnvId = String(prevStored?.envId || 'mainnet').trim();
  const prevWallet = String(prevStored?.walletAddress || '').trim().toLowerCase();
  const isLocalEnv = envId === 'localDev';
  const walletOrEnvChanged = Boolean((prevWallet && prevWallet !== walletAddress) || prevEnvId !== envId);
  const prevSession = prevStored?.tradingSession;
  const sessionMismatch = Boolean(
    prevSession &&
      (!walletAddress ||
        String(prevSession.account || '').toLowerCase() !== walletAddress ||
        (prevSession.envId && prevSession.envId !== envId)),
  );

  return {
    envId,
    walletAddress,
    apiKey,
    radarEnabled,
    ...(isLocalEnv ? {} : { allowLocalDev: false, customSiteUrl: '', customApiBase: '' }),
    ...(walletOrEnvChanged ? { jwtToken: '' } : {}),
    ...(sessionMismatch ? { tradingSession: null, tradingSessionSummary: { active: false, paired: false } } : {}),
  };
}

// ---------------- RWA Trading Session Clock (`24x7` | `us_equity` | `rwa_24x5`) ----------------

const ET_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  hour12: false,
});

function easternCalendarParts(nowMs) {
  const parts = ET_FORMATTER.formatToParts(new Date(nowMs));
  let year = 1970;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  for (const p of parts) {
    if (p.type === 'year') year = Number(p.value);
    else if (p.type === 'month') month = Number(p.value);
    else if (p.type === 'day') day = Number(p.value);
    else if (p.type === 'hour') hour = Number(p.value) % 24;
    else if (p.type === 'minute') minute = Number(p.value);
  }
  const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return { year, month, day, dow, minutesOfDay: hour * 60 + minute };
}

function goodFridayMonthDay(year) {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const easterMonth = Math.floor((h + l - 7 * m + 114) / 31);
  const easterDay = ((h + l - 7 * m + 114) % 31) + 1;
  const gfUtc = new Date(Date.UTC(year, easterMonth - 1, easterDay - 2));
  return { month: gfUtc.getUTCMonth() + 1, day: gfUtc.getUTCDate() };
}

function thanksgivingDayOfMonth(year) {
  const nov1Dow = new Date(Date.UTC(year, 10, 1)).getUTCDay();
  const firstThu = 1 + ((4 - nov1Dow + 7) % 7);
  return firstThu + 21;
}

function isObservedFixedHoliday(year, month, day, targetMonth, targetDay, observeSaturday = true) {
  const actualDow = new Date(Date.UTC(year, targetMonth - 1, targetDay)).getUTCDay();
  if (actualDow === 0) return month === targetMonth && day === targetDay + 1;
  if (actualDow === 6) return observeSaturday && month === targetMonth && day === targetDay - 1;
  return month === targetMonth && day === targetDay;
}

function isNyseFullHoliday(year, month, day, dow) {
  if (isObservedFixedHoliday(year, month, day, 1, 1, false)) return true;
  if (month === 1 && dow === 1 && day >= 15 && day <= 21) return true;
  if (month === 2 && dow === 1 && day >= 15 && day <= 21) return true;
  const gf = goodFridayMonthDay(year);
  if (month === gf.month && day === gf.day) return true;
  if (month === 5 && dow === 1 && day >= 25) return true;
  if (year >= 2022 && isObservedFixedHoliday(year, month, day, 6, 19, true)) return true;
  if (isObservedFixedHoliday(year, month, day, 7, 4, true)) return true;
  if (month === 9 && dow === 1 && day <= 7) return true;
  if (month === 11 && day === thanksgivingDayOfMonth(year)) return true;
  if (isObservedFixedHoliday(year, month, day, 12, 25, true)) return true;
  return false;
}

function isNyseEarlyClose(year, month, day, dow) {
  if (dow < 1 || dow > 5) return false;
  if (month === 11 && day === thanksgivingDayOfMonth(year) + 1) return true;
  if (month === 12 && day === 24 && dow !== 5) return true;
  if (month === 7 && day === 3 && dow !== 5) return true;
  return false;
}

function isNextCalendarDayNyseFullHoliday(year, month, day) {
  const nextUtc = new Date(Date.UTC(year, month - 1, day + 1));
  return isNyseFullHoliday(
    nextUtc.getUTCFullYear(),
    nextUtc.getUTCMonth() + 1,
    nextUtc.getUTCDate(),
    nextUtc.getUTCDay(),
  );
}

export function tradingSessionGroupForUnder(under, explicitSessionGroup) {
  if (explicitSessionGroup === 'us_equity' || explicitSessionGroup === 'rwa_24x5' || explicitSessionGroup === '24x7') {
    return explicitSessionGroup;
  }
  const sym = String(under || '').trim().toUpperCase();
  if (!sym || sym === 'MEME' || sym === 'XAU') return '24x7';
  if (US_EQUITY_UNDERS.has(sym)) return 'us_equity';
  if (RWA_24X5_UNDERS.has(sym)) return 'rwa_24x5';
  return '24x7';
}

export function isTradingSessionOpen(sessionGroup, nowMs = Date.now()) {
  if (!sessionGroup || sessionGroup === '24x7') return true;
  const { year, month, day, dow, minutesOfDay } = easternCalendarParts(nowMs);
  if (sessionGroup === 'us_equity') {
    if (dow === 6) return false;
    if (dow === 0) {
      return minutesOfDay >= 21 * 60 && !isNextCalendarDayNyseFullHoliday(year, month, day);
    }
    if (dow === 5) {
      if (isNyseFullHoliday(year, month, day, dow)) return false;
      const closeMin = isNyseEarlyClose(year, month, day, dow) ? 17 * 60 : 20 * 60;
      return minutesOfDay < closeMin;
    }
    if (minutesOfDay < 20 * 60) {
      if (isNyseFullHoliday(year, month, day, dow)) return false;
      const closeMin = isNyseEarlyClose(year, month, day, dow) ? 17 * 60 : 20 * 60;
      return minutesOfDay < closeMin;
    }
    if (minutesOfDay < 21 * 60) return false;
    return !isNextCalendarDayNyseFullHoliday(year, month, day);
  }
  if (dow === 6) return false;
  if (dow === 0 && minutesOfDay < 17 * 60) return false;
  if (dow === 5 && minutesOfDay >= 17 * 60) return false;
  if (month === 1 && day === 1) return false;
  if (month === 12 && day === 25) return false;
  const gf = goodFridayMonthDay(year);
  if (month === gf.month && day === gf.day) return false;
  return true;
}

function formatDurationMinutes(totalMinutes) {
  const mins = Math.max(1, Math.round(totalMinutes));
  const d = Math.floor(mins / 1440);
  const h = Math.floor((mins % 1440) / 60);
  const m = mins % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

export function computeMarketSessionStatus(under, nowMs = Date.now(), explicitSessionGroup) {
  const group = tradingSessionGroupForUnder(under, explicitSessionGroup);
  if (group === '24x7') {
    return {
      group,
      is24x7: true,
      open: true,
      shortTag: '24x7 Open',
      detailLabel: '24/7 continuous trading',
    };
  }
  const open = isTradingSessionOpen(group, nowMs);
  const stepCoarseMs = 30 * 60 * 1000;
  const maxLookaheadMs = 6 * 24 * 60 * 60 * 1000;
  let flipMs = null;
  let prev = nowMs;
  for (let probe = nowMs + stepCoarseMs; probe <= nowMs + maxLookaheadMs; probe += stepCoarseMs) {
    if (isTradingSessionOpen(group, probe) !== open) {
      let lo = prev;
      let hi = probe;
      while (hi - lo > 60_000) {
        const mid = Math.floor((lo + hi) / 2);
        if (isTradingSessionOpen(group, mid) === open) lo = mid;
        else hi = mid;
      }
      flipMs = hi;
      break;
    }
    prev = probe;
  }
  const remText = flipMs ? formatDurationMinutes((flipMs - nowMs) / 60_000) : '';
  const groupName = group === 'us_equity' ? 'US Equity 23x5' : '24x5 Session';
  const sessionNote = group === 'us_equity' ? ' (daily 20:00-21:00 ET maintenance break)' : '';
  if (open) {
    return {
      group,
      is24x7: false,
      open: true,
      shortTag: `${groupName} · Open`,
      detailLabel: remText ? `${groupName}${sessionNote} open · closes in ${remText}` : `${groupName}${sessionNote} open`,
    };
  }
  return {
    group,
    is24x7: false,
    open: false,
    shortTag: `Closed${remText ? ` · opens in ${remText}` : ''}`,
    detailLabel: `${groupName}${sessionNote} closed${remText ? ` · opens in ${remText}` : ''} (market orders paused; limit orders available)`,
  };
}

// ---------------- Market Indexing & Multi-Category Discovery ----------------

function topMemeProjects(markets) {
  const primaryByProject = new Map();
  for (const market of markets) {
    const independent = !market.coinMargined && !market.primaryMarket && market.policyVersion === 0;
    if (market.official || independent) continue;

    const key = market.token && market.token !== ZERO_ADDRESS
      ? market.token
      : `${market.creatorId}:${market.sym}`;
    const primary = primaryByProject.get(key);
    const priority = primary && (
      Number(market.coinMargined) - Number(primary.coinMargined) ||
      Number(Boolean(market.primaryMarket)) - Number(Boolean(primary.primaryMarket)) ||
      primary.poolUsd - market.poolUsd ||
      primary.volumeUsd - market.volumeUsd
    );
    if (!primary || priority < 0) primaryByProject.set(key, market);
  }
  return [...primaryByProject.values()]
    .sort((a, b) => b.marketCapUsd - a.marketCapUsd)
    .slice(0, MAX_QUICK_MEMES);
}

export function indexMarkets(markets = []) {
  const byAddress = {};
  const bySymbol = {};
  const byUnder = {};
  const deepestByUnder = {};
  const list = [];

  for (const raw of markets) {
    if (!raw || raw.delisted) continue;
    const coinMargined = Boolean(raw.coinMargined || raw.under === 'MEME');
    if (coinMargined) continue;
    const pool = Number(raw.pool || 0);
    const vol24h = Number(raw.vol24h || 0);
    const quoteUsdRate = Number(raw.quoteUsdRate);
    const usdRate = Number.isFinite(quoteUsdRate) && quoteUsdRate > 0 ? quoteUsdRate : 1;
    const cap = Number(raw.tokenPrice || 0) * Number(raw.tokenSupply || 0) * usdRate;
    const under = String(raw.under || '').trim().toUpperCase();
    const sessionGroup = tradingSessionGroupForUnder(under, raw.sessionGroup);

    const item = {
      slug: String(raw.slug || '').trim(),
      sym: String(raw.sym || '').trim().toUpperCase(),
      name: String(raw.name || raw.sym || ''),
      under,
      sessionGroup,
      coinMargined,
      official: Boolean(raw.official),
      creatorId: String(raw.creatorId || '').toLowerCase(),
      primaryMarket: raw.primaryMarket ? String(raw.primaryMarket).toLowerCase() : '',
      policyVersion: raw.policyVersion ?? null,
      address: raw.address ? String(raw.address).toLowerCase() : '',
      token: raw.token ? String(raw.token).toLowerCase() : '',
      maxLev: Number(raw.maxLev || 50),
      lpApr: Number(raw.lpApr || 0),
      pool,
      poolUsd: coinMargined ? pool * usdRate : pool,
      marketCapUsd: Number.isFinite(cap) && cap > 0 ? cap : 0,
      vol24h,
      volumeUsd: coinMargined ? vol24h * usdRate : vol24h,
      longPct: Number(raw.longPct ?? 50),
      fundingHourly: Number(raw.fundingHourly || 0),
    };
    if (!item.slug || !item.sym) continue;
    list.push(item);

    if (under && under !== 'MEME' && !item.coinMargined) {
      if (!byUnder[under] || item.poolUsd > byUnder[under].poolUsd) {
        byUnder[under] = item;
      }
    }

    if (PINNED_UNDERS.includes(item.under) && !item.coinMargined && item.poolUsd >= MIN_QUICK_MARKET_POOL_USD) {
      const current = deepestByUnder[item.under];
      if (!current || item.poolUsd > current.poolUsd) deepestByUnder[item.under] = item;
    }

    if (item.token && item.token !== ZERO_ADDRESS) {
      if (!byAddress[item.token] || item.pool > byAddress[item.token].pool) {
        byAddress[item.token] = item;
      }
    }
    if (item.address && item.address !== ZERO_ADDRESS) {
      if (!byAddress[item.address] || item.pool > byAddress[item.address].pool) {
        byAddress[item.address] = item;
      }
    }
    if (!bySymbol[item.sym] || item.pool > bySymbol[item.sym].pool) {
      bySymbol[item.sym] = item;
    }
  }

  const memeProjects = topMemeProjects(list);
  list.sort((a, b) => b.vol24h - a.vol24h || b.pool - a.pool);
  const officialMarkets = list.filter((market) => market.official && market.poolUsd >= MIN_QUICK_MARKET_POOL_USD);

  const rwaMarkets = Object.values(byUnder)
    .filter((m) => m.under === 'XAU' || m.sessionGroup !== '24x7')
    .sort((a, b) => b.poolUsd - a.poolUsd || b.vol24h - a.vol24h);

  return {
    byAddress,
    bySymbol,
    byUnder,
    deepestByUnder,
    topMarkets: list.slice(0, 20),
    quickTradeMarkets: [...officialMarkets, ...memeProjects],
    rwaMarkets,
    memeMarkets: memeProjects,
  };
}

export function extractRadarTokensFromText(input) {
  const text = String(input || '');
  const addresses = new Set();
  const symbols = new Set();

  const addrRegex = /(?<![0-9a-fA-F])(0x[0-9a-fA-F]{40})(?![0-9a-fA-F])/g;
  for (const m of text.matchAll(addrRegex)) {
    const lower = m[1].toLowerCase();
    if (lower !== ZERO_ADDRESS) addresses.add(lower);
  }

  const symRegex = /(?:^|[^A-Za-z0-9_])\$([A-Za-z][A-Za-z0-9]{1,11})\b/g;
  for (const m of text.matchAll(symRegex)) {
    symbols.add(m[1].toUpperCase());
  }

  return {
    addresses: [...addresses],
    symbols: [...symbols],
  };
}

const YAHOO_FUTURES_MAP = {
  'GC=F': 'XAU',
  'PL=F': 'XPT',
  'PA=F': 'XPD',
  'HG=F': 'XCU',
  'EURUSD=X': 'EUR',
  'GBPUSD=X': 'GBP',
  'AUDUSD=X': 'AUD',
  'NZDUSD=X': 'NZD',
};

function normalizeChartTicker(rawTicker) {
  if (!rawTicker) return null;
  let sym = decodeURIComponent(String(rawTicker)).trim().toUpperCase();
  if (YAHOO_FUTURES_MAP[sym]) return YAHOO_FUTURES_MAP[sym];
  if (sym.includes(':')) sym = sym.split(':').pop();
  if (sym.includes('-')) {
    const parts = sym.split('-');
    // TradingView `/symbols/BINANCE-SOLUSDT/` vs Yahoo `BTC-USD`
    if (['BINANCE', 'BYBIT', 'OKX', 'COINBASE', 'PYTH', 'OANDA', 'FX', 'TVC'].includes(parts[0])) {
      sym = parts.slice(1).join('-');
    } else if (parts[parts.length - 1] === 'USD' || parts[parts.length - 1] === 'USDT') {
      sym = parts[0];
    }
  }
  sym = sym.replace(/\.P$|\.PERP$|PERP$/i, '');
  if (sym.length > 3 && (sym.endsWith('USDT') || sym.endsWith('USDC') || sym.endsWith('BUSD'))) {
    sym = sym.slice(0, -4);
  } else if (sym.length > 3 && sym.endsWith('USD')) {
    sym = sym.slice(0, -3);
  }
  if (sym === '1000PEPE') sym = 'KPEPE';
  if (sym === 'GOLD') sym = 'XAU';
  return /^[A-Z0-9]{2,12}$/.test(sym) ? sym : null;
}

/**
 * Extracts target token `0x...` address or underlying ticker from chart / DEX pages:
 * - PancakeSwap (`?outputCurrency=0x...&inputCurrency=0x...`, skipping WBNB/USDC/USDT base legs)
 * - TradingView (`/symbols/BINANCE-SOLUSDT/`, `/chart/?symbol=OANDA%3AXAUUSD`)
 * - Yahoo Finance (`/quote/GC=F/`, `/quote/BTC-USD/`)
 * - Generic URLs containing `0x...` contract addresses (DexScreener, GMGN, BscScan)
 */
export function extractChartPageCandidate(urlStr) {
  if (typeof urlStr !== 'string' || !urlStr) return null;
  try {
    const u = new URL(urlStr);
    const host = u.hostname.toLowerCase();

    if (host === 'pancakeswap.finance' || host.endsWith('.pancakeswap.finance')) {
      const candidates = [
        u.searchParams.get('outputCurrency'),
        u.searchParams.get('inputCurrency'),
        ...[...urlStr.matchAll(/(?<![0-9a-fA-F])(0x[0-9a-fA-F]{40})(?![0-9a-fA-F])/g)].map((m) => m[1]),
      ].filter(Boolean);
      for (const c of candidates) {
        if (/^0x[0-9a-fA-F]{40}$/.test(c)) {
          const lower = c.toLowerCase();
          if (lower !== ZERO_ADDRESS && !BSC_QUOTE_BASES.has(lower)) return c;
        }
      }
      return null;
    }

    if (host === 'tradingview.com' || host.endsWith('.tradingview.com')) {
      const qSym = u.searchParams.get('symbol');
      if (qSym) {
        const norm = normalizeChartTicker(qSym);
        if (norm) return `$${norm}`;
      }
      const m = /\/symbols\/([^/?#]+)/i.exec(u.pathname);
      if (m) {
        const norm = normalizeChartTicker(m[1]);
        if (norm) return `$${norm}`;
      }
      return null;
    }

    if (host === 'finance.yahoo.com') {
      const m = /\/quote\/([^/?#]+)/i.exec(u.pathname);
      if (m) {
        const norm = normalizeChartTicker(m[1]);
        if (norm) return `$${norm}`;
      }
      return null;
    }

    const urlMatches = [...urlStr.matchAll(/(?<![0-9a-fA-F])(0x[0-9a-fA-F]{40})(?![0-9a-fA-F])/g)];
    if (urlMatches.length > 0) return urlMatches[0][1];
    return null;
  } catch {
    return null;
  }
}

export function tradePathForMarket(market) {
  return `/trade/${encodeURIComponent(market.slug)}`;
}

export function pinnedTradeMarkets(index) {
  return PINNED_UNDERS.map((under) => ({ ...index?.deepestByUnder?.[under], sym: under, under }));
}

export function popupTradeMarkets(index) {
  const additional = (index?.quickTradeMarkets ?? []).filter((market) =>
    !market.official || !PINNED_UNDERS.includes(market.under),
  );
  return [...pinnedTradeMarkets(index), ...additional];
}

export function matchTokenToMarket(candidate, marketIndex) {
  if (!candidate || !marketIndex) return null;
  const clean = String(candidate).trim();
  if (/^0x[0-9a-fA-F]{40}$/.test(clean)) {
    const lower = clean.toLowerCase();
    if (lower === ZERO_ADDRESS) return null;
    const hit = marketIndex.byAddress?.[lower];
    if (hit) {
      return {
        matched: true,
        kind: 'address',
        market: hit,
        path: tradePathForMarket(hit),
      };
    }
    return {
      matched: false,
      kind: 'address',
      tokenAddress: clean,
      path: `/create/import?token=${clean}`,
    };
  }

  const sym = clean.replace(/^\$/, '').toUpperCase();
  const hit = marketIndex.bySymbol?.[sym] || marketIndex.byUnder?.[sym];
  if (hit) {
    return {
      matched: true,
      kind: 'symbol',
      market: hit,
      path: tradePathForMarket(hit),
    };
  }
  return null;
}

/**
 * Matches a page's token / market against the user's live coin-days weight & unvested LossMining rewards
 * to surface an inline Anti-Sell Guardrail before an accidental spot sell/transfer resets coin-days or slashes 50%.
 */
export function matchIncentiveGuardrail(matchResult, incentiveHoldings = []) {
  if (!matchResult || !Array.isArray(incentiveHoldings) || incentiveHoldings.length === 0) return null;
  const targetToken = (
    matchResult.market?.token ||
    matchResult.tokenAddress ||
    ''
  ).toLowerCase();
  const targetSym = (matchResult.market?.sym || '').toUpperCase();
  const targetSlug = (matchResult.market?.slug || '').toLowerCase();

  for (const h of incentiveHoldings) {
    if (!h) continue;
    const hToken = String(h.token || '').toLowerCase();
    const hSym = String(h.sym || h.symbol || '').toUpperCase();
    const hSlug = String(h.slug || '').toLowerCase();

    const sameToken = targetToken && targetToken !== ZERO_ADDRESS && hToken === targetToken;
    const sameMarket = !targetToken && ((targetSlug && hSlug === targetSlug) || (targetSym && hSym === targetSym));
    if (!sameToken && !sameMarket) continue;

    const mult = Number(h.coinDaysMultiplier || 0);
    const unvested = Number(h.unvestedMiningTokens || 0);
    if (mult <= 0 && unvested <= 0) continue;

    const parts = [];
    if (mult > 0) parts.push(`${mult.toFixed(2)}x coin-days dividend weight`);
    if (unvested > 0) {
      const fmtTok = unvested >= 1000 ? `${(unvested / 1000).toFixed(1)}K` : unvested.toFixed(unvested >= 10 ? 1 : 2);
      parts.push(`${fmtTok} $${hSym || 'token'} unvested LossMining`);
    }
    return {
      triggered: true,
      sym: hSym || targetSym || 'TOKEN',
      token: hToken,
      coinDaysMultiplier: mult,
      unvestedMiningTokens: unvested,
      warningText: `⚠️ Anti-Sell Guard: You hold ${parts.join(' + ')}. Selling or transferring spot resets 100% of coin-days and slashes 50% of unvested LossMining rewards!`,
    };
  }
  return null;
}

export function buildReferralShareUrl(siteUrl, targetPath, walletAddress) {
  const resolved = resolveSafeSidepanelUrl(targetPath, siteUrl);
  if (!resolved) return null;
  const u = new URL(resolved);
  const cleanWallet = String(walletAddress || '').trim().toLowerCase();
  if (/^0x[0-9a-f]{40}$/.test(cleanWallet) && cleanWallet !== ZERO_ADDRESS) {
    u.searchParams.set('ref', cleanWallet);
  }
  return u.href;
}

export function buildReferralShareText({ market, siteUrl, walletAddress }) {
  const path = market ? tradePathForMarket(market) : '/markets';
  const url = buildReferralShareUrl(siteUrl, path, walletAddress) || 'https://ours.meme';
  if (!market?.sym) return `⚡ Trade 0-Gas perpetuals on OURS: ${url}`;
  const lev = market.maxLev || 50;
  const apr = Number(market.lpApr || 0) > 0 ? ` · OLP APR ${Number(market.lpApr).toFixed(1)}%` : '';
  return `⚡ Trade $${market.sym} up to ${lev}x on OURS (0-Gas ~250ms fills${apr}): ${url}`;
}

export function computePositionHealth(pos, markOverride) {
  const side = pos.side === 'short' ? 'short' : 'long';
  const sizeUsd = Number(pos.size ?? pos.sizeUsd ?? 0);
  const collateral = Number(pos.collateral ?? pos.collateralUsd ?? 0);
  const entry = Number(pos.entry ?? pos.entryPrice ?? 0);
  const liq = Number(pos.liq ?? pos.liquidationPrice ?? 0);
  const mark = Number(markOverride ?? pos.markPrice ?? pos.mark ?? 0);

  const reportedPnl = Number(pos.pnl ?? pos.pnlUsd ?? pos.unrealizedPnl ?? NaN);
  let uPnlUsd = Number.isFinite(reportedPnl) ? reportedPnl : null;

  if (uPnlUsd === null && entry > 0 && mark > 0 && sizeUsd > 0) {
    const ratio = side === 'long' ? (mark - entry) / entry : (entry - mark) / entry;
    uPnlUsd = sizeUsd * ratio;
  }

  const roePct = collateral > 0 && uPnlUsd !== null ? (uPnlUsd / collateral) * 100 : null;
  let liqBufferPct = null;
  if (liq > 0 && mark > 0) {
    const rawDist = side === 'long' ? ((mark - liq) / mark) * 100 : ((liq - mark) / mark) * 100;
    liqBufferPct = Math.max(0, rawDist);
  }

  return {
    key: `${pos.marketId || pos.market || pos.slug || 'mkt'}:${side}`,
    marketId: String(pos.marketId || pos.market || ''),
    marketLabel: String(pos.sym || pos.marketSymbol || pos.slug || pos.marketId || 'PERP'),
    slug: String(pos.slug || pos.marketSymbol || pos.sym || 'BTC'),
    coinMargined: Boolean(pos.coinMargined),
    side,
    sizeUsd,
    collateral,
    entry,
    mark,
    liq,
    uPnlUsd,
    roePct,
    liqBufferPct,
    danger: liqBufferPct !== null && liqBufferPct <= 5,
  };
}

export function formatActionBadge(positions = []) {
  if (!Array.isArray(positions) || positions.length === 0) {
    return { text: '', color: '#FFD21F' };
  }
  const hasDanger = positions.some((p) => p.danger);
  if (hasDanger) {
    return { text: 'LIQ!', color: '#EF4444' };
  }
  if (positions.some((p) => p.uPnlUsd === null || (p.liq > 0 && p.liqBufferPct === null))) {
    return { text: '!', color: '#B45309' };
  }
  const net = positions.reduce((s, p) => s + (Number(p.uPnlUsd) || 0), 0);
  const abs = Math.abs(net);
  const sign = net >= 0 ? '+' : '-';
  const compact = abs >= 1000 ? `${(abs / 1000).toFixed(1)}k` : String(Math.round(abs));
  return {
    text: `${sign}${compact}`.slice(0, 4),
    color: net >= 0 ? '#10B981' : '#EF4444',
  };
}
