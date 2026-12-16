/**
 * OURS Native Side Panel Terminal (`src/sidepanel.js`)
 * - Live quotes, OI skew, funding rates, LP APR & RWA trading-session open/closed countdowns
 * - Built-in ~250ms 0-Gas Market / TP-SL order execution (`TradingSession` + `SequencedSettlementRouter`)
 * - 1-click position close & +$25 emergency margin top-up
 * - Anti-sell coin-days / LossMining guardrail & 1-click referral share link
 */
import {
  buildReferralShareText,
  computeMarketSessionStatus,
  formatVaultUsdc,
  isAllowedExtensionUrl,
  matchIncentiveGuardrail,
  pinnedTradeMarkets,
  resolveEnvironment,
  tradePathForMarket,
} from './lib/radar-core.mjs';

const spEnvTag = document.getElementById('spEnvTag');
const spSessionBadge = document.getElementById('spSessionBadge');
const spRefreshBtn = document.getElementById('spRefreshBtn');
const spMarketTabs = document.getElementById('spMarketTabs');
const spImportBox = document.getElementById('spImportBox');
const spImportAddr = document.getElementById('spImportAddr');
const spCreatePoolBtn = document.getElementById('spCreatePoolBtn');
const spMarketCard = document.getElementById('spMarketCard');

const spSym = document.getElementById('spSym');
const spLevTag = document.getElementById('spLevTag');
const spFeeTag = document.getElementById('spFeeTag');
const spSessionWindowTag = document.getElementById('spSessionWindowTag');
const spPrice = document.getElementById('spPrice');
const spRwaNotice = document.getElementById('spRwaNotice');
const spIncentiveGuardrail = document.getElementById('spIncentiveGuardrail');
const spVol24h = document.getElementById('spVol24h');
const spOi = document.getElementById('spOi');
const spApr = document.getElementById('spApr');
const spLongPct = document.getElementById('spLongPct');
const spShortPct = document.getElementById('spShortPct');
const spFunding = document.getElementById('spFunding');
const spSkewBar = document.getElementById('spSkewBar');

const spQuickVaultAvail = document.getElementById('spQuickVaultAvail');
const spPairPromptRow = document.getElementById('spPairPromptRow');
const spStartPairBtn = document.getElementById('spStartPairBtn');
const spOrderControls = document.getElementById('spOrderControls');
const spMarginInput = document.getElementById('spMarginInput');
const spLevInput = document.getElementById('spLevInput');
const spMaxLevHint = document.getElementById('spMaxLevHint');
const spTpInput = document.getElementById('spTpInput');
const spSlInput = document.getElementById('spSlInput');
const spLongBtn = document.getElementById('spLongBtn');
const spShortBtn = document.getElementById('spShortBtn');
const spExecFeedback = document.getElementById('spExecFeedback');

const spPopupTradeBtn = document.getElementById('spPopupTradeBtn');
const spTabTradeBtn = document.getElementById('spTabTradeBtn');
const spShareRefBtn = document.getElementById('spShareRefBtn');
const spCopyPromptBtn = document.getElementById('spCopyPromptBtn');
const spPromptPreview = document.getElementById('spPromptPreview');
const spVaultInfo = document.getElementById('spVaultInfo');
const spPositions = document.getElementById('spPositions');
const spRewardsCard = document.getElementById('spRewardsCard');
const spRewardsSummary = document.getElementById('spRewardsSummary');
const spOpenClaimBtn = document.getElementById('spOpenClaimBtn');

let activeCategory = 'pinned';
let activeSlug = '';
let activePath = '';
let activeMarketObj = null;
let importTokenAddr = null;
let currentEnv = resolveEnvironment('testnet');
let currentWallet = '';
let currentSessionStatus = { active: false, paired: false };
let lastTarget;
let refreshId = 0;
let orderBusy = false;

