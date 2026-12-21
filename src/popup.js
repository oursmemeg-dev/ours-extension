import {
  buildPopupSettingsPatch,
  formatVaultUsdc,
  popupTradeMarkets,
  resolveEnvironment,
  tradePathForMarket,
} from './lib/radar-core.mjs';

const envBadge = document.getElementById('envBadge');
const vaultUsdc = document.getElementById('vaultUsdc');
const netPnl = document.getElementById('netPnl');
const sessionState = document.getElementById('sessionState');
const sessionBannerTitle = document.getElementById('sessionBannerTitle');
const sessionBannerDesc = document.getElementById('sessionBannerDesc');
const walletShortTag = document.getElementById('walletShortTag');
const oneClickPairBtn = document.getElementById('oneClickPairBtn');
const pauseLocalBtn = document.getElementById('pauseLocalBtn');
const popupActionMsg = document.getElementById('popupActionMsg');

const rewardsCard = document.getElementById('rewardsCard');
const rewardsText = document.getElementById('rewardsText');
const claimNowBtn = document.getElementById('claimNowBtn');

const posCount = document.getElementById('posCount');
const posList = document.getElementById('posList');
const quickMarkets = document.getElementById('quickMarkets');

const envSelect = document.getElementById('envSelect');
const walletInput = document.getElementById('walletInput');
const apiKeyInput = document.getElementById('apiKeyInput');
const pairTokenInput = document.getElementById('pairTokenInput');
const importTokenBtn = document.getElementById('importTokenBtn');
const radarToggle = document.getElementById('radarToggle');
const saveBtn = document.getElementById('saveBtn');
const saveMsg = document.getElementById('saveMsg');
const refreshBtn = document.getElementById('refreshBtn');
const openTerminalBtn = document.getElementById('openTerminalBtn');
const pairAgentBtn = document.getElementById('pairAgentBtn');
const killSessionBtn = document.getElementById('killSessionBtn');

let currentEnvId = 'mainnet';
let currentSessionSummary = { active: false, paired: false };

function shortAddr(addr) {
  const s = String(addr || '').trim();
  return /^0x[0-9a-fA-F]{40}$/.test(s) ? `${s.slice(0, 6)}…${s.slice(-4)}` : 'Unbound';
}

function showPopupFeedback(kind, text) {
  popupActionMsg.style.display = 'block';
  popupActionMsg.className = kind === 'ok' ? 'banner-ok' : 'banner-err';
  popupActionMsg.textContent = text;
}

async function openPathInSidePanel(path) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  chrome.runtime.sendMessage(
    {
      type: 'OURS_OPEN_SIDEPANEL',
      path,
      tabId: tab?.id,
      windowId: tab?.windowId,
    },
    () => window.close(),
  );
}

function renderSessionBanner(summary, walletAddress) {
  currentSessionSummary = summary || { active: false, paired: false };
  walletShortTag.textContent = shortAddr(summary?.account || walletAddress);

  if (summary?.active) {
    const expStr = summary.expiresAt ? new Date(summary.expiresAt * 1000).toLocaleDateString() : 'Active';
    sessionBannerTitle.textContent = '✓ 0-Gas Session Active';
    sessionBannerDesc.textContent = `Valid until ${expStr} · Cap $${summary.guardrails?.maxMarginPerOrderUsdc ?? 500}/order · Max ${summary.guardrails?.maxLeverage ?? 50}x`;
    oneClickPairBtn.textContent = 'Re-pair / Update Caps';
    pauseLocalBtn.style.display = 'inline-block';
    sessionState.textContent = '⚡ 0-Gas Ready';
    sessionState.style.color = 'var(--up)';
    return;
  }

  pauseLocalBtn.style.display = 'none';
  if (summary?.paired && summary?.guardrails?.paused) {
    sessionBannerTitle.textContent = '⏸ Local 0-Gas Session Paused';
    sessionBannerDesc.textContent = 'Paused locally. Click below to re-authorize and resume 0-Gas trading.';
    oneClickPairBtn.textContent = '⚡ Re-authorize 0-Gas';
    sessionState.textContent = 'Paused';
    sessionState.style.color = 'var(--warn)';
    return;
  }

  sessionBannerTitle.textContent = '⚡ Enable 0-Gas Side Panel Trading';
  sessionBannerDesc.textContent = 'No manual address or API key needed: sign once on web to auto-sync wallet and unlock ~250ms 0-Gas orders & rescue alerts.';
  oneClickPairBtn.textContent = '⚡ 1-Click Connect & Pair 0-Gas';
  sessionState.textContent = 'Inactive';
  sessionState.style.color = 'var(--muted)';
}

