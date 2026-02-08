// Discord Token Detection and DexScreener Integration Module
// Detects standalone Solana token addresses in messages and fetches data from DexScreener

const { EmbedBuilder } = require('discord.js');
const axios = require('axios');

// Solana base58 address: must be standalone (not embedded in URLs/words)
const solanaAddressRegex = /(?<![/\w])[1-9A-HJ-NP-Za-km-z]{32,44}(?![/\w])/g;

// Token cache to store data for previously queried tokens
const tokenCache = new Map();
const CACHE_EXPIRATION = 30 * 60 * 1000; // 30 minutes

const DEXSCREENER_HEADERS = {
  'Accept': 'application/json',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
};

// Normalize different DexScreener response formats into a pairs array
function normalizeTokenData(data) {
  if (Array.isArray(data)) return data;
  if (data && data.pairs && Array.isArray(data.pairs)) return data.pairs;
  return null;
}

// Cache a successful result
function cacheResult(cacheKey, data) {
  tokenCache.set(cacheKey, { data, timestamp: Date.now() });
}

// Fetch token info from DexScreener with a primary + one fallback endpoint
async function fetchTokenInfo(tokenAddress) {
  try {
    console.log(`Fetching DexScreener info for token: ${tokenAddress}`);

    // Check cache first
    const cacheKey = tokenAddress.toLowerCase();
    const cachedData = tokenCache.get(cacheKey);
    if (cachedData && (Date.now() - cachedData.timestamp < CACHE_EXPIRATION)) {
      console.log(`Using cached data for token: ${tokenAddress}`);
      return cachedData.data;
    }

    // Primary endpoint: token-pairs v1
    try {
      const response = await axios.get(
        `https://api.dexscreener.com/token-pairs/v1/solana/${tokenAddress}`,
        { headers: DEXSCREENER_HEADERS, timeout: 5000 }
      );
      const pairs = normalizeTokenData(response.data);
      if (pairs && pairs.length > 0) {
        console.log(`Found ${pairs.length} pairs from primary endpoint`);
        cacheResult(cacheKey, pairs);
        return pairs;
      }
    } catch (error) {
      console.error('Primary endpoint failed:', error.message);
    }

    // Fallback endpoint: v2 pairs
    try {
      const response = await axios.get(
        `https://api.dexscreener.com/v2/pairs/solana/${tokenAddress}`,
        { headers: DEXSCREENER_HEADERS, timeout: 5000 }
      );
      const pairs = normalizeTokenData(response.data);
      if (pairs && pairs.length > 0) {
        console.log(`Found ${pairs.length} pairs from fallback endpoint`);
        cacheResult(cacheKey, pairs);
        return pairs;
      }
    } catch (error) {
      console.error('Fallback endpoint failed:', error.message);
    }

    console.log('No token data found');
    return null;
  } catch (error) {
    console.error('Error in fetchTokenInfo:', error.message);
    return null;
  }
}

// Periodically clean up expired cache entries
function cleanupTokenCache() {
  const now = Date.now();
  let expiredCount = 0;
  tokenCache.forEach((value, key) => {
    if (now - value.timestamp > CACHE_EXPIRATION) {
      tokenCache.delete(key);
      expiredCount++;
    }
  });
  if (expiredCount > 0) {
    console.log(`Cleaned up ${expiredCount} expired token cache entries`);
  }
}
setInterval(cleanupTokenCache, 60 * 60 * 1000);