function fmtUsd(n) {
  const v = Number(n ?? NaN);
  if (!Number.isFinite(v)) return '—';
  if (v <= 0) return '$0';
  if (v >= 1_000_000) return `$${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `$${(v / 1_000).toFixed(1)}K`;
  return `$${v.toFixed(0)}`;
}

function fmtPrice(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v) || v <= 0) return '—';
  if (v >= 1000) return `$${v.toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
  if (v >= 1) return `$${v.toFixed(4)}`;
  return `$${v.toPrecision(4)}`;
}

function explorerTxUrl(txHash) {
  if (!txHash) return null;
  const base = currentEnv.id === 'mainnet' ? 'https://bscscan.com' : 'https://testnet.bscscan.com';
  return `${base}/tx/${txHash}`;
}

function showFeedback(kind, text, txHash = null) {
  spExecFeedback.style.display = 'block';
  spExecFeedback.className = kind === 'ok' ? 'banner-ok' : kind === 'warn' ? 'banner-warn' : 'banner-err';
  spExecFeedback.replaceChildren();
  const span = document.createElement('span');
  span.textContent = text;
  spExecFeedback.appendChild(span);
  const url = explorerTxUrl(txHash);
  if (url) {
    const link = document.createElement('a');
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.style.color = 'inherit';
    link.style.marginLeft = '6px';
    link.style.fontWeight = '700';
    link.textContent = 'BscScan ↗';
    spExecFeedback.appendChild(link);
  }
}

function parseTargetUrl(urlStr, allowLocal = false) {
  if (!urlStr || !isAllowedExtensionUrl(urlStr, { allowLocal })) return;
  try {
    const u = new URL(urlStr);
    if (u.pathname.startsWith('/create/import')) {
      importTokenAddr = u.searchParams.get('token');
      activePath = `${u.pathname}${u.search}`;
      return;
    }
    importTokenAddr = null;
    const m = /^\/(?:trade|coin)\/([^/?#]+)/.exec(u.pathname);
    if (m) {
      activeSlug = decodeURIComponent(m[1]);
      activePath = u.pathname;
    }
  } catch {
    // keep current slug
  }
}

function openTradePopup(path) {
  const url = `${currentEnv.siteUrl}${path}`;
  if (chrome.windows?.create) {
    chrome.windows.create({ url, type: 'popup', width: 460, height: 820 });
  } else {
    chrome.tabs.create({ url });
  }
}

async function fetchJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const j = await res.json();
  if (j?.code != null && j.code !== 0) throw new Error(j.msg || 'API request failed');
  return j?.data !== undefined ? j.data : j;
}

function marketsForCategory(index, pinned) {
  if (activeCategory === 'rwa') {
    const rwa = index?.rwaMarkets ?? [];
    return rwa.length > 0 ? rwa.slice(0, 10) : pinned.filter((m) => m.under === 'XAU');
  }
  if (activeCategory === 'meme') {
    const memes = (index?.topMarkets ?? []).filter((m) => !m.official).slice(0, 8);
    return memes.length > 0 ? memes : (index?.memeMarkets ?? []);
  }
  const pinnedSlugs = new Set(pinned.map((market) => market.slug));
  const extras = (index?.topMarkets ?? [])
    .filter((market) => !pinnedSlugs.has(market.slug))
    .slice(0, 5);
  return [...pinned, ...extras];
}

function renderMarketTabs(index, pinned) {
  const items = marketsForCategory(index, pinned);
  spMarketTabs.replaceChildren();
  for (const market of items) {
    const btn = document.createElement('button');
    const { slug, sym, under } = market;
    btn.type = 'button';
    btn.className = `btn-outline btn-xs${!importTokenAddr && slug && slug === activeSlug ? ' active' : ''}`;
    const labelSym = sym === 'XAU' || under === 'XAU' ? 'XAU 黄金' : (market.official && under ? under : sym);
    btn.textContent = labelSym;
    btn.disabled = !slug;
    if (!slug) btn.title = '暂无池子规模达到 $100K 的市场';
    btn.addEventListener('click', () => {
      importTokenAddr = null;
      activeSlug = slug;
      activePath = tradePathForMarket(market);
      spExecFeedback.style.display = 'none';
      void refreshTerminal();
    });
    spMarketTabs.appendChild(btn);
  }
}

async function runSessionOrder(action, args, triggerBtn, busyLabel) {
  if (orderBusy) return;
  orderBusy = true;
  const prevText = triggerBtn?.textContent;
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.textContent = busyLabel;
  }
  spLongBtn.disabled = true;
  spShortBtn.disabled = true;

  try {
    const res = await chrome.runtime.sendMessage({
      type: 'OURS_EXEC_SESSION_ACTION',
      action,
      args,
    });
    if (!res?.ok) {
      showFeedback('err', res?.error || '下单失败，请检查会话状态或金库余额');
      return;
    }
    const exec = res.execution || {};
    const fillPx = exec.executionPrice ? ` · 成交价 $${Number(exec.executionPrice).toFixed(4)}` : '';
    showFeedback('ok', `✓ ${res.summary || '0-Gas 执行成功'}${fillPx}`, exec.txHash);
    void refreshTerminal();
  } catch (e) {
    showFeedback('err', e?.message || '请求超时，请稍后重试');
  } finally {
    orderBusy = false;
    if (triggerBtn && prevText) {
      triggerBtn.disabled = false;
      triggerBtn.textContent = prevText;
    }
    updateOrderButtonsState();
  }
}

function updateOrderButtonsState() {
  const sessionReady = Boolean(currentSessionStatus?.active);
  spPairPromptRow.style.display = sessionReady ? 'none' : 'flex';
  spOrderControls.style.display = sessionReady ? 'flex' : 'none';

  spSessionBadge.textContent = sessionReady
    ? '⚡ 0-Gas 已就绪'
    : currentSessionStatus?.expired
      ? '会话已过期'
      : '未开免签';
  spSessionBadge.className = `tag ${sessionReady ? 'ok' : currentSessionStatus?.expired ? 'warn' : ''}`;

  if (!sessionReady) return;

  const isCoin = Boolean(activeMarketObj?.coinMargined || activeMarketObj?.under === 'MEME');
  const sessionWindow = computeMarketSessionStatus(activeMarketObj?.under, Date.now(), activeMarketObj?.sessionGroup);
  const disabledByMarketSession = !sessionWindow.open;

  const blocked = orderBusy || !activeSlug || isCoin || disabledByMarketSession;
  spLongBtn.disabled = blocked;
  spShortBtn.disabled = blocked;

  if (isCoin) {
    spLongBtn.title = '币本位市场请点击下方「独立钱包小窗」签名下单';
    spShortBtn.title = spLongBtn.title;
  } else if (disabledByMarketSession) {
    spLongBtn.title = '当前处于 RWA 休市时段，暂停市价开单';
    spShortBtn.title = spLongBtn.title;
  } else {
    spLongBtn.title = '';
    spShortBtn.title = '';
  }
}

function renderRewards(snapshot) {
  const c = snapshot?.claimables;
  if (!c) {
    spRewardsCard.style.display = 'none';
    return;
  }
  const div = Number(c.dividend || 0);
  const min = Number(c.mining || 0);
  const fund = Number(c.funding || 0);
  if (div <= 0 && min <= 0 && fund <= 0) {
    spRewardsCard.style.display = 'none';
    return;
  }
  spRewardsCard.style.display = 'flex';
  const parts = [];
  if (div > 0) parts.push(`持币分红 $${div.toFixed(2)}`);
  if (min > 0) parts.push(`已解锁挖矿 ${min >= 1000 ? `${(min / 1000).toFixed(1)}K` : min.toFixed(1)} 枚`);
  if (fund > 0) parts.push(`资金费 $${fund.toFixed(2)}`);
  spRewardsSummary.textContent = parts.join(' · ');
}

function renderPositions(snapshot) {
  if (snapshot?.vaultAvailableRaw == null) {
    spVaultInfo.textContent = '金库: —';
    spQuickVaultAvail.textContent = '金库: —';
  } else {
    const vaultFormatted = formatVaultUsdc(snapshot.vaultAvailableRaw);
    spVaultInfo.textContent = `金库: $${vaultFormatted}`;
    spQuickVaultAvail.textContent = `可用 $${vaultFormatted} USDC`;
  }

  renderRewards(snapshot);

  if (!snapshot || snapshot.positionsError) {
    const message = document.createElement('span');
    message.className = 'muted';
    message.textContent = snapshot?.positionsError || '点击上方「一键开启 0-Gas 秒开秒平」或在弹窗同步钱包后启用持仓监控';
    spPositions.replaceChildren(message);
    return;
  }

  const list = Array.isArray(snapshot.positions) ? snapshot.positions : [];
  if (list.length === 0) {
    spPositions.innerHTML = '<span class="muted">当前无活跃永续持仓</span>';
    return;
  }
  spPositions.replaceChildren();
  for (const p of list) {
    const item = document.createElement('div');
    item.className = `pos-item${p.danger ? ' danger' : ''}`;

    const left = document.createElement('div');
    left.className = 'col';
    left.style.gap = '2px';
    const b = document.createElement('b');
    b.textContent = `${p.marketLabel} ${p.side === 'long' ? '多' : '空'} $${Math.round(p.sizeUsd)}`;
    b.style.color = p.side === 'long' ? 'var(--up)' : 'var(--down)';
    b.style.cursor = 'pointer';
    b.addEventListener('click', () => {
      activeSlug = p.slug;
      activePath = tradePathForMarket(p);
      void refreshTerminal();
    });
    const s = document.createElement('span');
    s.className = 'muted';
    s.textContent = p.liqBufferPct !== null ? `强平缓冲 ${p.liqBufferPct.toFixed(1)}%${p.danger ? ' ⚠️' : ''}` : '强平缓冲暂不可用';
    left.append(b, s);

    const right = document.createElement('div');
    right.className = 'row';
    right.style.gap = '5px';

    const pnlSpan = document.createElement('span');
    pnlSpan.className = 'kpi-val';
    pnlSpan.style.color = p.uPnlUsd === null ? 'var(--muted)' : p.uPnlUsd >= 0 ? 'var(--up)' : 'var(--down)';
    pnlSpan.textContent = p.uPnlUsd === null ? '—' : `${p.uPnlUsd >= 0 ? '+' : '-'}$${Math.abs(p.uPnlUsd).toFixed(2)}`;
    right.appendChild(pnlSpan);

    if (currentSessionStatus?.active && !p.coinMargined) {
      if (p.danger || (p.liqBufferPct !== null && p.liqBufferPct <= 12)) {
        const addBtn = document.createElement('button');
        addBtn.type = 'button';
        addBtn.className = 'btn-outline btn-xs';
        addBtn.textContent = '+$25';
        addBtn.title = '从 SequencerVault 追加 25 USDC 保证金拉远强平价';
        addBtn.addEventListener('click', () =>
          void runSessionOrder(
            'add_margin',
            { market: p.marketId || p.slug, side: p.side, collateralUsdc: 25 },
            addBtn,
            '补仓…',
          ),
        );
        right.appendChild(addBtn);
      }

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'btn-outline btn-xs btn-danger';
      closeBtn.textContent = '秒平';
      closeBtn.title = '0-Gas 市价全平（回款直退金库）';
      closeBtn.addEventListener('click', () =>
        void runSessionOrder(
          'close',
          { market: p.marketId || p.slug, side: p.side },
          closeBtn,
          '平仓…',
        ),
      );
      right.appendChild(closeBtn);
    }

    item.append(left, right);
    spPositions.appendChild(item);
  }
}

async function refreshTerminal() {
  const id = ++refreshId;
  const stored = await chrome.storage.local.get([
    'envId',
    'walletAddress',
    'customSiteUrl',
    'customApiBase',
    'allowLocalDev',
    'sidepanelTargetUrl',
    'sidepanelUpdatedAt',
    'cachedMarketIndex',
    'walletSnapshot',
    'tradingSessionSummary',
  ]);
  if (id !== refreshId) return;
  const allowLocal = Boolean(stored.allowLocalDev === true);
  currentEnv = resolveEnvironment(
    stored.envId || 'testnet',
    stored.customSiteUrl || '',
    stored.customApiBase || '',
    { allowLocal },
  );
  currentWallet = String(stored.walletAddress || '').trim().toLowerCase();
  currentSessionStatus = stored.tradingSessionSummary || { active: false, paired: false };
  spEnvTag.textContent = currentEnv.id === 'mainnet' ? 'Mainnet' : 'Testnet';

  const target = `${stored.sidepanelUpdatedAt ?? ''}:${stored.sidepanelTargetUrl ?? ''}`;
  if (target !== lastTarget) {
    lastTarget = target;
    parseTargetUrl(stored.sidepanelTargetUrl, allowLocal);
  }

  const pinned = pinnedTradeMarkets(stored.cachedMarketIndex);
  if (!activeSlug && !importTokenAddr && pinned[0].slug) {
    activeSlug = pinned[0].slug;
    activePath = tradePathForMarket(pinned[0]);
  }
  renderMarketTabs(stored.cachedMarketIndex, pinned);
  renderPositions(stored.walletSnapshot);

  if (importTokenAddr) {
    spImportBox.style.display = 'flex';
    spMarketCard.style.display = 'none';
    spImportAddr.textContent = importTokenAddr;
    return;
  }

  spImportBox.style.display = 'none';
  spMarketCard.style.display = 'flex';
  spPopupTradeBtn.disabled = !activePath;
  spTabTradeBtn.disabled = !activePath;
  spShareRefBtn.disabled = !activePath;
  spCopyPromptBtn.disabled = !activeSlug;

  const apiBase = currentEnv.apiBase;
  const slug = activeSlug;
  const mkt = slug ? await fetchJson(`${apiBase}/v1/markets/${encodeURIComponent(slug)}`).catch(() => null) : null;
  if (id !== refreshId) return;
  activeMarketObj = mkt;

  const sym = mkt?.sym || slug.toUpperCase() || 'BTC';
  const under = mkt?.under ?? (pinned.find((market) => market.slug === slug)?.under || (!slug ? 'BTC' : null));
  const quote = under && under !== 'MEME'
    ? await fetchJson(`${apiBase}/v1/prices/${encodeURIComponent(under)}`).catch(() => null)
    : null;
  if (id !== refreshId) return;

  if (mkt) {
    activePath = tradePathForMarket(mkt);
  }

  const maxLev = Number(mkt?.maxLev || 50);
  spSym.textContent = sym;
  spLevTag.textContent = `${maxLev}x`;
  spMaxLevHint.textContent = `最高 ${maxLev}x`;
  spLevInput.max = String(maxLev);
  if (Number(spLevInput.value) > maxLev) {
    spLevInput.value = String(maxLev);
  }

  spFeeTag.textContent = mkt?.feeMode === 'spread-fee' ? '0% 手续费·点差' : '超低费率';
  spPrice.textContent = fmtPrice(under === 'MEME' ? mkt?.tokenPrice : (quote?.mid ?? mkt?.indexPrice));
  spVol24h.textContent = fmtUsd(mkt?.vol24h);
  spOi.textContent = fmtUsd(mkt?.oi);
  spApr.textContent = mkt?.lpApr ? `${Number(mkt.lpApr).toFixed(1)}%` : '—';

  // RWA trading session status & countdown
  const sessionWin = computeMarketSessionStatus(under, Date.now(), mkt?.sessionGroup);
  spSessionWindowTag.textContent = sessionWin.shortTag;
  spSessionWindowTag.className = `tag ${sessionWin.open ? 'ok' : 'warn'}`;
  if (!sessionWin.open) {
    spRwaNotice.style.display = 'block';
    spRwaNotice.textContent = `🕒 ${sessionWin.detailLabel}`;
  } else if (mkt?.coinMargined || under === 'MEME') {
    spRwaNotice.style.display = 'block';
    spRwaNotice.textContent = '💡 当前为 Meme 币本位独立池，请点击「独立钱包小窗」使用代币保证金开单。';
  } else {
    spRwaNotice.style.display = 'none';
  }

  // Anti-sell coin-days / LossMining guardrail banner when viewing a held project market
  const guardrail = mkt ? matchIncentiveGuardrail({ market: mkt }, stored.walletSnapshot?.incentiveHoldings) : null;
  if (guardrail) {
    spIncentiveGuardrail.style.display = 'block';
    spIncentiveGuardrail.textContent = guardrail.warningText;
  } else {
    spIncentiveGuardrail.style.display = 'none';
  }

  const longPct = Math.max(0, Math.min(100, Number(mkt?.longPct ?? 50)));
  spLongPct.textContent = mkt?.longPct == null ? '多头 —' : `多头 ${longPct.toFixed(0)}%`;
  spShortPct.textContent = mkt?.longPct == null ? '空头 —' : `空头 ${(100 - longPct).toFixed(0)}%`;
  spSkewBar.parentElement.style.visibility = mkt?.longPct == null ? 'hidden' : 'visible';
  spSkewBar.style.width = `${longPct}%`;
  const fh = Number(mkt?.fundingHourly ?? 0);
  spFunding.textContent = mkt?.fundingHourly == null ? '资金费 —' : `资金费 ${fh >= 0 ? '+' : ''}${fh.toFixed(4)}%/h`;

  const marginVal = Number(spMarginInput.value || 50);
  const levVal = Number(spLevInput.value || 10);
  const prompt = activeSlug
    ? `在 OURS 用 ${marginVal} USDC 开 ${levVal}x 多单 ${activeSlug}（调 ours_open_position 免 Gas 极速成交，止盈 +20%，止损 -8%）`
    : '—';
  spPromptPreview.textContent = prompt;

  updateOrderButtonsState();
}

for (const tabBtn of document.querySelectorAll('.seg-tab')) {
  tabBtn.addEventListener('click', () => {
    for (const b of document.querySelectorAll('.seg-tab')) b.classList.remove('active');
    tabBtn.classList.add('active');
    activeCategory = tabBtn.dataset.cat || 'pinned';
    void refreshTerminal();
  });
}

for (const chip of document.querySelectorAll('.sp-margin-chip')) {
  chip.addEventListener('click', () => {
    for (const c of document.querySelectorAll('.sp-margin-chip')) c.classList.remove('active');
    chip.classList.add('active');
    spMarginInput.value = chip.dataset.usdc;
    void refreshTerminal();
  });
}

for (const chip of document.querySelectorAll('.sp-lev-chip')) {
  chip.addEventListener('click', () => {
    const maxLev = Number(spLevInput.max || 50);
    const picked = Math.min(maxLev, Number(chip.dataset.lev || 10));
    for (const c of document.querySelectorAll('.sp-lev-chip')) c.classList.remove('active');
    chip.classList.add('active');
    spLevInput.value = String(picked);
    void refreshTerminal();
  });
}

function buildOpenArgs(side) {
  const tp = spTpInput.value.trim() ? Number(spTpInput.value) : undefined;
  const sl = spSlInput.value.trim() ? Number(spSlInput.value) : undefined;
  return {
    market: activeSlug,
    side,
    collateralUsdc: Number(spMarginInput.value || 50),
    leverage: Number(spLevInput.value || 10),
    ...(Number.isFinite(tp) && tp > 0 ? { takeProfit: tp } : {}),
    ...(Number.isFinite(sl) && sl > 0 ? { stopLoss: sl } : {}),
  };
}

spLongBtn.addEventListener('click', () => void runSessionOrder('open', buildOpenArgs('long'), spLongBtn, '做多中…'));
spShortBtn.addEventListener('click', () => void runSessionOrder('open', buildOpenArgs('short'), spShortBtn, '做空中…'));

spStartPairBtn.addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'OURS_START_EXTENSION_PAIR' });
});

