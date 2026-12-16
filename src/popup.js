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

let currentEnvId = 'testnet';
let currentSessionSummary = { active: false, paired: false };

function shortAddr(addr) {
  const s = String(addr || '').trim();
  return /^0x[0-9a-fA-F]{40}$/.test(s) ? `${s.slice(0, 6)}…${s.slice(-4)}` : '未绑定';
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
    const expStr = summary.expiresAt ? new Date(summary.expiresAt * 1000).toLocaleDateString() : '有效';
    sessionBannerTitle.textContent = '✓ 0-Gas 极速会话已激活';
    sessionBannerDesc.textContent = `有效期至 ${expStr} · 单笔上限 $${summary.guardrails?.maxMarginPerOrderUsdc ?? 500} · 最高 ${summary.guardrails?.maxLeverage ?? 50}x`;
    oneClickPairBtn.textContent = '重新授权 / 调整额度';
    pauseLocalBtn.style.display = 'inline-block';
    sessionState.textContent = '⚡ 0-Gas 就绪';
    sessionState.style.color = 'var(--up)';
    return;
  }

  pauseLocalBtn.style.display = 'none';
  if (summary?.paired && summary?.guardrails?.paused) {
    sessionBannerTitle.textContent = '⏸ 本地 0-Gas 会话已暂停';
    sessionBannerDesc.textContent = '本地紧急暂停中，点击下方重新授权即可恢复 0-Gas 秒开秒平。';
    oneClickPairBtn.textContent = '⚡ 重新授权恢复 0-Gas';
    sessionState.textContent = '已暂停';
    sessionState.style.color = 'var(--warn)';
    return;
  }

  sessionBannerTitle.textContent = '⚡ 开启侧边栏 0-Gas 秒开秒平';
  sessionBannerDesc.textContent = '无需手填地址与 API Key：网页端一次签名自动同步钱包，解锁侧边栏 ~250ms 0-Gas 下单与通知栏救仓。';
  oneClickPairBtn.textContent = '⚡ 一键连接并授权 0-Gas';
  sessionState.textContent = '未开启';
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
  if (div > 0) items.push(`持币分红 $${div.toFixed(2)}`);
  if (min > 0) items.push(`可领挖矿 ${min >= 1000 ? `${(min / 1000).toFixed(1)}K` : min.toFixed(1)} 枚`);
  if (fund > 0) items.push(`资金费 $${fund.toFixed(2)}`);
  if (activeMultCount > 0) items.push(`${activeMultCount} 个代币受防误卖保护中`);
  rewardsText.textContent = items.join(' · ');
}

function renderQuickMarkets(index) {
  quickMarkets.replaceChildren();
  for (const market of popupTradeMarkets(index)) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn-outline btn-xs';
    btn.textContent = market.sym === 'XAU' ? 'XAU 黄金' : market.sym;
    if (market.slug) {
      btn.addEventListener('click', () => void openPathInSidePanel(tradePathForMarket(market)));
    } else {
      btn.disabled = true;
      btn.title = '暂无池子规模达到 $100K 的市场';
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
      showPopupFeedback('err', res?.error || '执行失败');
    } else {
      showPopupFeedback('ok', `✓ ${res.summary || '0-Gas 执行成功'}`);
    }
  } catch (e) {
    showPopupFeedback('err', e?.message || '请求失败');
  } finally {
    btn.disabled = false;
    btn.textContent = prev;
  }
}

function renderSnapshot(snapshot) {
  vaultUsdc.textContent =
    snapshot?.vaultAvailableRaw == null ? '—' : `$${formatVaultUsdc(snapshot.vaultAvailableRaw)}`;
  if (!currentSessionSummary?.active && snapshot?.sessionEnabled != null) {
    sessionState.textContent = snapshot.sessionEnabled ? '链上已开' : '未开启';
    sessionState.style.color = snapshot.sessionEnabled ? 'var(--up)' : 'var(--muted)';
  }

  renderRewards(snapshot);

  if (!snapshot || snapshot.positionsError) {
    netPnl.textContent = '—';
    netPnl.style.color = 'var(--fg)';
    posCount.textContent = snapshot ? '—' : '0 仓位';
    const message = document.createElement('span');
    message.className = 'muted';
    message.textContent = snapshot?.positionsError || '点击上方「一键连接并授权 0-Gas」自动启用持仓监控';
    posList.replaceChildren(message);
    return;
  }

  const positions = Array.isArray(snapshot.positions) ? snapshot.positions : [];
  posCount.textContent = `${positions.length} 仓位`;

  if (positions.length === 0) {
    netPnl.textContent = '$0.00';
    netPnl.style.color = 'var(--fg)';
    posList.innerHTML = '<span class="muted">当前无活跃永续持仓</span>';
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
    title.textContent = `${p.marketLabel} · ${p.side === 'long' ? '多' : '空'} $${Math.round(p.sizeUsd)}`;
    title.style.color = p.side === 'long' ? 'var(--up)' : 'var(--down)';
    const sub = document.createElement('span');
    sub.className = 'muted';
    sub.textContent =
      p.liqBufferPct !== null
        ? `强平缓冲 ${p.liqBufferPct.toFixed(1)}%${p.danger ? ' ⚠️' : ''}`
        : '强平缓冲暂不可用';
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
        topUpBtn.title = '从金库紧急追加 25 USDC 保证金';
        topUpBtn.addEventListener('click', () =>
          void execPopupQuickAction('add_margin', { market: p.marketId || p.slug, side: p.side, collateralUsdc: 25 }, topUpBtn, '…'),
        );
        actions.appendChild(topUpBtn);
      }
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'btn-outline btn-xs btn-danger';
      closeBtn.textContent = '秒平';
      closeBtn.title = '0-Gas 市价全平';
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
  const envId = stored.envId || 'testnet';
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
      showPopupFeedback('ok', '已在本地暂停 0-Gas 自动签名');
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
      showPopupFeedback('ok', '✓ 配对码导入成功，0-Gas 秒开秒平已激活');
    } else {
      showPopupFeedback('err', res?.error || '配对码导入失败');
    }
  });
}

saveBtn.addEventListener('click', async () => {
  const walletAddress = walletInput.value.trim().toLowerCase();
  if (walletAddress && !/^0x[0-9a-f]{40}$/.test(walletAddress)) {
    saveMsg.textContent = '请输入合法的 0x 钱包地址';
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
  saveMsg.textContent = '设置已保存';
  saveMsg.style.color = 'var(--up)';
  void chrome.runtime.sendMessage({ type: 'OURS_REFRESH_SNAPSHOT' });
});

refreshBtn.addEventListener('click', () => {
  refreshBtn.textContent = '刷新中…';
  chrome.runtime.sendMessage({ type: 'OURS_REFRESH_SNAPSHOT' }, () => {
    refreshBtn.textContent = '刷新';
  });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.envId) currentEnvId = changes.envId.newValue || 'testnet';
  if (changes.walletAddress) walletInput.value = changes.walletAddress.newValue || '';
  if (changes.tradingSessionSummary) {
    renderSessionBanner(changes.tradingSessionSummary.newValue, walletInput.value);
  }
  if (changes.walletSnapshot) renderSnapshot(changes.walletSnapshot.newValue);
  if (changes.cachedMarketIndex) renderQuickMarkets(changes.cachedMarketIndex.newValue);
});

void init();
