# Brunhilde

A feature-rich Discord bot built for **DLMM copy trading communities** on Solana. Brunhilde combines an AI assistant, trade feed monitoring, performance analytics, token lookups, and image generation into a single bot.

## Features

### AI Assistant
- **@mention chat** powered by GPT-4o-mini with a custom personality
- **Per-user memory** — remembers facts, preferences, and traits across conversations
- **Channel context** — maintains a 7-day rolling conversation history per channel
- **Natural ratio detection** — understands ratio questions in plain English

### Trade Monitoring
- **Feed monitoring** — watches a DLMM trade feed channel for closed positions
- **High-profit alerts** — posts celebration embeds when trades exceed a configurable threshold
- **Escalating thresholds** — each alert must beat the previous one (resets daily at midnight Eastern)
- **Automated daily summaries** — performance charts with cumulative P/L and SOL gains
- **Weekly/monthly summaries** — on-demand via slash commands

### Token Lookup
- **Auto-detection** — detects Solana token addresses in messages and fetches data from DexScreener
- **Rich embeds** — price, FDV, liquidity, volume, age, transaction counts, and social links
- **Smart caching** — 30-minute cache to avoid redundant API calls

### Utilities
- **SOL price status** — bot presence shows live SOL price (updates every 5 minutes)
- **Ratio calculator** — calculate safe/normal/risky copy trading ratios with visual charts
- **Image generation** — AI image creation via OpenAI gpt-image-1 with per-user cooldowns
- **Message forwarding** — forward messages between servers via Discord webhooks

## Commands

| Command | Access | Description |
|---------|--------|-------------|
| `/ratio-calculate` | Everyone | Calculate copy trading ratios |
| `/ratio-help` | Everyone | Guide for the ratio calculator |
| `/sol-price` | Everyone | Current SOL price and 24h change |
| `/create-image` | Everyone | Generate an AI image (10min cooldown) |
| `/my-memories` | Everyone | See what the bot remembers about you |
| `/forget` | Everyone | Delete stored memories by keyword or all |
| `/setup-feed-monitor` | Admin | Configure trade feed monitoring |
| `/force-summary` | Admin | Generate a custom-period summary |
| `/weekly-summary` | Admin | 7-day performance summary |
| `/monthly-summary` | Admin | 30-day performance summary |
| `/db-stats` | Admin | Trade database statistics |
| `/sync-database` | Admin | Backfill historical trades |
| `/setup-forwarding` | Admin | Configure message forwarding |
| `/toggle-forwarding` | Admin | Enable/disable forwarding |
| `/forwarding-status` | Admin | Check forwarding config |

## Setup

### Prerequisites

- [Node.js](https://nodejs.org/) v18 or higher
- A [Discord bot application](https://discord.com/developers/applications) with:
  - `MESSAGE CONTENT` intent enabled
  - `SERVER MEMBERS` intent enabled
  - Bot invited with `applications.commands` and `bot` scopes
- An [OpenAI API key](https://platform.openai.com/api-keys)

### Installation

```bash
# Clone the repository
git clone https://github.com/YOUR_USERNAME/brunhilde.git
cd brunhilde

# Install dependencies
npm install

# Copy the example env file and fill in your values
cp .env.example .env
```

### Configuration

Edit your `.env` file:

```env
# Required
BOT_TOKEN=your_discord_bot_token
OPENAI_API_KEY=your_openai_api_key

# Optional — guild commands update instantly, global commands take up to 1 hour
GUILD_ID=your_server_id

# Comma-separated Discord user IDs for admin commands
ADMIN_USER_IDS=123456789,987654321

# Comma-separated channel IDs where AI tracks conversation context
TRACKED_CHANNELS=111111111111111111,222222222222222222
```

### Running

```bash
# Production
npm start

# Development (auto-restart on file changes)
npm run dev
```

### First-Time Setup

1. Start the bot and wait for `Bot is online as ...` in the console
2. Run `/setup-feed-monitor` to configure trade feed monitoring (admin only)
3. Run `/sync-database` to backfill historical trades if needed
4. The bot will automatically:
   - Show SOL price in its status
   - Detect Solana token addresses and reply with DexScreener data
   - Respond to @mentions with AI
   - Post daily summaries at midnight Eastern

## Architecture

```
brunhilde/
  hilde.js          Main bot — commands, AI, trade processing, charts
  database.js       Trade database (better-sqlite3) with hourly aggregation
  token-module.js   DexScreener token lookup and embed generation
  config.json       Runtime config (feed monitors, forwarding) — auto-managed
  .env              Your secrets (not committed)
  .env.example      Template for .env
```

### Databases

The bot creates two SQLite databases automatically:

- **`data/trades.db`** — trade history and hourly stats (via `better-sqlite3`)
- **`ai_agent.db`** — user memories and conversation context (via `sqlite3`)

Both are excluded from git via `.gitignore`.

## Customization

### AI Personality

Edit the `personality` constant in `hilde.js` to change how the bot responds. The default personality is "Brunhilde", a knowledgeable and witty DLMM trading assistant.

### Trade Feed Format

The bot parses trade messages matching this pattern:
```
[HH:MM:SS:XXXX] User NNNN closed a position in [TOKEN/SOL](url) ( (±X.XX SOL) | ±X.XX%)
```
Modify the `closedPositionRegex` in `processTradeMessage()` if your feed uses a different format.

### Cooldowns

| Cooldown | Default | Variable |
|----------|---------|----------|
| Image generation | 10 minutes | `IMAGE_COOLDOWN_MS` |
| AI mentions | 15 seconds | `AI_MENTION_COOLDOWN_MS` |
| High-profit alerts | 1 hour | `HIGH_PROFIT_THROTTLE_MS` |

## License

MIT
