/**
 * OURS Chrome MV3 Service Worker (`src/background.js`)
 * - Caches OURS market index (`/v1/markets` + `?under=MEME`) for X/DexScreener/GMGN/BscScan/TradingView/Yahoo/PancakeSwap.
 * - Polls wallet positions, SequencerVault USDC margin, claimable dividends/mining/funding, and live coin-days /
 *   LossMining holdings every 60s via `apiKey` OR synced web `jwtToken`.
 * - Updates toolbar badge with net uPnL or `LIQ!` warning, and dispatches interactive Chrome notifications with
 *   1-click `0-Gas Close All` and `Top Up $50 from Vault` rescue buttons when liquidation buffer <= 5%.
 * - Executes non-custodial ~250ms 0-Gas `TradingSession` orders (`open`, `close`, `add_margin`, `cancel_orders`)
 *   exclusively from trusted extension contexts (`TRUSTED_CONTEXTS`).
 * - Registers universal right-click selection lookup (`contextMenus`) & `Alt+O` Side Panel toggle.
 */
import {
  ENVIRONMENTS,
  ZERO_ADDRESS,
  computePositionHealth,
  extractRadarTokensFromText,
  formatActionBadge,
  indexMarkets,
  inferRadarTrafficChannel,
  isAllowedExtensionUrl,
  isLocalDevUrl,
  matchTokenToMarket,
  resolveEnvironment,
  resolveSafeSidepanelUrl,
  sanitizeAllowedExtensionUrl,
} from './lib/radar-core.mjs';
import {
  buildAuthHeaders,
  buildExtensionPairUrl,
  createPendingExtensionPair,
  decodePairingToken,
  executeExtensionSessionAction,
  normalizeGuardrails,
  redactTradingSession,
  validateAndActivatePairedSession,
} from './lib/session-executor.mjs';

const MARKET_CACHE_TTL_MS = 45_000;
const CONTEXT_MENU_ID = 'ours-radar-selection';
let memoryMarketCache = { at: 0, envKey: '', index: null };
const alertedDangerKeys = new Set();
let walletPollId = 0;

function restrictStorageToTrustedContexts() {
  try {
    const maybePromise = chrome.storage?.local?.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' });
    maybePromise?.catch?.(() => {});
  } catch {
    // ignore in test / older runtimes
  }
}

restrictStorageToTrustedContexts();

function registerContextMenus() {
  if (!chrome.contextMenus?.create) return;
  try {
    chrome.contextMenus.removeAll(() => {
      void chrome.runtime.lastError;
      chrome.contextMenus.create(
        {
          id: CONTEXT_MENU_ID,
          title: '⚡ Open "%s" in OURS Side Panel',
          contexts: ['selection'],
        },
        () => {
          void chrome.runtime.lastError;
        },
      );
    });
  } catch {
    // ignore if contextMenus unavailable
  }
}

async function getSettings() {
  const stored = await chrome.storage.local.get([
    'envId',
    'walletAddress',
    'apiKey',
    'jwtToken',
    'customSiteUrl',
    'customApiBase',
    'allowLocalDev',
    'radarEnabled',
    'tradingSession',
    'pinnedContractsByChain',
  ]);
  const rawEnvId = String(stored.envId || 'mainnet');
  const allowLocal = Boolean(rawEnvId === 'localDev' && stored.allowLocalDev === true);
  const env = resolveEnvironment(
    rawEnvId,
    stored.customSiteUrl || '',
    stored.customApiBase || '',
    { allowLocal },
  );
  const sessionSummary = redactTradingSession(stored.tradingSession);
  const walletFromSession = sessionSummary.paired ? sessionSummary.account : '';
  const walletAddress = String(stored.walletAddress || walletFromSession || '').trim().toLowerCase();
  const apiKey = String(stored.apiKey || stored.tradingSession?.apiKey || '').trim();
  const jwtToken = String(stored.jwtToken || '').trim();
  // Only trust hardcoded KNOWN_PINNED_CONTRACTS; never read externally pushed pinnedContracts from chrome.storage.local
  const pinnedContracts = {};
  return {
    env,
    envId: rawEnvId,
    allowLocal,
    walletAddress,
    apiKey,
    jwtToken,
    auth: { apiKey, jwtToken },
    hasAuth: Boolean(apiKey || jwtToken),
    radarEnabled: stored.radarEnabled !== false,
    tradingSession: stored.tradingSession || null,
    pinnedContracts,
    sessionSummary,
  };
}