function renderRewards(snapshot) {
  const c = snapshot?.claimables;
  const holdings = Array.isArray(snapshot?.incentiveHoldings) ? snapshot.incentiveHoldings : [];
  const div = Number(c?.dividend || 0);
  const min = Number(c?.mining || 0);
  const fund = Number(c?.funding || 0);
  const activeMultCount = holdings.filter((h) => Number(h.coinDaysMultiplier) > 0 || Number(h.unvestedMiningTokens) > 0).length;

  if (div <= 0 && min <= 0 && fund <= 0 && activeMultCount === 0) {
    rewardsCard.style.display = 'none';
    return;
  }

  rewardsCard.style.display = 'flex';
  const items = [];
  if (div > 0) items.push(`Dividends $${div.toFixed(2)}`);
  if (min > 0) items.push(`Claimable Mining ${min >= 1000 ? `${(min / 1000).toFixed(1)}K` : min.toFixed(1)}`);
  if (fund > 0) items.push(`Funding $${fund.toFixed(2)}`);
  if (activeMultCount > 0) items.push(`${activeMultCount} token(s) protected by Anti-Sell Guard`);
  rewardsText.textContent = items.join(' · ');
}

function renderQuickMarkets(index) {
  quickMarkets.replaceChildren();
  for (const market of popupTradeMarkets(index)) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn-outline btn-xs';
    btn.textContent = market.sym === 'XAU' ? 'XAU Gold' : market.sym;
    if (market.slug) {
      btn.addEventListener('click', () => void openPathInSidePanel(tradePathForMarket(market)));
    } else {
      btn.disabled = true;
      btn.title = 'No market currently meets the $100K liquidity threshold';
    }
    quickMarkets.appendChild(btn);
  }
}

async function execPopupQuickAction(action, args, btn, busyText) {
  const prev = btn.textContent;
  btn.disabled = true;
  btn.textContent = busyText;
  try {
    const res = await chrome.runtime.sendMessage({
      type: 'OURS_EXEC_SESSION_ACTION',
      action,
      args,
    });
    if (!res?.ok) {
      showPopupFeedback('err', res?.error || 'Execution failed');
    } else {
      showPopupFeedback('ok', `✓ ${res.summary || '0-Gas execution succeeded'}`);
    }
  } catch (e) {
    showPopupFeedback('err', e?.message || 'Request failed');
  } finally {
    btn.disabled = false;
    btn.textContent = prev;
  }
}

