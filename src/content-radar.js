/**
 * OURS Token & RWA Radar Content Script (`src/content-radar.js`)
 * Runs on X (x.com / twitter.com), DexScreener, GMGN, PancakeSwap, BscScan, TradingView, and Yahoo Finance:
 * - Detects BSC `0x...` token addresses (skipping WBNB/USDC/USDT swap base legs) and supported chart symbols
 *   (`BTC`, `ETH`, `BNB`, `SOL`, `XAU` & Meme tokens) -> renders floating 0-Gas Side Panel pill + session tag.
 * - Displays an inline Anti-Sell Guardrail banner when the page token has active 7-day 1.2x coin-days weight or
 *   unvested 15-day LossMining rewards in the user's connected wallet.
 * - Enhances X tweets mentioning listed `$TICKER`s or `0x...` addresses with a 1-click Side Panel chip.
 */
(() => {
  const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
  const ADDR_RE = /(?<![0-9a-fA-F])(0x[0-9a-fA-F]{40})(?![0-9a-fA-F])/g;
  const SYM_RE = /(?:^|[^A-Za-z0-9_])\$([A-Za-z][A-Za-z0-9]{1,11})\b/g;

  const BSC_BASES = new Set([
    '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c',
    '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d',
    '0x55d398326f99059ff775485246999027b3197955',
    '0xe9e7cea3dedca5984780bafc599bd69add087d56',
  ]);

  const YAHOO_FUTURES = {
    'GC=F': 'XAU',
    'PL=F': 'XPT',
    'PA=F': 'XPD',
    'HG=F': 'XCU',
    'EURUSD=X': 'EUR',
    'GBPUSD=X': 'GBP',
    'AUDUSD=X': 'AUD',
    'NZDUSD=X': 'NZD',
  };

  let radarState = { enabled: false, index: null, siteUrl: 'https://ours.meme', incentiveHoldings: [] };
  let lastUrl = '';
  let floatingEl = null;

  const SHADOW_STYLES = `
    :host {
      all: initial;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    .ours-radar-floating-wrap {
      position: fixed;
      right: 18px;
      bottom: 18px;
      z-index: 2147483640;
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 7px;
      max-width: min(440px, calc(100vw - 32px));
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    .ours-radar-guardrail {
      padding: 8px 12px;
      border-radius: 12px;
      background: rgba(24, 16, 6, 0.96);
      border: 1px solid #f59e0b;
      color: #fde68a;
      font-size: 12px;
      font-weight: 600;
      line-height: 1.45;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5);
    }
    .ours-radar-floating {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 6px 8px 6px 12px;
      border-radius: 999px;
      background: rgba(11, 14, 20, 0.96);
      border: 1px solid #ffd21f;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
    }
    .ours-radar-floating-btn {
      all: unset;
      cursor: pointer;
      color: #ffd21f;
      font-size: 12.5px;
      font-weight: 700;
      letter-spacing: 0.01em;
      white-space: nowrap;
    }
    .ours-radar-floating-btn:hover {
      color: #ffe26a;
    }
    .ours-radar-floating-close {
      all: unset;
      cursor: pointer;
      width: 20px;
      height: 20px;
      border-radius: 999px;
      display: grid;
      place-items: center;
      color: #9ca3af;
      font-size: 14px;
    }
    .ours-radar-floating-close:hover {
      background: rgba(255, 255, 255, 0.1);
      color: #ffffff;
    }
    .ours-radar-chip-row {
      margin-top: 8px;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
    }
    .ours-radar-chip {
      all: unset;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      padding: 3px 10px;
      border-radius: 999px;
      background: rgba(255, 210, 31, 0.12);
      border: 1px solid rgba(255, 210, 31, 0.55);
      color: #ffd21f;
      font-size: 12px;
      font-weight: 700;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      transition: background 0.15s ease;
    }
    .ours-radar-chip:hover {
      background: rgba(255, 210, 31, 0.24);
    }
    .ours-radar-chip-warn {
      display: inline-flex;
      align-items: center;
      padding: 3px 9px;
      border-radius: 999px;
      background: rgba(245, 158, 11, 0.15);
      border: 1px solid rgba(245, 158, 11, 0.55);
      color: #fbbf24;
      font-size: 11.5px;
      font-weight: 600;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
  `;

  function createClosedShadowContainer(hostAttr) {
    const host = document.createElement('div');
    host.setAttribute(hostAttr, '1');
    const shadow = host.attachShadow({ mode: 'closed' });
    const styleEl = document.createElement('style');
    styleEl.textContent = SHADOW_STYLES;
    shadow.appendChild(styleEl);
    return { host, shadow };
  }

  function openInSidePanel(path) {
    chrome.runtime.sendMessage({ type: 'OURS_OPEN_SIDEPANEL', path }, () => {
      void chrome.runtime.lastError;
    });
  }

  function normalizeChartSym(raw) {
    if (!raw) return null;
    let sym = decodeURIComponent(String(raw)).trim().toUpperCase();
    if (YAHOO_FUTURES[sym]) return YAHOO_FUTURES[sym];
    if (sym.includes(':')) sym = sym.split(':').pop();
    if (sym.includes('-')) {
      const parts = sym.split('-');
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

  function matchAddr(addr) {
    const lower = addr.toLowerCase();
    if (lower === ZERO_ADDR) return null;
    const hit = radarState.index?.byAddress?.[lower];
    if (hit) {
      const path = hit.coinMargined ? `/coin/${encodeURIComponent(hit.slug)}` : `/trade/${encodeURIComponent(hit.slug)}`;
      return { matched: true, market: hit, path };
    }
    return { matched: false, tokenAddress: addr, path: `/create/import?token=${addr}` };
  }

  function matchSym(sym) {
    const upper = sym.toUpperCase();
    const hit = radarState.index?.bySymbol?.[upper] || radarState.index?.byUnder?.[upper];
    if (!hit) return null;
    const path = hit.coinMargined ? `/coin/${encodeURIComponent(hit.slug)}` : `/trade/${encodeURIComponent(hit.slug)}`;
    return { matched: true, market: hit, path };
  }

  function findIncentiveGuardrail(match) {
    const holdings = radarState.incentiveHoldings;
    if (!match || !Array.isArray(holdings) || holdings.length === 0) return null;
    const targetToken = String(match.market?.token || match.tokenAddress || '').toLowerCase();
    const targetSym = String(match.market?.sym || '').toUpperCase();
    const targetSlug = String(match.market?.slug || '').toLowerCase();

    for (const h of holdings) {
      if (!h) continue;
      const hToken = String(h.token || '').toLowerCase();
      const hSym = String(h.sym || h.symbol || '').toUpperCase();
      const hSlug = String(h.slug || '').toLowerCase();
      const sameToken = targetToken && targetToken !== ZERO_ADDR && hToken === targetToken;
      const sameMarket = !targetToken && ((targetSlug && hSlug === targetSlug) || (targetSym && hSym === targetSym));
      if (!sameToken && !sameMarket) continue;

      const mult = Number(h.coinDaysMultiplier || 0);
      const unvested = Number(h.unvestedMiningTokens || 0);
      if (mult <= 0 && unvested <= 0) continue;

      const parts = [];
      if (mult > 0) parts.push(`${mult.toFixed(2)}x coin-days`);
      if (unvested > 0) {
        const fmt = unvested >= 1000 ? `${(unvested / 1000).toFixed(1)}K` : unvested.toFixed(1);
        parts.push(`${fmt} unvested mining`);
      }
      return `⚠️ Anti-Sell Guard: This wallet holds ${parts.join(' + ')}. Selling or transferring spot resets 100% of coin-days and slashes 50% of unvested LossMining rewards!`;
    }
    return null;
  }

  function renderFloatingPill(match) {
    if (floatingEl) {
      floatingEl.remove();
      floatingEl = null;
    }
    if (!match) return;

    const { host, shadow } = createClosedShadowContainer('data-ours-radar-host');
    const wrap = document.createElement('div');
    wrap.className = 'ours-radar-floating-wrap';

    const guardText = findIncentiveGuardrail(match);
    if (guardText) {
      const guardBanner = document.createElement('div');
      guardBanner.className = 'ours-radar-guardrail';
      guardBanner.textContent = guardText;
      wrap.appendChild(guardBanner);
    }

    const pill = document.createElement('div');
    pill.className = 'ours-radar-floating';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ours-radar-floating-btn';
    if (match.matched) {
      const m = match.market;
      const aprText = m.lpApr > 0 ? ` · LP ${Math.round(m.lpApr)}% APR` : '';
      const displaySym = m.official && m.under ? m.under : m.sym;
      btn.textContent = `⚡ OURS ${m.maxLev || 50}x · ${displaySym}${aprText} · 0-Gas Side Panel`;
    } else {
      const shortAddr = `${match.tokenAddress.slice(0, 6)}…${match.tokenAddress.slice(-4)}`;
      btn.textContent = `⚡ Launch 50x OLP Market for ${shortAddr} on OURS`;
    }
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openInSidePanel(match.path);
    });

    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'ours-radar-floating-close';
    close.textContent = '×';
    close.title = 'Hide';
    close.addEventListener('click', () => host.remove());

    pill.append(btn, close);
    wrap.appendChild(pill);
    shadow.appendChild(wrap);
    document.body.appendChild(host);
    floatingEl = host;
  }

  function resolveCurrentPageMatch() {
    const href = location.href;
    const host = location.hostname.toLowerCase();

    if (host === 'pancakeswap.finance' || host.endsWith('.pancakeswap.finance')) {
      const u = new URL(href);
      const candidates = [
        u.searchParams.get('outputCurrency'),
        u.searchParams.get('inputCurrency'),
        ...[...href.matchAll(ADDR_RE)].map((m) => m[1]),
      ].filter(Boolean);
      for (const c of candidates) {
        if (/^0x[0-9a-fA-F]{40}$/.test(c) && !BSC_BASES.has(c.toLowerCase())) {
          return matchAddr(c);
        }
      }
      return null;
    }

    if (host === 'tradingview.com' || host.endsWith('.tradingview.com')) {
      const u = new URL(href);
      const qSym = normalizeChartSym(u.searchParams.get('symbol'));
      if (qSym) return matchSym(qSym);
      const m = /\/symbols\/([^/?#]+)/i.exec(u.pathname);
      if (m) {
        const s = normalizeChartSym(m[1]);
        if (s) return matchSym(s);
      }
      return null;
    }

    if (host === 'finance.yahoo.com') {
      const m = /\/quote\/([^/?#]+)/i.exec(location.pathname);
      if (m) {
        const s = normalizeChartSym(m[1]);
        if (s) return matchSym(s);
      }
      return null;
    }

    const urlMatches = [...href.matchAll(ADDR_RE)];
    if (urlMatches.length > 0) {
      return matchAddr(urlMatches[0][1]);
    }
    return null;
  }

  function checkUrlToken(force = false) {
    if (!radarState.enabled || !radarState.index) return;
    if (!force && location.href === lastUrl) return;
    lastUrl = location.href;
    renderFloatingPill(resolveCurrentPageMatch());
  }

  function scanTweets() {
    if (!radarState.enabled || !radarState.index) return;
    const host = location.hostname;
    if (host !== 'x.com' && host !== 'twitter.com') return;

    const articles = document.querySelectorAll('article[data-testid="tweet"]:not([data-ours-scanned])');
    for (const article of articles) {
      article.setAttribute('data-ours-scanned', '1');
      const textEl = article.querySelector('[data-testid="tweetText"]');
      if (!textEl) continue;
      const text = textEl.textContent || '';

      let bestMatch = null;
      for (const m of text.matchAll(ADDR_RE)) {
        bestMatch = matchAddr(m[1]);
        if (bestMatch) break;
      }
      if (!bestMatch) {
        for (const m of text.matchAll(SYM_RE)) {
          bestMatch = matchSym(m[1]);
          if (bestMatch) break;
        }
      }
      if (!bestMatch) continue;

      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'ours-radar-chip';
      const disp = bestMatch.matched
        ? (bestMatch.market.official && bestMatch.market.under ? bestMatch.market.under : bestMatch.market.sym)
        : '';
      chip.textContent = bestMatch.matched
        ? `⚡ OURS ${bestMatch.market.maxLev || 50}x · $${disp}`
        : `⚡ Launch 50x Market on OURS`;
      chip.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        openInSidePanel(bestMatch.path);
      });

      const { host, shadow } = createClosedShadowContainer('data-ours-tweet-host');
      const bar = document.createElement('div');
      bar.className = 'ours-radar-chip-row';
      bar.appendChild(chip);

      const guardText = findIncentiveGuardrail(bestMatch);
      if (guardText) {
        const warnChip = document.createElement('span');
        warnChip.className = 'ours-radar-chip-warn';
        warnChip.textContent = '🛡️ OURS Anti-Sell Guard Active';
        warnChip.title = '🛡️ OURS Anti-Sell Guard Active';
        bar.appendChild(warnChip);
      }

      shadow.appendChild(bar);
      textEl.insertAdjacentElement('afterend', host);
    }
  }

  let debounceTimer = null;
  function scheduleScan() {
    if (debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      checkUrlToken(false);
      scanTweets();
    }, 350);
  }

  chrome.runtime.sendMessage({ type: 'OURS_GET_RADAR_INDEX' }, (res) => {
    if (chrome.runtime.lastError || !res?.ok || !res.enabled) return;
    radarState = res;
    checkUrlToken(true);
    scanTweets();

    const observer = new MutationObserver(scheduleScan);
    observer.observe(document.documentElement, { childList: true, subtree: true });
  });
})();