function hasNonLocalBoundCredentials(stored, settings) {
  const effectiveEnvId = String(stored?.envId || settings?.envId || settings?.env?.id || 'mainnet');
  const curSiteIsLocal = Boolean(
    effectiveEnvId === 'localDev' &&
      stored?.allowLocalDev === true &&
      isLocalDevUrl(stored?.customSiteUrl),
  );
  if (curSiteIsLocal) return false;
  return Boolean(
    settings?.walletAddress ||
      stored?.walletAddress ||
      stored?.apiKey ||
      stored?.jwtToken ||
      stored?.tradingSession,
  );
}

async function syncTradingSessionSummary(session) {
  const summary = redactTradingSession(session);
  await chrome.storage.local.set({ tradingSessionSummary: summary });
  return summary;
}

async function fetchJson(url, init = {}, timeoutMs = 10_000) {
  const res = await fetch(url, {
    ...init,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = await res.json();
  if (!res.ok || (typeof json?.code === 'number' && json.code !== 0)) {
    throw new Error(json?.msg || json?.message || `HTTP ${res.status}`);
  }
  return json.data !== undefined ? json.data : json;
}

async function ensureMarketIndex(force = false) {
  const { env } = await getSettings();
  const envKey = env.apiBase;
  if (!force && memoryMarketCache.index && memoryMarketCache.envKey === envKey && Date.now() - memoryMarketCache.at < MARKET_CACHE_TTL_MS) {
    return { index: memoryMarketCache.index, siteUrl: env.siteUrl };
  }

  try {
    const usdcMarkets = await fetchJson(`${env.apiBase}/v1/markets`).catch(() => []);
    const filtered = (Array.isArray(usdcMarkets) ? usdcMarkets : []).filter(
      (m) => m && !m.coinMargined && String(m.under || '').toUpperCase() !== 'MEME',
    );
    const index = indexMarkets(filtered);
    memoryMarketCache = { at: Date.now(), envKey, index };
    await chrome.storage.local.set({ cachedMarketIndex: index, cachedMarketAt: Date.now() });
    return { index, siteUrl: env.siteUrl };
  } catch {
    const fallback = await chrome.storage.local.get(['cachedMarketIndex']);
    return {
      index: fallback.cachedMarketIndex || indexMarkets([]),
      siteUrl: env.siteUrl,
    };
  }
}

async function loadPositionMarket(apiBase, marketId) {
  const market = await fetchJson(`${apiBase}/v1/markets/${encodeURIComponent(marketId)}`);
  if (market?.under === 'MEME') return { market, mark: market.tokenPrice };
  if (!market?.under) return { market };
  const quote = await fetchJson(`${apiBase}/v1/prices/${encodeURIComponent(market.under)}`).catch(() => null);
  return { market, mark: quote?.mid };
}

async function deriveFallbackIncentives(apiBase, walletAddress, authHeaders, marketIndex) {
  try {
    const rewards = await fetchJson(`${apiBase}/agent/tools/get_account_rewards`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ account: walletAddress, limit: 50 }),
    });
    const nowSec = Math.floor(Date.now() / 1000);
    const byMarket = new Map();
    for (const row of rewards?.subsidy || []) {
      if (row.type !== 'reward' || !row.tokens || Number(row.tokens) <= 0) continue;
      if (row.unlockAt && Number(row.unlockAt) <= nowSec) continue;
      const key = String(row.slug || row.market || '').toLowerCase();
      if (!key) continue;
      const mkt = marketIndex?.byAddress?.[String(row.market || '').toLowerCase()] || null;
      const prev = byMarket.get(key) || {
        token: mkt?.token || '',
        slug: row.slug || mkt?.slug || '',
        sym: row.symbol || mkt?.sym || '',
        coinDaysMultiplier: 0,
        unvestedMiningTokens: 0,
      };
      prev.unvestedMiningTokens += Number(row.tokens);
      byMarket.set(key, prev);
    }
    return [...byMarket.values()];
  } catch {
    return [];
  }
}