function renderSnapshot(snapshot) {
  vaultUsdc.textContent =
    snapshot?.vaultAvailableRaw == null ? '—' : `$${formatVaultUsdc(snapshot.vaultAvailableRaw)}`;
  if (!currentSessionSummary?.active && snapshot?.sessionEnabled != null) {
    sessionState.textContent = snapshot.sessionEnabled ? 'On-Chain Active' : 'Inactive';
    sessionState.style.color = snapshot.sessionEnabled ? 'var(--up)' : 'var(--muted)';
  }

  renderRewards(snapshot);

  if (!snapshot || snapshot.positionsError) {
    netPnl.textContent = '—';
    netPnl.style.color = 'var(--fg)';
    posCount.textContent = snapshot ? '—' : '0 positions';
    const message = document.createElement('span');
    message.className = 'muted';
    message.textContent = snapshot?.positionsError || 'Click "1-Click Connect & Pair 0-Gas" above to enable position monitoring';
    posList.replaceChildren(message);
    return;
  }

  const positions = Array.isArray(snapshot.positions) ? snapshot.positions : [];
  posCount.textContent = `${positions.length} position${positions.length === 1 ? '' : 's'}`;

  if (positions.length === 0) {
    netPnl.textContent = '$0.00';
    netPnl.style.color = 'var(--fg)';
    posList.innerHTML = '<span class="muted">No active perpetual positions</span>';
    return;
  }

  const totalPnl = positions.reduce((s, p) => s + (Number(p.uPnlUsd) || 0), 0);
  const pnlAvailable = positions.every((p) => p.uPnlUsd !== null);
  netPnl.textContent = pnlAvailable ? `${totalPnl >= 0 ? '+' : '-'}$${Math.abs(totalPnl).toFixed(2)}` : '—';
  netPnl.style.color = !pnlAvailable ? 'var(--muted)' : totalPnl >= 0 ? 'var(--up)' : 'var(--down)';

  posList.replaceChildren();
  for (const p of positions) {
    const row = document.createElement('div');
    row.className = `pos-item${p.danger ? ' danger' : ''}`;

    const left = document.createElement('div');
    left.className = 'col';
    left.style.gap = '2px';
    const title = document.createElement('b');
    title.textContent = `${p.marketLabel} · ${p.side === 'long' ? 'Long' : 'Short'} $${Math.round(p.sizeUsd)}`;
    title.style.color = p.side === 'long' ? 'var(--up)' : 'var(--down)';
    const sub = document.createElement('span');
    sub.className = 'muted';
    sub.textContent =
      p.liqBufferPct !== null
        ? `Liq buffer ${p.liqBufferPct.toFixed(1)}%${p.danger ? ' ⚠️' : ''}`
        : 'Liq buffer unavailable';
    left.append(title, sub);

    const actions = document.createElement('div');
    actions.className = 'row';
    actions.style.gap = '4px';

    if (currentSessionSummary?.active && !p.coinMargined) {
      if (p.danger) {
        const topUpBtn = document.createElement('button');
        topUpBtn.type = 'button';
        topUpBtn.className = 'btn-outline btn-xs';
        topUpBtn.textContent = '+$25';
        topUpBtn.title = 'Emergency top up +25 USDC margin from SequencerVault';
        topUpBtn.addEventListener('click', () =>
          void execPopupQuickAction('add_margin', { market: p.marketId || p.slug, side: p.side, collateralUsdc: 25 }, topUpBtn, '…'),
        );
        actions.appendChild(topUpBtn);
      }
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'btn-outline btn-xs btn-danger';
      closeBtn.textContent = 'Close';
      closeBtn.title = '0-Gas market close all';
      closeBtn.addEventListener('click', () =>
        void execPopupQuickAction('close', { market: p.marketId || p.slug, side: p.side }, closeBtn, '…'),
      );
      actions.appendChild(closeBtn);
    }

    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'btn-outline btn-xs';
    const sign = p.uPnlUsd >= 0 ? '+' : '-';
    openBtn.textContent = p.uPnlUsd === null ? '— ↗' : `${sign}$${Math.abs(p.uPnlUsd).toFixed(2)} ↗`;
    openBtn.style.color = p.uPnlUsd === null ? 'var(--muted)' : p.uPnlUsd >= 0 ? 'var(--up)' : 'var(--down)';
    openBtn.addEventListener('click', () => void openPathInSidePanel(tradePathForMarket(p)));
    actions.appendChild(openBtn);

    row.append(left, actions);
    posList.appendChild(row);
  }
}