// Create a rich embed for token info
function createTokenInfoEmbed(tokenData) {
  try {
    if (!tokenData || !Array.isArray(tokenData) || tokenData.length === 0) {
      throw new Error('Invalid token data format');
    }

    // Sort pairs by liquidity (highest first)
    const sortedPairs = [...tokenData].sort((a, b) => {
      const liqA = a.liquidity?.usd ? parseFloat(a.liquidity.usd) : 0;
      const liqB = b.liquidity?.usd ? parseFloat(b.liquidity.usd) : 0;
      return liqB - liqA;
    });

    const mainPair = sortedPairs[0];
    if (!mainPair) throw new Error('No valid pairs found');

    const tokenName = mainPair.baseToken?.name || 'Unknown Token';
    const tokenSymbol = mainPair.baseToken?.symbol || 'UNKNOWN';
    const tokenAddress = mainPair.baseToken?.address || 'Unknown';

    const totalVolume = sortedPairs.reduce((sum, pair) => {
      return sum + (pair.volume?.h24 ? parseFloat(pair.volume.h24) : 0);
    }, 0);

    const priceUsd = mainPair.priceUsd ? parseFloat(mainPair.priceUsd) : 0;
    const priceChange = mainPair.priceChange?.h24 ? parseFloat(mainPair.priceChange.h24) : null;
    const marketCap = mainPair.marketCap ? parseFloat(mainPair.marketCap) : 0;
    const fdv = mainPair.fdv ? parseFloat(mainPair.fdv) : marketCap;
    const liquidity = mainPair.liquidity?.usd ? parseFloat(mainPair.liquidity.usd) : 0;

    let embedColor = '#808080';
    if (priceChange !== null) {
      embedColor = priceChange >= 0 ? '#00FF00' : '#FF0000';
    }

    const embed = new EmbedBuilder()
      .setColor(embedColor)
      .setTitle(`${tokenName} (${tokenSymbol}) ${priceChange >= 0 ? '📈' : '📉'}`)
      .setURL(`https://dexscreener.com/solana/${tokenAddress}`)
      .setDescription(`**Solana @ ${mainPair.dexId || 'PumpSwap'}**`);

    if (mainPair.info?.imageUrl) {
      embed.setThumbnail(mainPair.info.imageUrl);
    }

    const priceChangeEmoji = priceChange === null ? '⚪' : (priceChange >= 0 ? '🟢' : '🔴');
    embed.addFields(
      { name: '💰 USD', value: `\`$${priceUsd.toFixed(6)}\``, inline: true },
      { name: '24H', value: `${priceChangeEmoji} \`${priceChange !== null ? `${priceChange.toFixed(1)}%` : 'N/A'}\``, inline: true },
      { name: '\u200B', value: '\u200B', inline: true },
    );

    embed.addFields(
      { name: '💎 FDV', value: `\`$${formatNumber(fdv)}\``, inline: false },
      { name: '💧 Liq', value: `\`$${formatNumber(liquidity)}\`${liquidity > 0 ? ` [x${Math.round(fdv / liquidity)}]` : ''}`, inline: true },
      { name: '📊 Vol', value: `\`$${formatNumber(totalVolume)}\``, inline: true },
      { name: '⏰ Age', value: getAgeDisplay(mainPair), inline: true },
    );

    // Transaction info
    if (mainPair.txns?.h24 && typeof mainPair.txns.h24 === 'object') {
      const buys = parseInt(mainPair.txns.h24.buys || 0);
      const sells = parseInt(mainPair.txns.h24.sells || 0);
      const totalTxs = buys + sells;
      if (totalTxs > 0) {
        embed.addFields(
          { name: '👥 24h Transactions', value: `\`${totalTxs}\` (🟢 ${buys} buys, 🔴 ${sells} sells)`, inline: false }
        );
      }
    }

    // Token address
    embed.addFields(
      { name: '🔑 Token Address', value: `\`${tokenAddress}\``, inline: false }
    );

    // Links section
    let linksSection = `[DEX](https://dexscreener.com/solana/${tokenAddress})`;

    if (mainPair.info) {
      if (Array.isArray(mainPair.info.websites)) {
        for (const website of mainPair.info.websites) {
          if (website?.url) linksSection += ` • [${website.label || 'Web'}](${website.url})`;
        }
      }
      if (Array.isArray(mainPair.info.socials)) {
        for (const social of mainPair.info.socials) {
          if (social?.url && social?.type) {
            linksSection += ` • [${social.type.charAt(0).toUpperCase() + social.type.slice(1)}](${social.url})`;
          }
        }
      }
    }

    embed.addFields({ name: '🔗 Links', value: linksSection });
    embed.setFooter({ text: `Total Pairs: ${sortedPairs.length} | Data from DexScreener` });

    return embed;
  } catch (error) {
    console.error('Error creating token info embed:', error);

    // Fallback embed
    const tokenAddress = tokenData?.[0]?.baseToken?.address || 'Unknown';
    const tokenName = tokenData?.[0]?.baseToken?.name || 'Unknown Token';
    const tokenSymbol = tokenData?.[0]?.baseToken?.symbol || '???';

    return new EmbedBuilder()
      .setColor('#FF9900')
      .setTitle(`${tokenName} (${tokenSymbol})`)
      .setDescription('Found token data but encountered an error creating the detailed view.')
      .addFields(
        { name: 'Token Address', value: tokenAddress },
        { name: 'View on DexScreener', value: `[Click here](https://dexscreener.com/solana/${tokenAddress})` }
      );
  }
}

// Helper: format numbers with k/m/b suffixes
function formatNumber(num) {
  if (num >= 1_000_000_000) return (num / 1_000_000_000).toFixed(1) + 'B';
  if (num >= 1_000_000) return (num / 1_000_000).toFixed(1) + 'M';
  if (num >= 1_000) return (num / 1_000).toFixed(1) + 'K';
  return num.toFixed(0);
}

// Helper: display token age
function getAgeDisplay(pair) {
  if (!pair.pairCreatedAt) return '`N/A`';
  try {
    const timestamp = parseInt(pair.pairCreatedAt);
    if (isNaN(timestamp)) return '`N/A`';
    const diffMs = Date.now() - timestamp;
    const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));
    if (diffDays >= 30) return `\`${Math.floor(diffDays / 30)}mo\``;
    return `\`${diffDays}d\``;
  } catch (e) {
    return '`N/A`';
  }
}

// Discord message handler for token lookup
function setupTokenDetection(discordClient) {
  discordClient.on('messageCreate', async (message) => {
    if (message.author.bot) return;

    const matches = message.content.match(solanaAddressRegex);
    if (!matches || matches.length === 0) return;

    // Only process the first match
    let tokenAddress = matches[0];
    if (tokenAddress.length < 32 || tokenAddress.length > 44) return;

    console.log(`Potential Solana token address found: ${tokenAddress}`);
    message.channel.sendTyping();

    const tokenData = await fetchTokenInfo(tokenAddress);
    if (tokenData) {
      try {
        const embed = createTokenInfoEmbed(tokenData);
        await message.reply({ embeds: [embed] });
      } catch (error) {
        console.error('Error sending token embed:', error.message);
        await message.reply({
          content: `Found token info but hit an error displaying it. View directly: https://dexscreener.com/solana/${tokenAddress}`
        });
      }
    }
  });
}

module.exports = {
  fetchTokenInfo,
  createTokenInfoEmbed,
  setupTokenDetection,
  cleanupTokenCache,
  formatNumber,
  getAgeDisplay,
  solanaAddressRegex
};