async function loadAccountBundle(apiBase, walletAddress, auth, marketIndex) {
  const authHeaders = buildAuthHeaders(auth);
  const account = await fetchJson(`${apiBase}/agent/tools/get_account`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders },
    body: JSON.stringify({ account: walletAddress }),
  });
  if (!Array.isArray(account?.positions)) throw new Error('Invalid positions response');

  const marketIds = [...new Set(account.positions.map((position) => position.marketId.toLowerCase()))];
  const markets = new Map(await Promise.all(marketIds.map(async (marketId) => [
    marketId,
    await loadPositionMarket(apiBase, marketId).catch(() => ({})),
  ])));
  const positions = account.positions.map((position) => {
    const marketId = position.marketId.toLowerCase();
    const { market, mark } = markets.get(marketId);
    return computePositionHealth({
      ...position,
      marketId,
      sym: market?.sym,
      slug: market?.slug || marketId,
      coinMargined: market?.coinMargined || market?.under === 'MEME',
    }, mark);
  });

  const incentiveHoldings = Array.isArray(account.incentiveHoldings)
    ? account.incentiveHoldings
    : await deriveFallbackIncentives(apiBase, walletAddress, authHeaders, marketIndex);

  return {
    positions,
    orders: Array.isArray(account.orders) ? account.orders : [],
    claimables: account.claimables || null,
    incentiveHoldings,
  };
}

async function publishWalletSnapshot(pollId, snapshot, badge) {
  if (pollId !== walletPollId) return;
  await Promise.all([
    chrome.storage.local.set({ walletSnapshot: snapshot }),
    chrome.action.setBadgeText({ text: badge.text }),
    badge.text && chrome.action.setBadgeBackgroundColor({ color: badge.color }),
  ]);
}

async function saveDangerNotificationTarget(notifId, target) {
  const stored = await chrome.storage.local.get(['dangerNotifTargets']);
  const map = stored.dangerNotifTargets && typeof stored.dangerNotifTargets === 'object' ? stored.dangerNotifTargets : {};
  map[notifId] = { ...target, createdAt: Date.now() };
  const entries = Object.entries(map)
    .sort((a, b) => Number(b[1]?.createdAt || 0) - Number(a[1]?.createdAt || 0))
    .slice(0, 20);
  await chrome.storage.local.set({ dangerNotifTargets: Object.fromEntries(entries) });
}

async function pollWalletSnapshot() {
  const pollId = ++walletPollId;
  const settings = await getSettings();
  const { env, walletAddress, hasAuth, auth, tradingSession } = settings;
  await syncTradingSessionSummary(tradingSession);

  if (!/^0x[0-9a-f]{40}$/.test(walletAddress)) {
    if (pollId === walletPollId) alertedDangerKeys.clear();
    await publishWalletSnapshot(pollId, null, { text: '' });
    return;
  }

  const { index: marketIndex } = await ensureMarketIndex(false);
  const [seqStatus, sessionInfo, bundleResult] = await Promise.all([
    fetchJson(`${env.apiBase}/v1/sequencer/status`).catch(() => null),
    fetchJson(`${env.apiBase}/v1/sequencer/session?account=${walletAddress}`).catch(() => null),
    hasAuth
      ? loadAccountBundle(env.apiBase, walletAddress, auth, marketIndex).then(
          (bundle) => bundle,
          () => ({ positionsError: 'Position monitor unavailable; re-sync wallet on web or check API Key' }),
        )
      : { positionsError: 'Click "1-Click Connect & Pair 0-Gas" or sync your wallet on ours.meme/agent to enable position monitoring' },
  ]);

  const feeToken = seqStatus?.params?.serviceFeeToken;
  const margin = feeToken
    ? await fetchJson(`${env.apiBase}/v1/sequencer/margin?account=${walletAddress}&token=${feeToken.toLowerCase()}`).catch(() => null)
    : null;

  if (pollId !== walletPollId) return;
  const { positions, orders, claimables, incentiveHoldings, positionsError } = bundleResult;
  const badge = positions ? formatActionBadge(positions) : { text: hasAuth ? '!' : '', color: '#B45309' };

  const monitoredPositions = new Set();
  for (const hp of positions || []) {
    const key = `${env.apiBase}:${walletAddress}:${hp.key}`;
    if (hp.danger || hp.liqBufferPct === null) monitoredPositions.add(key);
    if (hp.danger && !alertedDangerKeys.has(key)) {
      alertedDangerKeys.add(key);
      const notifId = `ours-liq-${hp.key}-${Date.now()}`;
      await saveDangerNotificationTarget(notifId, {
        marketId: hp.marketId || hp.slug,
        slug: hp.slug,
        marketLabel: hp.marketLabel,
        side: hp.side,
        coinMargined: hp.coinMargined,
        path: hp.coinMargined ? `/coin/${encodeURIComponent(hp.slug)}` : `/trade/${encodeURIComponent(hp.slug)}`,
      });
      chrome.notifications.create(notifId, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon128.png'),
        title: `⚠️ OURS Liquidation Alert: ${hp.marketLabel} (${hp.side.toUpperCase()})`,
        message: `Only ${hp.liqBufferPct?.toFixed(2)}% from liquidation! Mark $${hp.mark} / Liq $${hp.liq}`,
        priority: 2,
        buttons: hp.coinMargined
          ? [{ title: '⚡ Open Trade Window to Rescue' }]
          : [{ title: '⚡ 0-Gas Close All' }, { title: '🛡️ Top Up $50 from Vault' }],
      });
    }
  }
  if (positions) {
    for (const key of alertedDangerKeys) {
      if (!monitoredPositions.has(key)) alertedDangerKeys.delete(key);
    }
  }

  const snapshot = {
    updatedAt: Date.now(),
    envId: env.id,
    chainId: env.chainId,
    walletAddress,
    sequencerEnabled: Boolean(seqStatus?.enabled && seqStatus?.leader),
    vaultAvailableRaw: margin?.available ?? null,
    sessionEnabled: sessionInfo ? Boolean(sessionInfo.enabled) : null,
    positions: positions || [],
    orders: orders || [],
    claimables: claimables || null,
    incentiveHoldings: incentiveHoldings || [],
    positionsError: positionsError ?? null,
  };
  await publishWalletSnapshot(pollId, snapshot, badge);
}