spPopupTradeBtn.addEventListener('click', () => openTradePopup(activePath));
spTabTradeBtn.addEventListener('click', () => chrome.tabs.create({ url: `${currentEnv.siteUrl}${activePath}` }));
spCreatePoolBtn.addEventListener('click', () => openTradePopup(activePath));
spOpenClaimBtn.addEventListener('click', () => chrome.tabs.create({ url: `${currentEnv.siteUrl}/account` }));

spShareRefBtn.addEventListener('click', () => {
  const shareText = buildReferralShareText({
    market: activeMarketObj || { slug: activeSlug, sym: spSym.textContent },
    siteUrl: currentEnv.siteUrl,
    walletAddress: currentWallet,
  });
  navigator.clipboard?.writeText(shareText);
  spShareRefBtn.textContent = '已复制分享 ✓';
  setTimeout(() => {
    spShareRefBtn.textContent = '🔗 带返佣分享';
  }, 1600);
});

spCopyPromptBtn.addEventListener('click', () => {
  navigator.clipboard?.writeText(spPromptPreview.textContent || '');
  spCopyPromptBtn.textContent = '已复制 ✓';
  setTimeout(() => {
    spCopyPromptBtn.textContent = '复制指令';
  }, 1500);
});

spRefreshBtn.addEventListener('click', () => {
  spRefreshBtn.textContent = '刷新中…';
  chrome.runtime.sendMessage({ type: 'OURS_REFRESH_SNAPSHOT' }, () => {
    spRefreshBtn.textContent = '刷新';
    void refreshTerminal();
  });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (
    area === 'local' &&
    (changes.sidepanelTargetUrl ||
      changes.sidepanelUpdatedAt ||
      changes.walletSnapshot ||
      changes.cachedMarketIndex ||
      changes.tradingSessionSummary)
  ) {
    void refreshTerminal();
  }
});

void refreshTerminal();
setInterval(() => void refreshTerminal(), 8000);
