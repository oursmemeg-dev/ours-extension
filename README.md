# OURS Radar & 0-Gas Perp Terminal (`ours-extension` v1.1.0)

Official **Chrome Manifest V3** browser extension for **[OURS (`ours.meme`)](https://ours.meme)** — pairing seamlessly with `ours-mcp` and `/agent` non-custodial 0-Gas `TradingSession` keys.

## Key Capabilities

1. **Built-In ~250ms 0-Gas Side Panel Trading & Liquidation Rescue**:
   - Pair a non-custodial `TradingSession` key in 1 click on `ours.meme/agent` (private key stays strictly inside `chrome.storage.local` `TRUSTED_CONTEXTS`; on-chain `TradingSessionRegistry` prohibits withdrawals or third-party transfers).
   - Open Long / Short market or TP/SL orders in ~250ms with `0 BNB` gas directly inside Chrome's native **Side Panel** (`Alt+O`), close positions in 1 click, or top up margin (`+$25` / `+$50`) straight from `SequencerVault`.
   - Interactive desktop notifications (`<= 5%` liquidation buffer) include **`⚡ 0-Gas Close All`** and **`🛡️ Top Up $50 from Vault`** rescue buttons.
2. **1-Click Web Wallet & Session Sync (`content-ours-bridge.js`)**:
   - Automatically syncs wallet address, network, and read/session credentials from `ours.meme/agent` in 1 click — zero manual address or API-key copy-pasting.
3. **Anti-Sell Coin-Days & LossMining Guardrail + Claimable Summary**:
   - Surfaces a live warning banner on **DexScreener, GMGN, PancakeSwap, BscScan, and X** whenever you open a project token on which your wallet holds active **7-day `1.2x` compounding coin-days weight** or **unvested 15-day `LossMining` rewards** (reminding you that selling/transferring resets 100% of coin-days and slashes 50% of unvested mining rewards).
   - Aggregates claimable USDC holder dividends, vested mining tokens, and funding fees in the Popup & Side Panel.
4. **Multi-Asset & RWA Radar + Session Clock + Universal Lookup**:
   - Detects `0x...` BSC tokens and `$TICKER`s across **X / Twitter, DexScreener, GMGN, PancakeSwap, BscScan, TradingView, and Yahoo Finance** (`BTC`, `ETH`, `BNB`, `SOL`, `24/7 XAU`, and isolated `OLP`/`OLV` Meme pools).
   - Displays live RWA trading-session status (`24x7`, `us_equity`, `rwa_24x5`) with exact next open/close countdowns, universal right-click selection lookup (`⚡ Open in OURS Side Panel`), and 1-click `?ref=0x...` referral share copy.

## Load Unpacked in Chrome / Edge / Brave / Arc (3 Steps)

1. Open `chrome://extensions` in your browser.
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select this `ours-extension` directory.

## Development & Packaging

```bash
npm run icons   # Regenerate icons/icon16.png, icon48.png, icon128.png
npm run pack    # Build deterministic dist/ours-extension-v1.1.0.zip
```

## Links & Security

- **Repository**: [https://github.com/oursmemeg-dev/ours-extension](https://github.com/oursmemeg-dev/ours-extension)
- **Protocol**: Ours v1 (`OLP` single-market pools & `OLV` project-shared liquidity vaults)
- **Security Contact**: `oursmemeg@gmail.com` or [https://ours.meme/help](https://ours.meme/help)