async function openTargetInSidePanel(targetPath, tabHint = {}) {
  const { env, allowLocal } = await getSettings();
  let pathWithCh = targetPath;
  const srcChannel = inferRadarTrafficChannel(tabHint.sourceUrl || '');
  if (srcChannel && typeof targetPath === 'string' && targetPath.startsWith('/') && !/[?&](?:ch|channel|src)=/.test(targetPath)) {
    pathWithCh = `${targetPath}${targetPath.includes('?') ? '&' : '?'}ch=${encodeURIComponent(srcChannel)}`;
  }
  const fullUrl = resolveSafeSidepanelUrl(pathWithCh, env.siteUrl, { allowLocal });
  if (!fullUrl) return { ok: false, error: 'Blocked unsafe target URL' };
  await chrome.storage.local.set({
    sidepanelTargetUrl: fullUrl,
    sidepanelUpdatedAt: Date.now(),
    ...(srcChannel ? { lastRadarTrafficChannel: srcChannel, lastRadarTrafficAt: Date.now() } : {}),
  });

  const tabId = tabHint.tabId;
  const windowId = tabHint.windowId;
  try {
    if (chrome.sidePanel?.open && (tabId || windowId)) {
      await chrome.sidePanel.open(tabId ? { tabId } : { windowId });
      return { ok: true, mode: 'sidepanel', url: fullUrl };
    }
  } catch {
    // Fallback to new tab when user gesture constraints block sidePanel.open
  }
  await chrome.tabs.create({ url: fullUrl });
  return { ok: true, mode: 'tab', url: fullUrl };
}

chrome.runtime.onInstalled.addListener(() => {
  restrictStorageToTrustedContexts();
  registerContextMenus();
  chrome.alarms.create('ours-wallet-poll', { periodInMinutes: 1 });
  chrome.alarms.create('ours-market-refresh', { periodInMinutes: 1 });
  if (chrome.sidePanel?.setPanelBehavior) {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});
  }
  void ensureMarketIndex(true);
  void pollWalletSnapshot();
});

chrome.runtime.onStartup?.addListener?.(() => {
  restrictStorageToTrustedContexts();
  registerContextMenus();
  void ensureMarketIndex(true);
  void pollWalletSnapshot();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'ours-market-refresh') void ensureMarketIndex(true);
  if (alarm.name === 'ours-wallet-poll') void pollWalletSnapshot();
});