async function init() {
  const stored = await chrome.storage.local.get([
    'envId',
    'walletAddress',
    'apiKey',
    'radarEnabled',
    'walletSnapshot',
    'cachedMarketIndex',
    'tradingSessionSummary',
  ]);
  const envId = stored.envId || 'mainnet';
  currentEnvId = envId;
  const env = resolveEnvironment(envId);
  envSelect.value = envId;
  envBadge.textContent = envId === 'mainnet' ? 'Mainnet' : 'Testnet';
  walletInput.value = stored.walletAddress || '';
  apiKeyInput.value = stored.apiKey || '';
  radarToggle.checked = stored.radarEnabled !== false;

  renderSessionBanner(stored.tradingSessionSummary, stored.walletAddress);
  renderQuickMarkets(stored.cachedMarketIndex);
  if (!stored.cachedMarketIndex?.deepestByUnder) {
    void chrome.runtime.sendMessage({ type: 'OURS_REFRESH_SNAPSHOT' });
  }
  renderSnapshot(stored.walletSnapshot);

  oneClickPairBtn.addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'OURS_START_EXTENSION_PAIR' }, () => window.close());
  });

  pauseLocalBtn.addEventListener('click', async () => {
    const res = await chrome.runtime.sendMessage({ type: 'OURS_PAUSE_LOCAL_SESSION' });
    if (res?.ok) {
      renderSessionBanner(res.summary, walletInput.value);
      showPopupFeedback('ok', 'Paused local 0-Gas auto-signing');
    }
  });

  openTerminalBtn.addEventListener('click', () => {
    void openPathInSidePanel('/trade/BTC');
  });

  claimNowBtn.addEventListener('click', () => {
    const e = resolveEnvironment(currentEnvId);
    chrome.tabs.create({ url: `${e.siteUrl}/account` });
  });

  pairAgentBtn.addEventListener('click', () => {
    const e = resolveEnvironment(currentEnvId);
    chrome.tabs.create({ url: `${e.siteUrl}/agent?pair=1` });
  });

  killSessionBtn.addEventListener('click', () => {
    const e = resolveEnvironment(currentEnvId);
    chrome.runtime.sendMessage({ type: 'OURS_CLEAR_LOCAL_SESSION' });
    chrome.tabs.create({ url: `${e.siteUrl}/agent?kill=1` });
  });

  importTokenBtn.addEventListener('click', async () => {
    const token = pairTokenInput.value.trim();
    if (!token) return;
    const res = await chrome.runtime.sendMessage({ type: 'OURS_IMPORT_PAIR_TOKEN', token });
    if (res?.ok) {
      pairTokenInput.value = '';
      showPopupFeedback('ok', '✓ Pairing token imported; 0-Gas trading active');
    } else {
      showPopupFeedback('err', res?.error || 'Failed to import pairing token');
    }
  });
}

saveBtn.addEventListener('click', async () => {
  const walletAddress = walletInput.value.trim().toLowerCase();
  if (walletAddress && !/^0x[0-9a-f]{40}$/.test(walletAddress)) {
    saveMsg.textContent = 'Enter a valid 0x wallet address';
    saveMsg.style.color = 'var(--down)';
    return;
  }
  const envId = envSelect.value;
  currentEnvId = envId;
  const prevStored = await chrome.storage.local.get(['envId', 'walletAddress', 'tradingSession']);
  const patch = buildPopupSettingsPatch(prevStored, {
    envId,
    walletAddress,
    apiKey: apiKeyInput.value.trim(),
    radarEnabled: radarToggle.checked,
  });
  await chrome.storage.local.set(patch);
  envBadge.textContent = envId === 'mainnet' ? 'Mainnet' : 'Testnet';
  saveMsg.textContent = 'Settings saved';
  saveMsg.style.color = 'var(--up)';
  void chrome.runtime.sendMessage({ type: 'OURS_REFRESH_SNAPSHOT' });
});

refreshBtn.addEventListener('click', () => {
  refreshBtn.textContent = 'Refreshing…';
  chrome.runtime.sendMessage({ type: 'OURS_REFRESH_SNAPSHOT' }, () => {
    refreshBtn.textContent = 'Refresh';
  });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.envId) currentEnvId = changes.envId.newValue || 'mainnet';
  if (changes.walletAddress) walletInput.value = changes.walletAddress.newValue || '';
  if (changes.tradingSessionSummary) {
    renderSessionBanner(changes.tradingSessionSummary.newValue, walletInput.value);
  }
  if (changes.walletSnapshot) renderSnapshot(changes.walletSnapshot.newValue);
  if (changes.cachedMarketIndex) renderQuickMarkets(changes.cachedMarketIndex.newValue);
});

void init();