// Notification rescue action buttons (`⚡ 0-Gas Close All` / `🛡️ Top Up $50 from Vault`)
chrome.notifications?.onButtonClicked?.addListener((notifId, buttonIndex) => {
  if (!notifId.startsWith('ours-liq-')) return;
  void (async () => {
    const stored = await chrome.storage.local.get(['dangerNotifTargets']);
    const target = stored.dangerNotifTargets?.[notifId];
    if (!target) return;

    const settings = await getSettings();
    if (!settings.sessionSummary?.active || target.coinMargined) {
      const url = `${settings.env.siteUrl}${target.path}`;
      if (chrome.windows?.create) {
        await chrome.windows.create({ url, type: 'popup', width: 460, height: 820 });
      } else {
        await chrome.tabs.create({ url });
      }
      return;
    }

    try {
      const action = buttonIndex === 0 ? 'close' : 'add_margin';
      const args =
        action === 'close'
          ? { market: target.marketId, side: target.side }
          : { market: target.marketId, side: target.side, collateralUsdc: 50 };
      const res = await executeExtensionSessionAction(action, args, {
        env: settings.env,
        session: settings.tradingSession,
        walletAddress: settings.walletAddress,
        auth: settings.auth,
        pinnedContracts: settings.pinnedContracts,
      });
      chrome.notifications.create(`ours-rescue-ok-${Date.now()}`, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon128.png'),
        title: `✅ OURS 0-Gas Rescue Succeeded (${target.marketLabel})`,
        message: res.summary || 'Executed via Sequencer',
        priority: 1,
      });
      await pollWalletSnapshot();
    } catch (err) {
      chrome.notifications.create(`ours-rescue-err-${Date.now()}`, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon128.png'),
        title: `❌ 0-Gas Auto-Rescue Failed; Opening Trade Window`,
        message: err?.message || 'Please manage manually in the popup trade window',
        priority: 2,
      });
      const url = `${settings.env.siteUrl}${target.path}`;
      if (chrome.windows?.create) {
        await chrome.windows.create({ url, type: 'popup', width: 460, height: 820 });
      } else {
        await chrome.tabs.create({ url });
      }
    }
  })();
});

// Universal right-click token / ticker lookup on any webpage
chrome.contextMenus?.onClicked?.addListener((info, tab) => {
  if (info.menuItemId !== CONTEXT_MENU_ID) return;
  const raw = String(info.selectionText || '').trim();
  if (!raw) return;
  void (async () => {
    const { index } = await ensureMarketIndex(false);
    const extracted = extractRadarTokensFromText(raw);
    let candidate = extracted.addresses[0] || (extracted.symbols[0] ? `$${extracted.symbols[0]}` : '');
    if (!candidate && /^[A-Za-z0-9]{2,12}$/.test(raw)) {
      candidate = `$${raw.toUpperCase()}`;
    }
    const matched = candidate ? matchTokenToMarket(candidate, index) : null;
    const targetPath = matched ? matched.path : '/trade/BTC';
    await openTargetInSidePanel(targetPath, { tabId: tab?.id, windowId: tab?.windowId, sourceUrl: tab?.url });
  })();
});

// Keyboard shortcut `Alt+O` -> open OURS Side Panel
chrome.commands?.onCommand?.addListener((command) => {
  if (command !== 'open-ours-terminal') return;
  void (async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab && chrome.sidePanel?.open) {
      try {
        await chrome.sidePanel.open({ tabId: tab.id });
        return;
      } catch {
        // fallback below
      }
    }
    const { env } = await getSettings();
    await chrome.tabs.create({ url: `${env.siteUrl}/trade/BTC` });
  })();
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  if (!msg || typeof msg !== 'object') return false;

  const isExtensionPage = Boolean(
    !sender.tab && sender.url && sender.url.startsWith(`chrome-extension://${chrome.runtime.id}/`),
  );
  const senderDocUrl = sender.url || sender.tab?.url || '';
  const isLocalCaller = isLocalDevUrl(senderDocUrl);
  const isAllowedWebBridge = Boolean(
    sender.tab &&
      (isAllowedExtensionUrl(senderDocUrl, { allowLocal: false, allowCreatorSubdomains: true }) || isLocalCaller),
  );

  // ---------------- Radar Content Script Messages ----------------

  if (msg.type === 'OURS_GET_RADAR_INDEX') {
    (async () => {
      const settings = await getSettings();
      if (!settings.radarEnabled) {
        sendResponse({ ok: true, enabled: false });
        return;
      }
      const [{ index, siteUrl }, snapWrap] = await Promise.all([
        ensureMarketIndex(Boolean(msg.force)),
        chrome.storage.local.get(['walletSnapshot']),
      ]);
      sendResponse({
        ok: true,
        enabled: true,
        index,
        siteUrl,
        incentiveHoldings: snapWrap.walletSnapshot?.incentiveHoldings || [],
      });
    })();
    return true;
  }

  if (msg.type === 'OURS_REFRESH_SNAPSHOT') {
    if (!isExtensionPage) return false;
    (async () => {
      const [{ index, siteUrl }] = await Promise.all([
        ensureMarketIndex(true),
        pollWalletSnapshot(),
      ]);
      sendResponse({ ok: true, index, siteUrl });
    })();
    return true;
  }

  if (msg.type === 'OURS_OPEN_SIDEPANEL') {
    if (typeof msg.path !== 'string' || !msg.path) return false;
    (async () => {
      const res = await openTargetInSidePanel(msg.path, {
        tabId: msg.tabId ?? sender?.tab?.id,
        windowId: msg.windowId ?? sender?.tab?.windowId,
        sourceUrl: senderDocUrl,
      });
      sendResponse(res);
    })();
    return true;
  }

  // ---------------- Trusted Extension UI Messages (`popup.html` / `sidepanel.html`) ----------------

  if (msg.type === 'OURS_START_EXTENSION_PAIR') {
    if (!isExtensionPage) return false;
    (async () => {
      const settings = await getSettings();
      const pending = createPendingExtensionPair({
        envId: settings.env.id,
        days: msg.days || 7,
      });
      await chrome.storage.local.set({ pendingExtensionPair: pending });
      const pairUrl = buildExtensionPairUrl(settings.env.siteUrl, pending);
      await chrome.tabs.create({ url: pairUrl });
      sendResponse({ ok: true, sessionAddress: pending.sessionAddress });
    })();
    return true;
  }

  if (msg.type === 'OURS_IMPORT_PAIR_TOKEN') {
    if (!isExtensionPage) return false;
    (async () => {
      try {
        const stored = await chrome.storage.local.get(['pendingExtensionPair']);
        const decoded = decodePairingToken(msg.token);
        const activated = validateAndActivatePairedSession(stored.pendingExtensionPair, decoded);
        await chrome.storage.local.set({
          envId: activated.envId,
          walletAddress: activated.account,
          ...(activated.apiKey ? { apiKey: activated.apiKey } : {}),
          tradingSession: activated,
          pendingExtensionPair: null,
        });
        const summary = await syncTradingSessionSummary(activated);
        await pollWalletSnapshot();
        sendResponse({ ok: true, summary });
      } catch (e) {
        sendResponse({ ok: false, error: e?.message || 'Pairing token verification failed' });
      }
    })();
    return true;
  }

  if (msg.type === 'OURS_PAUSE_LOCAL_SESSION') {
    if (!isExtensionPage) return false;
    (async () => {
      const stored = await chrome.storage.local.get(['tradingSession']);
      if (!stored.tradingSession) {
        sendResponse({ ok: false, error: 'No active session' });
        return;
      }
      const updated = {
        ...stored.tradingSession,
        guardrails: {
          ...normalizeGuardrails(stored.tradingSession.guardrails),
          paused: true,
        },
      };
      await chrome.storage.local.set({ tradingSession: updated });
      const summary = await syncTradingSessionSummary(updated);
      sendResponse({ ok: true, summary });
    })();
    return true;
  }

  if (msg.type === 'OURS_CLEAR_LOCAL_SESSION') {
    if (!isExtensionPage) return false;
    (async () => {
      await chrome.storage.local.set({ tradingSession: null, pendingExtensionPair: null });
      const summary = await syncTradingSessionSummary(null);
      sendResponse({ ok: true, summary });
    })();
    return true;
  }

  if (msg.type === 'OURS_EXEC_SESSION_ACTION') {
    if (!isExtensionPage) {
      sendResponse({ ok: false, error: 'Blocked untrusted execution caller' });
      return false;
    }
    (async () => {
      try {
        const [settings, activeTabs, radarSnap] = await Promise.all([
          getSettings(),
          chrome.tabs?.query ? chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []) : Promise.resolve([]),
          chrome.storage.local.get(['lastRadarTrafficChannel', 'lastRadarTrafficAt']),
        ]);
        const activeTabChannel = inferRadarTrafficChannel(activeTabs?.[0]?.url || '');
        const recentRadarChannel =
          radarSnap?.lastRadarTrafficChannel && Date.now() - Number(radarSnap.lastRadarTrafficAt || 0) < 30 * 60_000
            ? String(radarSnap.lastRadarTrafficChannel)
            : null;
        const trafficChannel = msg.trafficChannel || activeTabChannel || recentRadarChannel || null;
        const res = await executeExtensionSessionAction(msg.action, msg.args || {}, {
          env: settings.env,
          session: settings.tradingSession,
          walletAddress: settings.walletAddress,
          auth: {
            ...settings.auth,
            ...(trafficChannel ? { trafficChannel } : {}),
          },
          pinnedContracts: settings.pinnedContracts,
        });
        await pollWalletSnapshot();
        sendResponse({ ok: true, ...res });
      } catch (e) {
        sendResponse({ ok: false, error: e?.message || '0-Gas execution failed' });
      }
    })();
    return true;
  }

  // ---------------- First-Party `ours.meme` Web Bridge Messages ----------------

  if (msg.type === 'OURS_WEB_INIT_EXTENSION_PAIR') {
    if (!isAllowedWebBridge) {
      sendResponse({ ok: false, error: 'Untrusted origin' });
      return false;
    }
    (async () => {
        const currentRawPairInit = await chrome.storage.local.get([
          'envId',
          'walletAddress',
          'apiKey',
          'jwtToken',
          'tradingSession',
          'customSiteUrl',
          'allowLocalDev',
        ]);
        const current = await getSettings();
        if (isLocalCaller && hasNonLocalBoundCredentials(currentRawPairInit, current)) {
        sendResponse({ ok: false, error: 'Local dev page cannot overwrite bound production credentials' });
        return;
      }
      const p = msg.payload || {};
      const envId =
        Number(p.chainId) === 97
          ? 'testnet'
          : Number(p.chainId) === 56
            ? 'mainnet'
            : current.env?.id === 'testnet'
              ? 'testnet'
              : 'mainnet';
      const pending = createPendingExtensionPair({
        envId,
        days: p.days || 7,
        guardrails: p.guardrails,
      });
      await chrome.storage.local.set({ pendingExtensionPair: pending });
      sendResponse({
        ok: true,
        sessionAddress: pending.sessionAddress,
        state: pending.state,
        days: pending.days,
        guardrails: pending.guardrails,
      });
    })();
    return true;
  }

  if (msg.type === 'OURS_WEB_PAIR_PAYLOAD') {
    if (!isAllowedWebBridge) {
      sendResponse({ ok: false, error: 'Untrusted origin' });
      return false;
    }
    (async () => {
      try {
        const stored = await chrome.storage.local.get([
          'envId',
          'pendingExtensionPair',
          'walletAddress',
          'apiKey',
          'jwtToken',
          'tradingSession',
          'customSiteUrl',
          'customApiBase',
          'allowLocalDev',
          'pinnedContractsByChain',
        ]);
        const current = await getSettings();
        if (isLocalCaller && hasNonLocalBoundCredentials(stored, current)) {
          sendResponse({ ok: false, error: 'Local dev page cannot overwrite bound production credentials' });
          return;
        }
        const payload = msg.payload || {};
        const activated = validateAndActivatePairedSession(stored.pendingExtensionPair, payload);
        const curSiteIsLocal = Boolean(
          stored.envId === 'localDev' &&
            stored.allowLocalDev === true &&
            isLocalDevUrl(stored.customSiteUrl),
        );
        const isLocalToLocal = Boolean(isLocalCaller && (curSiteIsLocal || !hasNonLocalBoundCredentials(stored, current)));
        const safeLocalSite = isLocalToLocal
          ? sanitizeAllowedExtensionUrl(payload.siteUrl || senderDocUrl, '', { allowLocal: true })
          : '';
        // Do not persist externally supplied pinnedContracts and clear any legacy pinnedContractsByChain for this chain
        const scrubbedPinnedByChain = stored.pinnedContractsByChain ? { ...stored.pinnedContractsByChain } : undefined;
        if (scrubbedPinnedByChain) {
          delete scrubbedPinnedByChain[String(activated.chainId)];
        }
        const updates = {
          envId: isLocalToLocal ? 'localDev' : activated.envId,
          walletAddress: activated.account,
          ...(activated.apiKey ? { apiKey: activated.apiKey } : {}),
          ...(typeof payload.jwtToken === 'string' && payload.jwtToken.trim() ? { jwtToken: payload.jwtToken.trim() } : {}),
          ...(scrubbedPinnedByChain ? { pinnedContractsByChain: scrubbedPinnedByChain } : {}),
          // Always scrub any previously poisoned customApiBase/customSiteUrl unless pairing local-dev to local-dev
          customApiBase: isLocalToLocal && isLocalDevUrl(stored.customApiBase) ? stored.customApiBase : '',
          customSiteUrl: isLocalToLocal ? safeLocalSite : '',
          allowLocalDev: isLocalToLocal,
          tradingSession: activated,
          pendingExtensionPair: null,
        };
        await chrome.storage.local.set(updates);
        const summary = await syncTradingSessionSummary(activated);
        await pollWalletSnapshot();
        sendResponse({
          ok: true,
          account: activated.account,
          sessionAddress: activated.sessionAddress,
          expiresAt: activated.expiresAt,
          summary,
        });
      } catch (e) {
        sendResponse({ ok: false, error: e?.message || 'Auto-pairing sync failed' });
      }
    })();
    return true;
  }

  if (msg.type === 'OURS_WEB_SYNC_WALLET') {
    if (!isAllowedWebBridge) {
      sendResponse({ ok: false, error: 'Untrusted origin' });
      return false;
    }
    (async () => {
      try {
        const p = msg.payload || {};
        const account = String(p.account || '').trim().toLowerCase();
        if (!/^0x[0-9a-f]{40}$/.test(account) || account === ZERO_ADDRESS) {
          sendResponse({ ok: false, error: 'Invalid wallet address' });
          return;
        }
        const envId =
          Number(p.chainId) === 97
            ? 'testnet'
            : Number(p.chainId) === 56
              ? 'mainnet'
              : current.env?.id === 'testnet'
                ? 'testnet'
                : 'mainnet';
        const currentRaw = await chrome.storage.local.get([
          'envId',
          'walletAddress',
          'customSiteUrl',
          'customApiBase',
          'allowLocalDev',
          'apiKey',
          'jwtToken',
          'tradingSession',
        ]);
        const current = await getSettings();
        if (isLocalCaller && hasNonLocalBoundCredentials(currentRaw, current)) {
          sendResponse({ ok: false, error: 'Local dev page cannot overwrite bound production credentials' });
          return;
        }

        // NEVER accept or persist `customApiBase` from web `postMessage` (`p.apiBase`),
        // and ALWAYS verify supplied credentials against the official preset `ENVIRONMENTS[envId].apiBase`!
        const officialPreset = ENVIRONMENTS[envId] || ENVIRONMENTS.mainnet;
        const safeSite = isLocalCaller
          ? sanitizeAllowedExtensionUrl(p.siteUrl || senderDocUrl, '', { allowLocal: true })
          : '';
        const apiKey = typeof p.apiKey === 'string' && p.apiKey.startsWith('mpk_') ? p.apiKey.trim() : '';
        const jwtToken = typeof p.jwtToken === 'string' ? p.jwtToken.trim() : '';

        // Prevent unauthenticated overwrites of an already-paired wallet
        if (!apiKey && !jwtToken && current.walletAddress && current.walletAddress !== account) {
          sendResponse({ ok: false, error: 'Sign in on web or issue an API Key before switching the watched wallet' });
          return;
        }

        // Verify supplied credential belongs to `account` strictly against official preset `apiBase`
        if (apiKey || jwtToken) {
          await fetchJson(`${officialPreset.apiBase}/agent/tools/get_account`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...buildAuthHeaders({ apiKey, jwtToken }) },
            body: JSON.stringify({ account }),
          });
        }

        const walletOrEnvChanged =
          (current.walletAddress && current.walletAddress !== account) ||
          (current.env?.id && current.env.id !== envId);

        await chrome.storage.local.set({
          envId,
          walletAddress: account,
          apiKey: apiKey || (walletOrEnvChanged ? '' : currentRaw.apiKey || ''),
          jwtToken: jwtToken || (walletOrEnvChanged ? '' : currentRaw.jwtToken || ''),
          ...(walletOrEnvChanged && currentRaw.tradingSession?.account !== account ? { tradingSession: null } : {}),
          customSiteUrl: isLocalCaller ? safeSite : '',
          customApiBase: '',
          allowLocalDev: Boolean(isLocalCaller),
        });
        await pollWalletSnapshot();
        sendResponse({ ok: true, account, envId, authenticated: Boolean(apiKey || jwtToken) });
      } catch (e) {
        sendResponse({ ok: false, error: e?.message || 'Wallet sync validation failed' });
      }
    })();
    return true;
  }

  if (msg.type === 'OURS_WEB_KILL_SESSION') {
    if (!isAllowedWebBridge) return false;
    (async () => {
      const p = msg.payload || {};
      const acct = String(p.account || '').trim().toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(acct)) {
        sendResponse({ ok: false, error: 'Invalid wallet address' });
        return;
      }
      const stored = await chrome.storage.local.get([
        'walletAddress',
        'apiKey',
        'jwtToken',
        'tradingSession',
        'customSiteUrl',
        'allowLocalDev',
      ]);
      const settings = await getSettings();
      if (isLocalCaller && hasNonLocalBoundCredentials(stored, settings)) {
        sendResponse({ ok: false, error: 'Origin mismatch' });
        return;
      }
      if (stored.tradingSession && stored.tradingSession.account === acct) {
        await chrome.storage.local.set({ tradingSession: null, pendingExtensionPair: null });
        await syncTradingSessionSummary(null);
        await pollWalletSnapshot();
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  return false;
});
