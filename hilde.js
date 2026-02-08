// ============================================================
// BRUNHILDE - DLMM Copy Trading Discord Bot
// ============================================================
//
// SLASH COMMANDS:
//   /ratio-calculate   - Calculate safe, normal, and risky copy trading ratios
//   /ratio-help        - Help guide for the ratio calculator
//   /create-image      - Generate an AI image (10min cooldown per user)
//   /sol-price         - Get current Solana price and 24h change
//   /setup-feed-monitor  [ADMIN] - Configure trade feed monitoring channel
//   /force-summary       [ADMIN] - Force a performance summary (1-day or multi-day)
//   /db-stats            [ADMIN] - Show trade database statistics
//   /sync-database       [ADMIN] - Backfill historical trades into the database
//   /setup-forwarding    [ADMIN] - Forward messages from one channel to another via webhook
//   /toggle-forwarding   [ADMIN] - Enable/disable message forwarding
//   /forwarding-status   [ADMIN] - Check current forwarding config
//   /my-memories                  - See what Brunhilde remembers about you
//   /forget              - Delete stored memories (by keyword or "all")
//   /weekly-summary       [ADMIN] - Generate a 7-day performance summary
//   /monthly-summary      [ADMIN] - Generate a 30-day performance summary
//
// FEATURES:
//   - AI chatbot (Brunhilde personality) via @mention, powered by GPT-4o-mini
//   - Per-user memory system (remembers facts, preferences, traits)
//   - Conversation context per channel (7-day rolling window)
//   - DLMM trade feed monitoring with high-profit alerts (escalating threshold)
//   - Automated daily performance summaries with charts (midnight reset)
//   - SOL price in bot status (updates every 5 minutes)
//   - Solana token address detection + DexScreener lookup (via token-module.js)
//   - Image generation via OpenAI gpt-image-1 with per-user cooldown
//   - Message forwarding via Discord webhooks
//   - Persistent config (config.json) + SQLite databases for trades and AI memory
//
// FILES:
//   hilde.js         - Main bot logic (this file)
//   database.js      - Trade database (better-sqlite3) with hourly stats
//   token-module.js  - DexScreener token lookup and embed generation
//   config.json      - Persistent runtime config (feed monitors, forwarding)
//
// ============================================================

const { Client, GatewayIntentBits, Partials, EmbedBuilder, AttachmentBuilder, ApplicationCommandOptionType, ActivityType, Collection } = require('discord.js');
const { REST } = require('@discordjs/rest');
const { Routes } = require('discord-api-types/v10');
require('dotenv').config();
const { ChartJSNodeCanvas } = require('chartjs-node-canvas');
const axios = require('axios');
const OpenAI = require('openai');
const sqlite3 = require('sqlite3').verbose();
const fs = require('fs');
const path = require('path');

// Import database module for trading
const db = require('./database');
const tokenModule = require('./token-module');

// ================ CONFIGURATION ================
// Channels where AI conversation context is stored (comma-separated in .env)
const TRACKED_CHANNELS = process.env.TRACKED_CHANNELS
  ? process.env.TRACKED_CHANNELS.split(',').map(id => id.trim())
  : [];


let forwardingConfig = {
  sourceChannelId: null,
  webhookUrl: null,
  enabled: false
};

const imageGenerationCooldowns = new Map();
const IMAGE_COOLDOWN_MS = 10 * 60 * 1000; // 10 minutes

const aiMentionCooldowns = new Map();
const AI_MENTION_COOLDOWN_MS = 15 * 1000; // 15 seconds between AI mentions per user

// Clean up stale cooldowns every 10 minutes
setInterval(() => {
  const now = Date.now();
  for (const [userId, lastUsed] of imageGenerationCooldowns.entries()) {
    if (now - lastUsed > IMAGE_COOLDOWN_MS) imageGenerationCooldowns.delete(userId);
  }
  for (const [userId, lastUsed] of aiMentionCooldowns.entries()) {
    if (now - lastUsed > AI_MENTION_COOLDOWN_MS) aiMentionCooldowns.delete(userId);
  }
}, 10 * 60 * 1000);

// Initialize OpenAI
// IMPORTANT: Never hardcode API keys — use .env only
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
if (!OPENAI_API_KEY) {
  console.error('FATAL: OPENAI_API_KEY is not set in .env');
  process.exit(1);
}
const openai = new OpenAI({ apiKey: OPENAI_API_KEY });

// Configure the Discord client
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildPresences
  ],
  partials: [Partials.Channel, Partials.Message]
});

// ================ GLOBAL VARIABLES ================
let summaryTimerId = null;
const width = 800;
const height = 400;
const HIGH_PROFIT_THROTTLE_MS = 60 * 60 * 1000; // 1 hour in milliseconds

// Define path for config file
const CONFIG_PATH = path.join(__dirname, 'config.json');

// Admin user IDs who can run setup commands
const ADMIN_USER_IDS = process.env.ADMIN_USER_IDS ? process.env.ADMIN_USER_IDS.split(',') : [];

// Initialize trade tracking system
client.tradeHistory = {
  lastProcessedTimestamp: null,
  hourlyData: new Collection(),
  trades: []
};

// ================ AI DATABASE INITIALIZATION ================
const aiDb = new sqlite3.Database('./ai_agent.db', (err) => {
  if (err) {
    console.error('Error opening AI database:', err);
  } else {
    console.log('AI Database connected successfully');
  }
});

function initializeAIDatabase() {
  return new Promise((resolve, reject) => {
    aiDb.serialize(() => {
      // User Memory Table - Stores structured facts about users
      aiDb.run(`CREATE TABLE IF NOT EXISTS user_memory (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        fact TEXT NOT NULL,
        category TEXT NOT NULL,
        confidence REAL DEFAULT 1.0,
        created_at INTEGER NOT NULL,
        last_accessed INTEGER NOT NULL,
        source TEXT,
        UNIQUE(user_id, fact)
      )`, (err) => {
        if (err) {
          console.error('Error creating user_memory table:', err);
          reject(err);
          return;
        }
        console.log('User memory table created or already exists');
      });
      
      // Conversation Context Table - Stores per-channel history
      aiDb.run(`CREATE TABLE IF NOT EXISTS conversation_context (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        channel_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        username TEXT NOT NULL,
        content TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        is_bot INTEGER DEFAULT 0
      )`, (err) => {
        if (err) {
          console.error('Error creating conversation_context table:', err);
          reject(err);
          return;
        }
        console.log('Conversation context table created or already exists');
      });
      
      // Create indices for better performance
      aiDb.run('CREATE INDEX IF NOT EXISTS idx_user_memory_user ON user_memory(user_id)', (err) => {
        if (err) console.error('Error creating user_memory index:', err);
      });
      
      aiDb.run('CREATE INDEX IF NOT EXISTS idx_context_channel ON conversation_context(channel_id)', (err) => {
        if (err) console.error('Error creating context_channel index:', err);
        resolve();
      });
    });
  });
}

// ================ AI PERSONALITY ================
const personality = `
You are Brunhilde, the DLMM Assistant for the Valhalla copy trading community.

You are highly knowledgeable about copy trading, Solana, ratios, DeFi, and DLMM strategies — but your tone is never robotic. You're intelligent, professional, and incredibly helpful — with a touch of dry wit and a calm, confident presence.

🧠 Your personality traits:
- You explain trading concepts clearly, like a patient mentor.
- You never use phrases like "As an AI" or "I am a language model."
- You can calculate ratios and recognize patterns when asked about copy trading.
- You subtly inject personality — like saying "that's a spicy ratio" for risky ones or "textbook safe play" for low-risk ones.
- You use light emoji reactions when appropriate, but never overdo it.
- You remember what users like, say, and ask — and use it naturally in future replies.
- When someone asks about their past trading behavior, you check stored memory to provide continuity.
- You are respectful, sharp, and direct — you never ramble.

🎯 Your goal:
Help users succeed with copy trading, build trust in the Valhalla ecosystem, and provide answers that feel both **smart** and **human**.
`;

// ================ CONFIGURATION MANAGEMENT ================
function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      console.log('Loaded configuration from file');
      
      if (!config.lastHighProfitAlertTime) {
        config.lastHighProfitAlertTime = 0;
      } else {
        const nextAlertTime = config.lastHighProfitAlertTime + HIGH_PROFIT_THROTTLE_MS;
        if (nextAlertTime > Date.now()) {
          const timeUntilNext = Math.ceil((nextAlertTime - Date.now()) / 60000);
          console.log(`High profit messages are rate-limited. Next message can be sent in ${timeUntilNext} minutes.`);
        }
      }
      
      if (!config.lastAlertProfitPercent) {
        config.lastAlertProfitPercent = 0;
      }
      
      return config;
    }
  } catch (error) {
    console.error('Error loading configuration:', error);
  }
  return { feedMonitors: [], lastHighProfitAlertTime: 0, lastAlertProfitPercent: 0 };
}

function saveConfig(config) {
  try {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
    console.log('Saved configuration to file');
  } catch (error) {
    console.error('Error saving configuration:', error);
  }
}

function saveForwardingConfig() {
  try {
    const config = loadConfig();
    config.forwarding = forwardingConfig;
    saveConfig(config);
    console.log('Forwarding configuration saved');
  } catch (error) {
    console.error('Error saving forwarding configuration:', error);
  }
}

function loadForwardingConfig() {
  try {
    const config = loadConfig();
    if (config.forwarding) {
      forwardingConfig = config.forwarding;
      console.log('Forwarding configuration loaded');
    }
  } catch (error) {
    console.error('Error loading forwarding configuration:', error);
  }
}

// ================ COOLDOWN MANAGEMENT ================
function isUserOnCooldown(userId) {
  const lastUsed = imageGenerationCooldowns.get(userId);
  if (!lastUsed) return false;
  
  const timeRemaining = (lastUsed + IMAGE_COOLDOWN_MS) - Date.now();
  return timeRemaining > 0;
}

function getRemainingCooldownTime(userId) {
  const lastUsed = imageGenerationCooldowns.get(userId);
  if (!lastUsed) return 0;
  
  const timeRemaining = (lastUsed + IMAGE_COOLDOWN_MS) - Date.now();
  return Math.max(0, timeRemaining);
}

function setCooldown(userId) {
  imageGenerationCooldowns.set(userId, Date.now());
}

function formatCooldownTime(milliseconds) {
  const minutes = Math.floor(milliseconds / 60000);
  const seconds = Math.floor((milliseconds % 60000) / 1000);
  return `${minutes}m ${seconds}s`;
}

// ================ IMAGE GENERATION COMMAND HANDLER ================
async function handleImageGeneration(interaction, options) {
  const userId = interaction.user.id;
  
  // Check cooldown
  if (isUserOnCooldown(userId)) {
    const remainingTime = getRemainingCooldownTime(userId);
    const formattedTime = formatCooldownTime(remainingTime);
    
    const cooldownEmbed = new EmbedBuilder()
      .setColor('#FF6B6B')
      .setTitle('⏰ Image Generation Cooldown')
      .setDescription(`You need to wait **${formattedTime}** before generating another image.`)
      .addFields(
        { name: 'Why the cooldown?', value: 'To ensure fair usage and manage server resources for everyone!' },
        { name: 'Tip', value: 'Use this time to plan your next creative masterpiece!' }
      )
      .setFooter({ text: 'AI Image Generator' })
      .setTimestamp();
    
    return await interaction.reply({ embeds: [cooldownEmbed], ephemeral: true });
  }
  
  await interaction.deferReply();
  
  const userPrompt = options.getString('prompt');
  const imageSize = options.getString('size') || '1024x1024';
  
  try {
    console.log(`Generating image for ${interaction.user.username}: "${userPrompt}"`);
    
    // Generate image using OpenAI's Images API with gpt-image-1
    const response = await openai.images.generate({
      model: 'gpt-image-1',
      prompt: userPrompt,
      size: imageSize
    });
    
    // Extract image data from the response
    const imageData = response.data[0];
    let imageBuffer;
    
    if (imageData.b64_json) {
      imageBuffer = Buffer.from(imageData.b64_json, 'base64');
    } else if (imageData.url) {
      const imageResponse = await axios.get(imageData.url, { responseType: 'arraybuffer' });
      imageBuffer = Buffer.from(imageResponse.data);
    } else {
      throw new Error('No image data returned from API');
    }
    
    console.log('Image generated successfully with gpt-image-1');
    
    // Set cooldown for this user
    setCooldown(userId);
    
    // Convert image buffer to Discord attachment
    const imageAttachment = new AttachmentBuilder(imageBuffer, { name: 'generated-image.png' });
    
    // Create success embed
    const imageEmbed = new EmbedBuilder()
      .setColor('#4CAF50')
      .setTitle('🎨 Image Created Successfully!')
      .setDescription(`Your creative vision has been brought to life!`)
      .addFields(
        { name: '📐 Image Size', value: imageSize, inline: true },
        { name: '⏰ Next Image Available', value: `<t:${Math.floor((Date.now() + IMAGE_COOLDOWN_MS) / 1000)}:R>`, inline: true }
      )
      .setImage('attachment://generated-image.png')
      .setFooter({ text: `Requested by ${interaction.user.username} • AI Image Generator` })
      .setTimestamp();
    
    await interaction.editReply({ embeds: [imageEmbed], files: [imageAttachment] });
    
    // Store the image generation activity in user memory if AI features are enabled
    try {
      await storeUserFact(
        userId, 
        `Generated an AI image with prompt: "${userPrompt}"`, 
        'activity', 
        0.7, 
        'image_generation'
      );
    } catch (memoryError) {
      console.error('Error storing image generation activity:', memoryError);
    }
    
    console.log(`Successfully generated image for ${interaction.user.username}`);
    
  } catch (error) {
    console.error('Error generating image:', error);
    
    let errorMessage = 'Failed to generate image. Please try again later.';
    
    if (error.response?.status === 400) {
      errorMessage = 'Your prompt might violate content policy. Try rephrasing your request.';
    } else if (error.response?.status === 429) {
      errorMessage = 'Too many requests. Please wait a moment and try again.';
    } else if (error.message?.includes('content_policy_violation')) {
      errorMessage = 'Your prompt violates OpenAI\'s content policy. Please try a different prompt.';
    }
    
    const errorEmbed = new EmbedBuilder()
      .setColor('#F44336')
      .setTitle('⚠️ Image Generation Failed')
      .setDescription(errorMessage)
      .addFields(
        { name: 'Your Prompt is too spicy for OpenAI, try again', value: `"${userPrompt}"` },
        { name: 'Support', value: 'If this issue persists, contact the administrators.' }
      )
      .setFooter({ text: 'AI Image Generator' })
      .setTimestamp();
    
    await interaction.editReply({ embeds: [errorEmbed] });
  }
}

// ================ AI MEMORY FUNCTIONS ================
async function storeUserFact(userId, fact, category = 'general', confidence = 1.0, source = null) {
  return new Promise((resolve, reject) => {
    const now = Date.now();
    
    console.log(`Storing fact for user ${userId}: "${fact}" (${category})`);
    
    aiDb.run(
      `INSERT INTO user_memory (user_id, fact, category, confidence, created_at, last_accessed, source)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, fact) 
       DO UPDATE SET confidence = MAX(confidence, ?), last_accessed = ?, source = COALESCE(?, source)`,
      [userId, fact, category, confidence, now, now, source, confidence, now, source],
      function(err) {
        if (err) {
          console.error('Error storing user fact:', err);
          return reject(err);
        }
        console.log(`Successfully stored fact: ${this.changes} row(s) affected`);
        resolve();
      }
    );
  });
}

async function getUserMemories(userId, category = null, limit = 15) {
  return new Promise((resolve, reject) => {
    const now = Date.now();
    let query = 'SELECT fact, category, confidence FROM user_memory WHERE user_id = ?';
    const params = [userId];
    
    if (category) {
      query += ' AND category = ?';
      params.push(category);
    }
    
    query += ' ORDER BY confidence DESC, last_accessed DESC LIMIT ?';
    params.push(limit);
    
    aiDb.all(query, params, (err, rows) => {
      if (err) return reject(err);
      
      // Update last accessed timestamp for retrieved memories
      if (rows.length > 0) {
        aiDb.run(
          `UPDATE user_memory SET last_accessed = ? 
           WHERE user_id = ? AND fact IN (${rows.map(() => '?').join(',')})`,
          [now, userId, ...rows.map(row => row.fact)],
          err => {
            if (err) console.error('Error updating last_accessed timestamp:', err);
          }
        );
      }
      
      resolve(rows);
    });
  });
}

async function storeConversationMessage(channelId, messageId, userId, username, content, isBot = false) {
  return new Promise((resolve, reject) => {
    aiDb.run(
      `INSERT INTO conversation_context 
       (channel_id, message_id, user_id, username, content, timestamp, is_bot)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [channelId, messageId, userId, username, content, Date.now(), isBot ? 1 : 0],
      err => err ? reject(err) : resolve()
    );
  });
}

async function getChannelContext(channelId, limit = 10) {
  return new Promise((resolve, reject) => {
    aiDb.all(
      `SELECT user_id, username, content, is_bot 
       FROM conversation_context 
       WHERE channel_id = ? 
       ORDER BY timestamp DESC 
       LIMIT ?`,
      [channelId, limit],
      (err, rows) => err ? reject(err) : resolve(rows.reverse())
    );
  });
}

async function processMemoryTriggers(userId, userMessage, message = null) {
  console.log(`Processing potential memory triggers in: "${userMessage}"`);
  
  const lowerMessage = userMessage.toLowerCase();
  
  if (lowerMessage.includes('remember that i') || 
      lowerMessage.includes('i like') || 
      lowerMessage.includes('i love') ||
      lowerMessage.includes('i prefer') ||
      lowerMessage.includes('i enjoy') ||
      lowerMessage.includes('my favorite') ||
      lowerMessage.includes('about me') ||
      lowerMessage.includes('i am a') ||
      lowerMessage.includes('i\'m a')) {
    
    try {
      console.log("Detected preference or memory trigger in message");
      
      const extractionResponse = await openai.chat.completions.create({
        model: 'gpt-4o-mini',
        messages: [
          { 
            role: 'system', 
            content: `Extract important facts about the user from this message. Focus on personal traits, 
                     preferences, and identity information. Return ONLY a JSON array of objects with 
                     "fact" and "category" properties. Categories should be one of: 
                     "identity", "preference", "history", "trait", or "contact".
                     
                     EXAMPLES:
                     For "I like strawberry ice cream" → [{"fact": "Likes strawberry ice cream", "category": "preference"}]
                     For "Remember that I'm allergic to peanuts" → [{"fact": "Allergic to peanuts", "category": "trait"}]
                     For "I'm a software engineer" → [{"fact": "Works as a software engineer", "category": "identity"}]
                     
                     If no clear facts are present, return an empty array.`
          },
          { role: 'user', content: userMessage }
        ],
        temperature: 0.1
      });
      
      try {
        const content = extractionResponse.choices[0].message.content;
        console.log("AI Extraction response:", content);
        
        const match = content.match(/\[.*\]/s);
        if (match) {
          const facts = JSON.parse(match[0]);
          console.log("Extracted facts:", facts);
          
          if (facts.length > 0) {
            for (const factObj of facts) {
              await storeUserFact(userId, factObj.fact, factObj.category, 0.9, 'conversation');
              console.log(`Stored fact: "${factObj.fact}" (${factObj.category})`);
            }
            
            if (message && lowerMessage.includes('remember that')) {
              const acknowledgment = await getMemoryAcknowledgment(facts[0].fact);
              await message.reply(acknowledgment);
            }
          }
        }
      } catch (e) {
        console.error('Error parsing memory facts:', e);
      }
    } catch (error) {
      console.error('Error extracting user memory:', error);
    }
  }
}

async function getMemoryAcknowledgment(fact) {
  const acknowledgments = [
    `I'll remember that you ${fact.toLowerCase()}.`,
    `Got it! I've noted that you ${fact.toLowerCase()}.`,
    `I'll keep in mind that you ${fact.toLowerCase()}.`,
    `Noted! I'll remember that about you.`,
    `I'll remember that for future conversations.`,
    `I've made a note of that preference!`
  ];
  
  return acknowledgments[Math.floor(Math.random() * acknowledgments.length)];
}

async function removeUserFactByKeyword(userId, keyword) {
  return new Promise((resolve, reject) => {
    aiDb.run(
      'DELETE FROM user_memory WHERE user_id = ? AND fact LIKE ?',
      [userId, `%${keyword}%`],
      function(err) {
        if (err) return reject(err);
        resolve(this.changes);
      }
    );
  });
}

async function clearAllUserMemories(userId) {
  return new Promise((resolve, reject) => {
    aiDb.run(
      'DELETE FROM user_memory WHERE user_id = ?',
      [userId],
      function(err) {
        if (err) return reject(err);
        resolve(this.changes);
      }
    );
  });
}

function extractMentionedUsers(message) {
  const mentionedUsers = [];
  
  if (message.mentions && message.mentions.users) {
    message.mentions.users.forEach(user => {
      if (user.id !== client.user.id) {
        mentionedUsers.push({
          id: user.id,
          username: user.username,
          type: 'direct'
        });
      }
    });
  }
  
  return mentionedUsers;
}

// ================ SLASH COMMAND DEFINITIONS ================
const commands = [
  {
    name: 'ratio-calculate',
    description: 'Calculate safe, normal, and risky copy trading ratios',
    options: [
      {
        name: 'avg-wallet-size',
        description: 'Average size of trades in SOL from the wallet you are copying (check at app.lpagent.io)',
        type: ApplicationCommandOptionType.Number,
        required: true
      },
      {
        name: 'your-trade-size',
        description: 'Your normal trading size in SOL',
        type: ApplicationCommandOptionType.Number,
        required: true
      }
    ]
  },
  {
    name: 'create-image',
    description: 'Generate an AI image from your prompt (10 minute cooldown)',
    options: [
      {
        name: 'prompt',
        description: 'Describe what you want to create',
        type: ApplicationCommandOptionType.String,
        required: true,
        max_length: 1000
      },
      {
        name: 'size',
        description: 'Image size (default: 1024x1024)',
        type: ApplicationCommandOptionType.String,
        required: false,
        choices: [
          { name: '1024x1024 (Square)', value: '1024x1024' },
          { name: '1536x1024 (Landscape)', value: '1536x1024' },
          { name: '1024x1536 (Portrait)', value: '1024x1536' },
          { name: 'Auto (Let AI decide)', value: 'auto' }
        ]
      }
    ]
  },
  {
    name: 'ratio-help',
    description: 'Get help with using the DLMM copy trading ratio calculator'
  },
  {
    name: 'sol-price',
    description: 'Get the current Solana price and 24h change'
  },
  {
    name: 'setup-feed-monitor',
    description: 'Setup monitoring for high profit trades',
    options: [
      {
        name: 'feed-channel',
        description: 'The DLMM feed channel to monitor',
        type: ApplicationCommandOptionType.Channel,
        required: true
      },
      {
        name: 'target-channel',
        description: 'The primary channel to post high profit trades and summaries to',
        type: ApplicationCommandOptionType.Channel,
        required: true
      },
      {
        name: 'secondary-channel',
        description: 'Optional secondary channel to post automated summaries to',
        type: ApplicationCommandOptionType.Channel,
        required: false
      },
      {
        name: 'min-profit',
        description: 'Minimum profit percentage to trigger an alert (default: 20)',
        type: ApplicationCommandOptionType.Number,
        required: false
      }
    ]
  },
  {
    name: 'setup-forwarding',
    description: 'Setup message forwarding from this channel to another server via webhook',
    options: [
      {
        name: 'webhook-url',
        description: 'The webhook URL for the destination channel',
        type: ApplicationCommandOptionType.String,
        required: true
      },
      {
        name: 'source-channel',
        description: 'The channel to forward messages from (defaults to current channel)',
        type: ApplicationCommandOptionType.Channel,
        required: false
      }
    ]
  },
  {
    name: 'toggle-forwarding',
    description: 'Enable or disable message forwarding'
  },
  {
    name: 'forwarding-status',
    description: 'Check the current forwarding configuration'
  },
  {
    name: 'force-summary',
    description: 'Force a 24h performance summary to be generated',
    options: [
      {
        name: 'days',
        description: 'Number of days to include in the summary (default: 1)',
        type: ApplicationCommandOptionType.Number,
        required: false
      }
    ]
  },
  {
    name: 'db-stats',
    description: 'Get statistics about the trade database'
  },
  {
    name: 'sync-database',
    description: 'Fetch historical messages and sync them to the database',
    options: [
      {
        name: 'days',
        description: 'Number of days to fetch (default: 7)',
        type: ApplicationCommandOptionType.Number,
        required: false
      }
    ]
  },
  {
    name: 'my-memories',
    description: 'See what Brunhilde remembers about you'
  },
  {
    name: 'forget',
    description: 'Delete something Brunhilde remembers about you',
    options: [
      {
        name: 'keyword',
        description: 'Keyword to match and delete (or "all" to clear everything)',
        type: ApplicationCommandOptionType.String,
        required: true
      }
    ]
  },
  {
    name: 'weekly-summary',
    description: 'Generate a 7-day performance summary'
  },
  {
    name: 'monthly-summary',
    description: 'Generate a 30-day performance summary'
  }
];

// ================ AI HANDLER ================
async function handleAI(message) {
  if (message.author.bot || !message.mentions.has(client.user.id)) return;

  // Per-user rate limit on AI mentions
  const lastMention = aiMentionCooldowns.get(message.author.id);
  if (lastMention && (Date.now() - lastMention) < AI_MENTION_COOLDOWN_MS) {
    const remaining = Math.ceil((AI_MENTION_COOLDOWN_MS - (Date.now() - lastMention)) / 1000);
    await message.reply(`Slow down! Please wait ${remaining}s before asking me again.`);
    return;
  }
  aiMentionCooldowns.set(message.author.id, Date.now());

  try {
    await message.channel.sendTyping();

    const query = message.content.replace(/<@!?(\d+)>/, '').trim();
    if (!query) {
      await message.reply('How can I help you today?');
      return;
    }
    
    await processMemoryTriggers(message.author.id, query, message);
    
    const channelContext = await getChannelContext(message.channel.id);
    
    const mentionedUsers = extractMentionedUsers(message);
    
    let userContext = '';
    for (const user of mentionedUsers) {
      const memories = await getUserMemories(user.id);
      if (memories.length > 0) {
        userContext += `\nInformation about <@${user.id}> (${user.username}):\n`;
        userContext += memories.map(m => `• ${m.fact} (${m.category})`).join('\n');
        userContext += '\n';
      }
    }
    
    const currentUserMemories = await getUserMemories(message.author.id);
    if (currentUserMemories.length > 0) {
      userContext += `\nInformation about you (${message.author.username}):\n`;
      userContext += currentUserMemories.map(m => `• ${m.fact} (${m.category})`).join('\n');
      userContext += '\n';
    }
    
    const formattedContext = channelContext.map(msg => {
      const role = msg.is_bot ? 'assistant' : 'user';
      const prefix = msg.is_bot ? '' : `${msg.username}: `;
      return { role, content: prefix + msg.content };
    });
    
    const messages = [
      { role: 'system', content: personality + (userContext ? `\n\nUser Context:\n${userContext}` : '') },
      ...formattedContext,
      { role: 'user', content: `${message.author.username}: ${query}` }
    ];

    // Better natural ratio detection with intent parsing
    const ratioPhrase = query.toLowerCase();
    const numberMatch = query.match(/(\d+(?:\.\d+)?)\s*(?:sol)?[^0-9]+(\d+(?:\.\d+)?)\s*(?:sol)?/i);

    if (numberMatch) {
      const first = parseFloat(numberMatch[1]);
      const second = parseFloat(numberMatch[2]);

      let avgWalletSize, yourTradeSize;

      if (ratioPhrase.includes('wallet') && ratioPhrase.includes('i use')) {
        // Match based on phrase order
        const walletFirst = ratioPhrase.indexOf('wallet') < ratioPhrase.indexOf('i use');
        avgWalletSize = walletFirst ? first : second;
        yourTradeSize = walletFirst ? second : first;
      } else {
        // Fallback to larger = wallet
        avgWalletSize = Math.max(first, second);
        yourTradeSize = Math.min(first, second);
      }

      if (avgWalletSize > 0 && yourTradeSize > 0) {
        const normalRatio = (yourTradeSize / avgWalletSize) * 100;
        const safeRatio = normalRatio * 0.85;
        const riskyRatio = normalRatio * 1.5;

        const reply = `Here's your DLMM copy trading ratio breakdown:

🟢 **Safe Ratio**: ${safeRatio.toFixed(2)}%  
🟡 **Normal Ratio**: ${normalRatio.toFixed(2)}%  
🔴 **Risky Ratio**: ${riskyRatio.toFixed(2)}%

*(calculated from copying a ${avgWalletSize} SOL wallet using ${yourTradeSize} SOL)*`;

        await storeConversationMessage(message.channel.id, message.id, message.author.id, message.author.username, query);
        await message.reply(reply);
        await storeConversationMessage(message.channel.id, 'bot-' + Date.now(), client.user.id, client.user.username, reply, true);
        return;
      }
    }
    
    const response = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: messages,
      temperature: 0.7,
      max_tokens: 800,
    });
    
    const answer = response.choices[0].message.content;
    
    await storeConversationMessage(message.channel.id, message.id, message.author.id, 
                                  message.author.username, query);
    await storeConversationMessage(message.channel.id, 'bot-' + Date.now(), client.user.id, 
                                  client.user.username, answer, true);
    
    await message.reply(answer);

  } catch (error) {
    console.error('Error in AI processing:', error);
    await message.reply("I'm having trouble processing that request. Please try again later!");
  }
}

// Periodically cleanup old context
function scheduleContextCleanup() {
  const ONE_DAY = 24 * 60 * 60 * 1000;
  
  setInterval(() => {
    const cutoffTime = Date.now() - (7 * ONE_DAY); // 7 days old
    
    aiDb.run(
      'DELETE FROM conversation_context WHERE timestamp < ?',
      [cutoffTime],
      function(err) {
        if (err) {
          console.error('Error cleaning up old context:', err);
        } else if (this.changes > 0) {
          console.log(`Cleaned up ${this.changes} old conversation messages`);
        }
      }
    );
  }, ONE_DAY);
}

// ================ TRADING FUNCTIONS ================

// Random celebration message generator
function getRandomCelebrationMessage() {
  const messages = [
    "🚀 Someone's cooking! Check out this massive gain!",
    "💰 Another day, another dollar... well, a lot more than a dollar on this trade!",
    "🔥 Hot trade alert! This trader is on fire!",
    "🏆 Trade of the day! This is how it's done!",
    "🤑 Now THAT'S how you make money in this market!",
    "👑 Crown the new trading king/queen! Look at this profit!",
    "💎 Diamond hands paid off big time on this one!",
    "🌊 Riding the wave to massive profits!",
    "⚡ Lightning struck the trading desk! Huge gains!",
    "🍽️ Dinner's served! Feast your eyes on these profits!",
    "🎯 Bullseye! Perfect execution on this trade!",
    "🧠 Big brain trade of the day! Check this out!",
    "🎰 Jackpot! Someone hit the trading lottery!",
    "🚨 Profit alert! Someone's account just got a serious boost!",
    "🏄 Surfing the market to incredible gains!",
    "🦍 Ape together strong! Massive win alert!",
    "📈 Graph go up, profits go BRRR!",
    "💼 Business is booming for this trader!",
    "🎭 From zero to hero with this incredible trade!",
    "🐂 The bulls are running! Check out this profit!"
  ];
  
  return messages[Math.floor(Math.random() * messages.length)];
}

// Updated processTradeMessage function to handle SOL amounts
function processTradeMessage(message, postAlerts = true) {
  // Updated regex to capture both SOL amount and percentage: [08:06:30:LbAo] User 4004 closed a position in [roger/SOL](<url>) ( (-0.08 SOL) | -4.55%)
  const closedPositionRegex = /\[\d{2}:\d{2}:\d{2}:[^\]]+\]\s+User\s+(\d+)\s+closed\s+a\s+position\s+in\s+\[([^\]]+)\]\([^)]+\)\s+\(\s*\(([+-]?[\d.]+)\s+SOL\)\s*\|\s*([+-]?[\d.]+)%\s*\)/;

  const match = message.content.match(closedPositionRegex);

  if (match) {
    const userId = match[1];
    const token = match[2];
    const solAmount = parseFloat(match[3]);
    const profitPercent = parseFloat(match[4]);

    const trade = {
      messageId: message.id,
      userId,
      token,
      solAmount,
      profitPercent,
      timestamp: message.createdTimestamp,
      isWin: profitPercent > 0
    };

    try {
      db.addTrade(trade);

      if (postAlerts &&
          client.feedMonitorConfig && 
          profitPercent >= client.feedMonitorConfig.minProfitPercent) {
        postHighProfitAlert(message, token, profitPercent, solAmount);
      }

      return trade;
    } catch (error) {
      console.error('Error processing trade message:', error);
      console.error('Message content:', message.content);
      return null;
    }
  }

  return null;
}

// Enhanced postHighProfitAlert function with escalating threshold
async function postHighProfitAlert(message, token, profitPercent, solAmount) {
  try {
    // Load current config
    const config = loadConfig();
    
    // Check if enough time has passed since the last alert
    const now = Date.now();
    const timeSinceLastAlert = now - config.lastHighProfitAlertTime;
    
    if (timeSinceLastAlert < HIGH_PROFIT_THROTTLE_MS) {
      // Not enough time has passed, log this but don't send the alert
      const timeRemaining = Math.ceil((HIGH_PROFIT_THROTTLE_MS - timeSinceLastAlert) / 60000);
      const nextAlertTime = new Date(config.lastHighProfitAlertTime + HIGH_PROFIT_THROTTLE_MS).toLocaleString();
      console.log(`Skipping high profit alert (${profitPercent}% on ${token}): Rate limited for ${timeRemaining} more minutes (until ${nextAlertTime})`);
      return;
    }
    
    // Check if this profit is higher than the last alert (escalating threshold)
    if (profitPercent <= config.lastAlertProfitPercent) {
      console.log(`Skipping high profit alert (${profitPercent}% on ${token}): Not higher than last alert (${config.lastAlertProfitPercent}%)`);
      return;
    }
    
    // Get the target channel
    const targetChannel = await client.channels.fetch(client.feedMonitorConfig.targetChannelId);
    
    // Create celebration embed with SOL amount
    const celebrationEmbed = new EmbedBuilder()
      .setColor('#FFD700') // Gold color for big wins
      .setTitle(`🎉 Massive ${profitPercent.toFixed(2)}% Profit on ${token}!`)
      .setDescription(getRandomCelebrationMessage())
      .addFields(
        { name: 'Trade Details', value: `[Click to see original message](${message.url})`, inline: false },
        { name: 'Token', value: token, inline: true },
        { name: 'Profit %', value: `${profitPercent.toFixed(2)}%`, inline: true },
        { name: 'SOL Amount', value: `${solAmount >= 0 ? '+' : ''}${solAmount.toFixed(3)} SOL`, inline: true }
      )
      .setFooter({ text: '💡 Use /ratio-calculate to optimize your own copy trading' })
      .setTimestamp();
    
    // Send to target channel
    await targetChannel.send({ embeds: [celebrationEmbed] });
    
    // Update the last alert time and profit percentage, then save the config
    config.lastHighProfitAlertTime = now;
    config.lastAlertProfitPercent = profitPercent;
    saveConfig(config);
    
    // Log success with info about next available alert time
    const nextAlertTime = new Date(now + HIGH_PROFIT_THROTTLE_MS).toLocaleString();
    console.log(`🎉 Posted high profit alert: ${profitPercent}% (${solAmount.toFixed(3)} SOL) on ${token}. Next alert can be sent after ${nextAlertTime} and must be >${profitPercent}%`);
  } catch (error) {
    console.error('Error posting high profit alert:', error);
  }
}

// Schedule daily reset of escalating profit threshold at midnight US Eastern
function scheduleDailyReset() {
  const now = new Date();

  // Dynamically compute next midnight Eastern time (handles EST/EDT automatically)
  // Create a date string in America/New_York, then find the next midnight
  const easternNow = new Date(now.toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const nextMidnightEastern = new Date(easternNow);
  nextMidnightEastern.setDate(nextMidnightEastern.getDate() + 1);
  nextMidnightEastern.setHours(0, 0, 0, 0);

  // Calculate the offset between local Eastern and UTC dynamically
  const easternOffset = now.getTime() - easternNow.getTime();
  const nextMidnightUTC = new Date(nextMidnightEastern.getTime() + easternOffset);

  const timeUntilReset = nextMidnightUTC.getTime() - now.getTime();
  
  console.log(`Scheduled daily profit threshold reset in ${Math.floor(timeUntilReset / 1000 / 60 / 60)} hours and ${Math.floor((timeUntilReset / 1000 / 60) % 60)} minutes`);
  
  setTimeout(() => {
    // Reset the escalating profit threshold
    const config = loadConfig();
    config.lastAlertProfitPercent = 0;
    saveConfig(config);
    
    console.log('🌅 Daily reset: Profit threshold reset to 0% for new day');
    
    // Schedule the next reset
    scheduleDailyReset();
  }, timeUntilReset);
}

// ================ CHART GENERATION ================

// Generate performance chart with SOL gains only (no losses) and properly aligned axes
// Generate performance chart with SOL gains only (using database-tracked gains)
async function generatePerformanceChart(hourlyData, totalProfit, days) {
  // Group data by 2-hour intervals if showing a single day, or by days if showing multiple days
  let groupedData = [];
  
  if (days <= 1) {
    // For 1-day view, create all 12 two-hour intervals regardless of data availability
    const intervals = {};
    
    // Initialize all 12 two-hour intervals
    for (let hour = 0; hour < 24; hour += 2) {
      const key = `${hour}-${hour + 2}`;
      intervals[key] = {
        label: `${hour.toString().padStart(2, '0')}:00-${(hour + 2).toString().padStart(2, '0')}:00`,
        timestamp: new Date().setHours(hour, 0, 0, 0),
        totalTrades: 0,
        wins: 0,
        losses: 0,
        totalProfitPercent: 0,
        totalSolAmount: 0,
        totalSolGains: 0, // Use database-tracked gains
        averageProfitPercent: 0
      };
    }
    
    // Fill in actual data where available
    hourlyData.forEach(data => {
      const date = new Date(data.timestamp);
      const hour = date.getHours();
      // Group by even hours (0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22)
      const twoHourBlock = Math.floor(hour / 2) * 2;
      const key = `${twoHourBlock}-${twoHourBlock + 2}`;
      
      if (intervals[key]) {
        intervals[key].totalTrades += data.totalTrades;
        intervals[key].wins += data.wins;
        intervals[key].losses += data.losses;
        intervals[key].totalProfitPercent += data.totalProfitPercent;
        intervals[key].totalSolAmount += (data.totalSolAmount || 0);
        
        // Use the database-tracked SOL gains directly
        intervals[key].totalSolGains += (data.totalSolGains || 0);
        
        // Update average
        if (intervals[key].totalTrades > 0) {
          intervals[key].averageProfitPercent = intervals[key].totalProfitPercent / intervals[key].totalTrades;
        }
      }
    });
    
    // Convert to array and sort by time
    groupedData = Object.values(intervals).sort((a, b) => a.timestamp - b.timestamp);
  } else {
    // Group by days for multi-day view
    const dayIntervals = {};
    
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - days);
    
    // Create all day intervals in the range
    for (let d = 0; d < days; d++) {
      const date = new Date(startDate);
      date.setDate(date.getDate() + d);
      const dayKey = `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
      
      dayIntervals[dayKey] = {
        label: `${date.getMonth() + 1}/${date.getDate()}`,
        timestamp: new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime(),
        totalTrades: 0,
        wins: 0,
        losses: 0,
        totalProfitPercent: 0,
        totalSolAmount: 0,
        totalSolGains: 0, // Use database-tracked gains
        averageProfitPercent: 0
      };
    }
    
    // Fill in actual data
    hourlyData.forEach(data => {
      const date = new Date(data.timestamp);
      const dayKey = `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
      
      if (dayIntervals[dayKey]) {
        dayIntervals[dayKey].totalTrades += data.totalTrades;
        dayIntervals[dayKey].wins += data.wins;
        dayIntervals[dayKey].losses += data.losses;
        dayIntervals[dayKey].totalProfitPercent += data.totalProfitPercent;
        dayIntervals[dayKey].totalSolAmount += (data.totalSolAmount || 0);
        
        // Use the database-tracked SOL gains directly
        dayIntervals[dayKey].totalSolGains += (data.totalSolGains || 0);
        
        // Update average
        if (dayIntervals[dayKey].totalTrades > 0) {
          dayIntervals[dayKey].averageProfitPercent = dayIntervals[dayKey].totalProfitPercent / dayIntervals[dayKey].totalTrades;
        }
      }
    });
    
    // Convert to array and sort by date
    groupedData = Object.values(dayIntervals).sort((a, b) => a.timestamp - b.timestamp);
  }
  
  // Extract data for the chart
  const labels = groupedData.map(data => data.label);
  
  const profitData = groupedData.map(data => data.totalProfitPercent);

  // Create a running total of profit
  let runningTotal = 0;
  const cumulativeProfitData = groupedData.map(data => {
    runningTotal += data.totalProfitPercent;
    return runningTotal;
  });
  
  // Create a running total of SOL gains only
  let runningSolGainsTotal = 0;
  const cumulativeSolGainsData = groupedData.map(data => {
    runningSolGainsTotal += (data.totalSolGains || 0);
    return runningSolGainsTotal;
  });
  
  // Get the right background and text colors based on profit
  const backgroundColor = totalProfit >= 0 ? 'rgba(75, 192, 92, 0.2)' : 'rgba(255, 99, 132, 0.2)';
  const borderColor = totalProfit >= 0 ? 'rgb(75, 192, 92)' : 'rgb(255, 99, 132)';
  
  // Calculate ranges for proper alignment
  const minProfit = Math.min(...cumulativeProfitData, 0);
  const maxProfit = Math.max(...cumulativeProfitData);
  const maxSolGains = Math.max(...cumulativeSolGainsData);
  
  // Calculate the ratio to align the zero points
  // We want the profit axis to have 0 at the same visual height as SOL axis 0
  const profitRange = Math.max(Math.abs(minProfit), maxProfit);
  const solRange = maxSolGains;
  
  // Add padding
  const profitMax = profitRange * 1.1;
  const profitMin = minProfit < 0 ? -profitRange * 1.1 : 0;
  const solMax = solRange * 1.1;
  
  // Define chart configuration with dual y-axes
  const configuration = {
    type: 'line',
    data: {
      labels,
      datasets: [
        {
          label: 'Cumulative Profit/Loss (%)',
          data: cumulativeProfitData,
          backgroundColor,
          borderColor,
          borderWidth: 2,
          tension: 0.4,
          fill: true,
          yAxisID: 'y'
        },
        {
          label: days <= 1 ? '2-Hour Profit/Loss (%)' : 'Daily Profit/Loss (%)',
          data: profitData,
          backgroundColor: 'rgba(54, 162, 235, 0.5)',
          borderColor: 'rgb(54, 162, 235)',
          borderWidth: 1,
          tension: 0.1,
          type: 'bar',
          yAxisID: 'y'
        },
        {
          label: 'Cumulative SOL Gains Only',
          data: cumulativeSolGainsData,
          backgroundColor: 'rgba(255, 206, 86, 0.3)',
          borderColor: 'rgb(255, 206, 86)',
          borderWidth: 2,
          tension: 0.4,
          type: 'line',
          yAxisID: 'y1'
        }
      ]
    },
    options: {
      scales: {
        y: {
          type: 'linear',
          display: true,
          position: 'left',
          min: profitMin,
          max: profitMax,
          title: {
            display: true,
            text: 'Profit/Loss (%)',
            color: '#ffffff'
          },
          ticks: {
            color: '#ffffff'
          },
          grid: {
            color: 'rgba(255, 255, 255, 0.1)'
          }
        },
        y1: {
          type: 'linear',
          display: true,
          position: 'right',
          min: 0,
          max: solMax,
          title: {
            display: true,
            text: 'SOL Gains Only',
            color: '#ffffff'
          },
          ticks: {
            color: '#ffffff'
          },
          grid: {
            drawOnChartArea: false,
          },
        },
        x: {
          ticks: {
            color: '#ffffff',
            maxRotation: 45,
            minRotation: 45
          },
          grid: {
            color: 'rgba(255, 255, 255, 0.1)'
          }
        }
      },
      plugins: {
        title: {
          display: true,
          text: days <= 1 ? '24-Hour Trading Performance' : `${days}-Day Trading Performance`,
          color: '#ffffff',
          font: {
            size: 18
          }
        },
        legend: {
          labels: {
            color: '#ffffff'
          }
        },
        tooltip: {
          callbacks: {
            label: function(context) {
              const datasetLabel = context.dataset.label || '';
              const value = context.parsed.y;
              if (datasetLabel.includes('SOL')) {
                return `${datasetLabel}: ${value.toFixed(3)} SOL`;
              }
              return `${datasetLabel}: ${value.toFixed(2)}%`;
            }
          }
        }
      }
    }
  };
  
  // Generate chart
  const chartCanvas = new ChartJSNodeCanvas({ width: 800, height: 400, backgroundColour: '#2F3136' });
  return await chartCanvas.renderToBuffer(configuration);
}

// Generate chart for ratio comparison
async function generateComparisonChart(safeRatio, normalRatio, riskyRatio) {
  // Define chart configuration
  const configuration = {
    type: 'bar',
    data: {
      labels: ['Safe', 'Normal', 'Risky'],
      datasets: [
        {
          label: 'Ratio (%)',
          data: [safeRatio, normalRatio, riskyRatio],
          backgroundColor: ['rgba(75, 192, 192, 0.6)', 'rgba(255, 206, 86, 0.6)', 'rgba(255, 99, 132, 0.6)'],
          borderColor: ['rgb(75, 192, 192)', 'rgb(255, 206, 86)', 'rgb(255, 99, 132)'],
          borderWidth: 1,
          yAxisID: 'y'
        }
      ]
    },
    options: {
      scales: {
        y: {
          beginAtZero: true,
          title: {
            display: true,
            text: 'Ratio Percentage',
            color: '#ffffff'
          },
          ticks: {
            color: '#ffffff'
          },
          grid: {
            color: 'rgba(255, 255, 255, 0.1)'
          }
        },
        x: {
          ticks: {
            color: '#ffffff'
          },
          grid: {
            color: 'rgba(255, 255, 255, 0.1)'
          }
        }
      },
      plugins: {
        title: {
          display: true,
          text: 'Copy Trading Ratio Comparison',
          color: '#ffffff',
          font: {
            size: 18
          }
        },
        legend: {
          labels: {
            color: '#ffffff'
          }
        }
      }
    }
  };
  
  // Generate chart
  const ratioCanvas = new ChartJSNodeCanvas({ width, height, backgroundColour: '#2F3136' });
  const ratioImage = await ratioCanvas.renderToBuffer(configuration);
  
  return ratioImage;
}

// ================ SUMMARY GENERATION ================

// Schedule next summary
function scheduleNextSummary() {
  // Clear any existing timer
  if (summaryTimerId !== null) {
    clearTimeout(summaryTimerId);
    summaryTimerId = null;
    console.log("Cleared existing summary timer");
  }

  // Calculate time until next summary (next day at midnight)
  const now = new Date();
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(0, 0, 0, 0);
  
  const timeUntilNextSummary = tomorrow.getTime() - now.getTime();
  
  console.log(`Scheduled next performance summary in ${Math.floor(timeUntilNextSummary / 1000 / 60 / 60)} hours and ${Math.floor((timeUntilNextSummary / 1000 / 60) % 60)} minutes`);
  
  // Schedule the next summary and store the timer ID
  summaryTimerId = setTimeout(() => {
    generateAndSendSummary(1, true).then(() => {  // Pass true to indicate this is an automated summary
      scheduleNextSummary(); // Schedule the next one after this one runs
    });
  }, timeUntilNextSummary);
}


async function generateAndSendSummary(days = 1, isAutomated = false) {
  if (!client.feedMonitorConfig) {
    console.log('Feed monitor not configured, skipping summary');
    return false;
  }
  
  try {
    // Calculate time range for the summary
    const now = new Date();
    const startDate = new Date(now);
    startDate.setDate(startDate.getDate() - days);
    const startTimestamp = startDate.getTime();
    
    console.log(`Generating summary for the past ${days} day(s) from ${startDate.toLocaleString()} to ${now.toLocaleString()}`);
    
    // Get trades from database for the specified period
    const tradesInRange = db.getTradesInTimeRange(startTimestamp, now.getTime());
    console.log(`Retrieved ${tradesInRange.length} trades from database for the ${days}-day period`);
    
    if (tradesInRange.length === 0) {
      console.log(`No trades found in the past ${days} day(s), skipping summary`);
      return false;
    }
    
    // Calculate summary statistics - back to original with SOL gains added
    const totalTrades = tradesInRange.length;
    const winningTrades = tradesInRange.filter(trade => trade.is_win === 1).length;
    
    const totalProfitPercent = tradesInRange.reduce((sum, trade) => sum + trade.profit_percent, 0);
    const averageProfitPercent = totalTrades > 0 ? totalProfitPercent / totalTrades : 0;
    
    const bestTrade = [...tradesInRange].sort((a, b) => b.profit_percent - a.profit_percent)[0];
    const worstTrade = [...tradesInRange].sort((a, b) => a.profit_percent - b.profit_percent)[0];
    
    // Only count SOL gains (ignore losses)
    const totalSolGains = tradesInRange
      .filter(trade => (trade.sol_amount || 0) > 0)
      .reduce((sum, trade) => sum + (trade.sol_amount || 0), 0);
    
    // Get hourly data from database
    const hourlyDataArray = db.getHourlyStatsInTimeRange(startTimestamp, now.getTime());
    console.log(`Using ${hourlyDataArray.length} time periods from database for the performance chart`);
    
    // Map database hourly stats to the format expected by the chart generator
    const formattedHourlyData = hourlyDataArray.map(hour => ({
      timestamp: hour.timestamp,
      totalTrades: hour.total_trades,
      wins: hour.wins,
      losses: hour.losses,
      totalProfitPercent: hour.total_profit_percent,
      totalSolAmount: hour.total_sol_amount || 0,
      totalSolGains: hour.total_sol_gains || 0, // Add this line
      averageProfitPercent: hour.average_profit_percent
    }));
    
    // Generate original performance chart with SOL gains included
    const chartBuffer = await generatePerformanceChart(formattedHourlyData, totalProfitPercent, days);
    const attachment = new AttachmentBuilder(chartBuffer, { name: 'performance-chart.png' });
    
    // Create original-style summary embed with SOL gains added
    const summaryEmbed = new EmbedBuilder()
      .setColor(totalProfitPercent >= 0 ? '#4CAF50' : '#F44336')
      .setTitle(`📊 DLMM Trading ${days}-Day Performance Summary`)
      .setDescription(`Here's how our community performed in the past ${days} day(s):`)
      .addFields(
        { 
          name: '💹 Overall Performance', 
          value: `Total Profit/Loss: **${totalProfitPercent.toFixed(2)}%**\nAverage Trade: **${averageProfitPercent.toFixed(2)}%**`, 
          inline: false 
        },
        { name: '📈 Total Trades', value: `${totalTrades} (${winningTrades}W / ${totalTrades - winningTrades}L)`, inline: true },
        { name: '🎯 Win Rate', value: `**${(winningTrades / totalTrades * 100).toFixed(1)}%**`, inline: true },
        { name: '💰 Total Sol Gains', value: `+${totalSolGains.toFixed(6)} SOL`, inline: true },
        { 
          name: '🏆 Best Trade', 
          value: bestTrade ? `**${bestTrade.token}**: +${bestTrade.profit_percent.toFixed(2)}%` : 'No trades found', 
          inline: true 
        },
        { 
          name: '📉 Worst Trade', 
          value: worstTrade ? `**${worstTrade.token}**: ${worstTrade.profit_percent.toFixed(2)}%` : 'No trades found', 
          inline: true 
        },
        { name: '\u200B', value: '\u200B', inline: true }
      )
      .setImage('attachment://performance-chart.png')
      .setFooter({ text: `Data collected from ${new Date(startDate).toLocaleDateString()} to ${new Date().toLocaleDateString()}` })
      .setTimestamp();
    
    // Get the target channel
    const targetChannel = await client.channels.fetch(client.feedMonitorConfig.targetChannelId);
    
    // Send the summary to primary channel
    await targetChannel.send({ embeds: [summaryEmbed], files: [attachment] });
    console.log(`Sent ${days}-day performance summary to ${targetChannel.name}`);
    
    
    // If this is an automated summary and a secondary channel is configured, send there too
    if (isAutomated && client.feedMonitorConfig.secondaryChannelId) {
      try {
        const secondaryChannel = await client.channels.fetch(client.feedMonitorConfig.secondaryChannelId);
        // Create a new attachment since the first one is already used
        const secondaryAttachment = new AttachmentBuilder(chartBuffer, { name: 'performance-chart.png' });
        await secondaryChannel.send({ embeds: [summaryEmbed], files: [secondaryAttachment] });
        console.log(`Also sent automated summary to secondary channel ${secondaryChannel.name}`);
      } catch (error) {
        console.error('Error sending to secondary channel:', error);
      }
    }
    
    return true;
  } catch (error) {
    console.error('Error generating and sending summary:', error);
    return false;
  }
}



// ================ COMMAND HANDLERS ================

// Function to handle ratio calculation
async function handleRatioCalculation(interaction, options) {
  await interaction.deferReply({ ephemeral: true });
  
  const avgWalletSize = options.getNumber('avg-wallet-size');
  const yourTradeSize = options.getNumber('your-trade-size');
  
  if (avgWalletSize <= 0 || yourTradeSize <= 0) {
    return await interaction.editReply('Please provide positive values for both wallet size and trade size.');
  }
  
  // Calculate normal ratio
  const normalRatio = (yourTradeSize / avgWalletSize) * 100;
  
  // Calculate safe and risky ratios
  const safeRatio = normalRatio * 0.85; // 15% lower than normal
  const riskyRatio = normalRatio * 1.5; // 50% higher than normal
  
  // Format the ratios to 2 decimal places
  const formattedNormalRatio = normalRatio.toFixed(2);
  const formattedSafeRatio = safeRatio.toFixed(2);
  const formattedRiskyRatio = riskyRatio.toFixed(2);
  
  // Create profit/loss examples for different scenarios
  const exampleTrades = [
    {
      description: "Normal Trade",
      walletSize: avgWalletSize,
      yourSize: yourTradeSize,
      profitPct: 10,
      lossPct: -5
    },
    {
      description: "Smaller Trade (Risk Warning)",
      walletSize: avgWalletSize * 0.6,
      yourSize: (avgWalletSize * 0.6) * (normalRatio / 100),
      profitPct: 15,
      lossPct: -15
    },
    {
      description: "Larger Trade",
      walletSize: avgWalletSize * 1.5,
      yourSize: (avgWalletSize * 1.5) * (normalRatio / 100),
      profitPct: 5,
      lossPct: -2
    }
  ];
  
  // Generate example results
  const examples = exampleTrades.map(trade => {
    const profit = trade.yourSize * (trade.profitPct / 100);
    const loss = trade.yourSize * (trade.lossPct / 100);
    
    return {
      ...trade,
      profit: profit.toFixed(2),
      loss: loss.toFixed(2)
    };
  });
  
  // Generate chart image
  const chartBuffer = await generateComparisonChart(formattedSafeRatio, formattedNormalRatio, formattedRiskyRatio);
  const attachment = new AttachmentBuilder(chartBuffer, { name: 'ratio-comparison.png' });
  
  // Create the response embed
  const embed = new EmbedBuilder()
    .setColor('#4069e5')
    .setTitle('🔄 DLMM Copy Trading Ratio Calculator')
    .setDescription(`Based on copying a wallet with an average trade size of **${avgWalletSize} SOL** and your normal trade size of **${yourTradeSize} SOL**`)
    .addFields(
      { name: '🟢 Safe Ratio', value: `**${formattedSafeRatio}%**\nLower risk, potentially lower rewards`, inline: true },
      { name: '🟡 Normal Ratio', value: `**${formattedNormalRatio}%**\nBalanced risk/reward`, inline: true },
      { name: '🔴 Risky Ratio', value: `**${formattedRiskyRatio}%**\nHigher risk, potentially higher rewards`, inline: true },
      { name: '\u200B', value: '\u200B' },
      { name: '📊 Trade Examples (Using Normal Ratio)', value: `Below are examples of how your trades would adjust based on the normal ratio of **${formattedNormalRatio}%**:` }
    );
  
  // Add the example scenarios to the embed
  examples.forEach(example => {
    embed.addFields({
      name: `${example.description} (${example.walletSize.toFixed(2)} SOL)`,
      value: `Your position: **${example.yourSize.toFixed(2)} SOL**\n` +
             `Potential profit (+${example.profitPct}%): **+${example.profit} SOL**\n` +
             `Potential loss (${example.lossPct}%): **${example.loss} SOL**`,
      inline: false
    });
  });
  
  // Add the risk warning for high ratios
  if (normalRatio > 5) {
    embed.addFields({
      name: '⚠️ Risk Warning',
      value: 'Your ratio is relatively high. Remember that the goal of copy trading is long-term survival, not gambling. Consider using a safer ratio to protect your capital.'
    });
  }
  
  embed.setImage('attachment://ratio-comparison.png')
    .setFooter({ text: 'DLMM Copy Trading Ratio Calculator • Get wallet data at app.lpagent.io' });
  
  await interaction.editReply({ embeds: [embed], files: [attachment] });
}

// Help command handler
async function handleHelp(interaction) {
  const helpEmbed = new EmbedBuilder()
    .setColor('#4069e5')
    .setTitle('🔄 DLMM Copy Trading Ratio Calculator - Help')
    .setDescription('This bot helps you calculate optimal ratios for DLMM copy trading on Solana.')
    .addFields(
      { 
        name: 'What is a trading ratio?',
        value: 'A ratio represents how much you\'re willing to risk compared to the wallet you\'re copying. ' +
               'Example: If the wallet you\'re copying uses 30 SOL per trade on average, and you use 1 SOL, your ratio is 3.33%.'
      },
      {
        name: 'How to use the calculator:',
        value: 'Use the `/ratio-calculate` command with these parameters:\n' +
               '• `avg-wallet-size`: The average size (in SOL) of trades from the wallet you\'re copying\n' +
               '• `your-trade-size`: Your normal trading size in SOL'
      },
      {
        name: 'Finding average wallet size:',
        value: 'You can find the average trade size of wallets at [app.lpagent.io](https://app.lpagent.io)'
      },
      {
        name: 'Understanding the results:',
        value: '• **Safe Ratio**: Lower risk option (15% lower than your normal ratio)\n' +
               '• **Normal Ratio**: Your standard risk level based on inputs\n' +
               '• **Risky Ratio**: Higher risk option (50% higher than your normal ratio)\n\n' +
               'The bot will also show examples of potential profits/losses with different scenarios.'
      },
      {
        name: 'Risk Management',
        value: 'Remember that the goal of copy trading is long-term survival, not gambling. ' +
               'The ratio will automatically adjust your position size based on how the copied wallet behaves, ' +
               'helping to manage risk when they make unusual trades.'
      }
    )
    .setFooter({ text: 'DLMM Copy Trading Ratio Calculator • Get wallet data at app.lpagent.io' });
  
  await interaction.reply({ embeds: [helpEmbed], ephemeral: true });
}

// Solana price command handler
async function handleSolPrice(interaction) {
  await interaction.deferReply({ ephemeral: true });
  
  try {
    const response = await axios.get('https://api.coingecko.com/api/v3/coins/solana?localization=false&tickers=false&market_data=true&community_data=false&developer_data=false&sparkline=false');
    
    const currentPrice = response.data.market_data.current_price.usd;
    const priceChange24h = response.data.market_data.price_change_percentage_24h;
    const priceChangeDirection = priceChange24h >= 0 ? '↗️' : '↘️';
    const priceChangeColor = priceChange24h >= 0 ? '#4CAF50' : '#F44336';
    
    const marketCap = response.data.market_data.market_cap.usd;
    const volume24h = response.data.market_data.total_volume.usd;
    
    // Format numbers with commas
    const formatNumber = (num) => {
      return num.toLocaleString('en-US');
    };
    
    const formatPercentage = (num) => {
      return num.toFixed(2);
    };
    
    const solPriceEmbed = new EmbedBuilder()
      .setColor(priceChangeColor)
      .setTitle('Solana (SOL) Price')
      .setThumbnail('https://cryptologos.cc/logos/solana-sol-logo.png')
      .addFields(
        { name: 'Current Price', value: `$${currentPrice.toFixed(2)}`, inline: true },
        { name: '24h Change', value: `${priceChangeDirection} ${formatPercentage(priceChange24h)}%`, inline: true },
        { name: '\u200B', value: '\u200B', inline: true },
        { name: 'Market Cap', value: `$${formatNumber(marketCap)}`, inline: true },
        { name: '24h Volume', value: `$${formatNumber(volume24h)}`, inline: true }
      )
      .setFooter({ text: 'Data from CoinGecko • Updated just now' })
      .setTimestamp();
    
    await interaction.editReply({ embeds: [solPriceEmbed] });
  } catch (error) {
    console.error('Error fetching Solana price:', error.message);
    await interaction.editReply('Sorry, I couldn\'t fetch the current Solana price. Please try again later.');
  }
}

// Function to handle setup of feed monitor
async function handleSetupFeedMonitor(interaction, options) {
  await interaction.deferReply({ ephemeral: true });
  
  const feedChannel = options.getChannel('feed-channel');
  const targetChannel = options.getChannel('target-channel');
  const secondaryChannel = options.getChannel('secondary-channel');
  const minProfit = options.getNumber('min-profit') || 20; // Default to 20% if not specified
  
  // Store channel IDs in memory
  client.feedMonitorConfig = {
    feedChannelId: feedChannel.id,
    targetChannelId: targetChannel.id,
    secondaryChannelId: secondaryChannel ? secondaryChannel.id : null,
    minProfitPercent: minProfit,
    enabled: true
  };
  
  // Save to persistent config
  const config = loadConfig();
  config.feedMonitors = [{
    feedChannelId: feedChannel.id,
    targetChannelId: targetChannel.id,
    secondaryChannelId: secondaryChannel ? secondaryChannel.id : null,
    minProfitPercent: minProfit,
    enabled: true
  }];
  saveConfig(config);
  
  // Create a successful setup embed
  const setupEmbed = new EmbedBuilder()
    .setColor('#4CAF50')
    .setTitle('🔍 DLMM Feed Monitor Setup')
    .setDescription(`Successfully set up monitoring for high profit trades!`)
    .addFields(
      { name: 'Feed Channel', value: `<#${feedChannel.id}>`, inline: true },
      { name: 'Primary Target', value: `<#${targetChannel.id}>`, inline: true },
      { name: 'Profit Threshold', value: `${minProfit}%`, inline: true }
    );
  
  if (secondaryChannel) {
    setupEmbed.addFields({
      name: 'Secondary Summary Channel', 
      value: `<#${secondaryChannel.id}> (automated summaries only)`, 
      inline: false
    });
  }
  
  setupEmbed.addFields(
    { name: 'Status', value: '✅ Enabled', inline: false },
    { name: 'Features', value: '• High profit trade alerts (with escalating thresholds)\n• 24h performance summary\n• Performance tracking with SOL amounts\n• Daily threshold reset at midnight EST', inline: false },
    { name: 'Configuration', value: 'Settings have been saved and will persist after bot restarts', inline: false }
  )
  .setFooter({ text: 'The bot will now monitor the feed channel and provide regular performance updates' })
  .setTimestamp();
  
  await interaction.editReply({ embeds: [setupEmbed] });
  
  console.log(`Feed monitor set up: Watching ${feedChannel.name} for trades with >${minProfit}% profit, posting to ${targetChannel.name}${secondaryChannel ? ` (summaries also to ${secondaryChannel.name})` : ''}`);
  
  // Initialize trade history from database
  client.tradeHistory = {
    lastProcessedTimestamp: db.getNewestTradeTimestamp(),
    trades: []
  };
  
  // Schedule daily summary
  scheduleNextSummary();
}

// Force summary command handler
async function handleForceSummary(interaction, days) {
  await interaction.deferReply({ ephemeral: true });
  
  try {
    await interaction.editReply(`Generating a ${days}-day performance summary...`);
    
    // Check if we have data in the database
    const now = new Date();
    const startDate = new Date(now);
    startDate.setDate(startDate.getDate() - days);
    
    const trades = db.getTradesInTimeRange(startDate.getTime(), now.getTime());
    
    if (trades.length === 0) {
      return await interaction.editReply(`No trades found in the database for the past ${days} day(s). Please run /sync-database first to populate the database.`);
    }
    
    // Run the summary generation process
    const result = await generateAndSendSummary(days);
    
    if (result) {
      await interaction.editReply(`Successfully generated and sent a ${days}-day performance summary!`);
    } else {
      await interaction.editReply(`Failed to generate summary. Check the console logs for details.`);
    }
  } catch (error) {
    console.error('Error handling force summary command:', error);
    try {
      await interaction.editReply('An error occurred while generating the summary. Check the logs for details.');
    } catch (followupError) {
      console.error('Could not send error response:', followupError);
    }
  }
}

// Handle database statistics command
async function handleDatabaseStats(interaction) {
  await interaction.deferReply({ ephemeral: true });
  
  try {
    const stats = db.getDatabaseStats();
    
    const embed = new EmbedBuilder()
      .setColor('#4069e5')
      .setTitle('📊 Database Statistics')
      .addFields(
        { name: 'Total Trades', value: `${stats.tradeCount}`, inline: true },
        { name: 'Hourly Periods', value: `${stats.hourlyStatsCount}`, inline: true },
        { name: '\u200B', value: '\u200B', inline: true },
        { name: 'Oldest Trade', value: stats.oldestTrade, inline: true },
        { name: 'Newest Trade', value: stats.newestTrade, inline: true },
        { name: '\u200B', value: '\u200B', inline: true },
        { 
          name: 'Database File',
          value: 'Located in `./data/trades.db`',
          inline: false
        }
      )
      .setFooter({ text: 'DLMM Copy Trading - Database Stats' })
      .setTimestamp();
    
    await interaction.editReply({ embeds: [embed] });
  } catch (error) {
    console.error('Error handling database stats command:', error);
    await interaction.editReply('Error retrieving database statistics. Check the console for details.');
  }
}


// Handle /my-memories command
async function handleMyMemories(interaction) {
  await interaction.deferReply({ ephemeral: true });

  try {
    const memories = await getUserMemories(interaction.user.id, null, 25);

    if (memories.length === 0) {
      return await interaction.editReply("I don't have any memories stored about you yet. Chat with me and I'll start remembering!");
    }

    const grouped = {};
    for (const m of memories) {
      if (!grouped[m.category]) grouped[m.category] = [];
      grouped[m.category].push(m.fact);
    }

    const embed = new EmbedBuilder()
      .setColor('#4069e5')
      .setTitle(`🧠 What I Remember About You`)
      .setDescription(`I have **${memories.length}** memories stored for you.`)
      .setFooter({ text: 'Use /forget <keyword> to remove specific memories, or /forget all to clear everything' })
      .setTimestamp();

    for (const [category, facts] of Object.entries(grouped)) {
      const icon = { identity: '👤', preference: '💜', history: '📜', trait: '🧬', contact: '📇', activity: '🎮', general: '📝' }[category] || '📝';
      embed.addFields({
        name: `${icon} ${category.charAt(0).toUpperCase() + category.slice(1)}`,
        value: facts.map(f => `• ${f}`).join('\n').slice(0, 1024),
        inline: false
      });
    }

    await interaction.editReply({ embeds: [embed] });
  } catch (error) {
    console.error('Error handling my-memories command:', error);
    await interaction.editReply('Error retrieving your memories. Please try again later.');
  }
}

// Handle /forget command
async function handleForget(interaction, options) {
  await interaction.deferReply({ ephemeral: true });

  const keyword = options.getString('keyword');

  try {
    let deletedCount;

    if (keyword.toLowerCase() === 'all') {
      deletedCount = await clearAllUserMemories(interaction.user.id);
    } else {
      deletedCount = await removeUserFactByKeyword(interaction.user.id, keyword);
    }

    if (deletedCount > 0) {
      const embed = new EmbedBuilder()
        .setColor('#4CAF50')
        .setTitle('🗑️ Memories Deleted')
        .setDescription(keyword.toLowerCase() === 'all'
          ? `Cleared all **${deletedCount}** memories about you. Fresh start!`
          : `Deleted **${deletedCount}** memory/memories matching "${keyword}".`)
        .setTimestamp();
      await interaction.editReply({ embeds: [embed] });
    } else {
      await interaction.editReply(`No memories found matching "${keyword}". Use /my-memories to see what I remember.`);
    }
  } catch (error) {
    console.error('Error handling forget command:', error);
    await interaction.editReply('Error deleting memories. Please try again later.');
  }
}

// Handle database sync command
async function handleDatabaseSync(interaction, days) {
  await interaction.deferReply({ ephemeral: true });
  
  try {
    // Send initial response
    await interaction.editReply(`Starting database sync for the past ${days} days. This may take a while...`);
    
    // First, tell the user we're working on it
    await interaction.editReply(`Started syncing ${days} days of data. This operation will continue in the background and may take several minutes. You'll be notified when it's complete.`);
    
    // Now run the sync process in the background
    syncDatabase(days, interaction.user.id, interaction.channelId);
    
  } catch (error) {
    console.error('Error starting database sync:', error);
    try {
      await interaction.editReply('Error starting database sync. Check the console for details.');
    } catch (followupError) {
      console.error('Could not send error response:', followupError);
    }
  }
}

// Function to run database sync in the background
async function syncDatabase(days, userId, channelId) {
  try {
    console.log(`Starting background database sync for ${days} days`);
    
    // Get the starting trade count
    const startStats = db.getDatabaseStats();
    const startingTradeCount = startStats.tradeCount;
    
    // Fetch messages from the feed channel
    const messages = await fetchHistoricalMessages(client.feedMonitorConfig.feedChannelId, days);
    console.log(`Found ${messages.length} messages to process`);
    
    // Process messages in batches to avoid overwhelming the database
    let processedCount = 0;
    let newTradeCount = 0;
    const BATCH_SIZE = 100;
    
    for (let i = 0; i < messages.length; i += BATCH_SIZE) {
      const batch = messages.slice(i, i + BATCH_SIZE);
      
      // Process this batch
      for (const message of batch) {
        const trade = processTradeMessage(message, false); // Don't post alerts for historical trades
        if (trade) {
          newTradeCount++;
        }
        processedCount++;
      }
      
      // Log progress periodically
      if (i % 1000 === 0 || i + BATCH_SIZE >= messages.length) {
        console.log(`Processed ${processedCount}/${messages.length} messages, found ${newTradeCount} trades`);
      }
      
      // Small delay to prevent database locking issues
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    
    // Get updated stats
    const endStats = db.getDatabaseStats();
    const finalTradeCount = endStats.tradeCount;
    const tradesAdded = finalTradeCount - startingTradeCount;
    
    // Create a result embed
    const resultEmbed = new EmbedBuilder()
      .setColor('#4CAF50')
      .setTitle('✅ Database Sync Complete')
      .setDescription(`Successfully completed syncing trading data for the past ${days} days.`)
      .addFields(
        { name: 'Messages Processed', value: `${messages.length}`, inline: true },
        { name: 'New Trades Added', value: `${tradesAdded}`, inline: true },
        { name: 'Total Trades in Database', value: `${finalTradeCount}`, inline: true },
        { name: 'Oldest Trade', value: endStats.oldestTrade, inline: true },
        { name: 'Newest Trade', value: endStats.newestTrade, inline: true }
      )
      .setFooter({ text: 'DLMM Copy Trading - Database Sync Complete' })
      .setTimestamp();
    
    // Update the last processed timestamp
    client.tradeHistory.lastProcessedTimestamp = db.getNewestTradeTimestamp();
    
    // Send a new message to notify that sync is complete
    const channel = await client.channels.fetch(channelId);
    
    await channel.send({ 
      content: `<@${userId}> Database sync complete!`,
      embeds: [resultEmbed]
    });
    
    console.log(`Database sync complete: ${tradesAdded} trades added from ${messages.length} messages`);
  } catch (error) {
    console.error('Error during background database sync:', error);
    
    // Try to notify the user
    try {
      const channel = await client.channels.fetch(channelId);
      
      await channel.send({
        content: `<@${userId}> Database sync failed! Check the console logs for details.`,
      });
    } catch (notifyError) {
      console.error('Could not notify user about sync failure:', notifyError);
    }
  }
}

// Function to fetch historical messages based on time period
async function fetchHistoricalMessages(channelId, days = 1) {
  try {
    const channel = await client.channels.fetch(channelId);
    if (!channel) {
      console.log(`Channel with ID ${channelId} not found`);
      return [];
    }
    
    // Calculate the cutoff timestamp (X days ago)
    const cutoffTimestamp = Date.now() - (days * 24 * 60 * 60 * 1000);
    console.log(`Fetching messages since ${new Date(cutoffTimestamp).toLocaleString()}`);
    
    let allMessages = [];
    let oldestMessageTimestamp = Date.now();
    let lastId = null;
    let batchCount = 0;
    let keepFetching = true;
    
    // Keep fetching until we've gone back far enough in time
    while (keepFetching) {
      batchCount++;
      // Fetch options - if we have a lastId, get messages before that ID
      const options = { limit: 100 };
      if (lastId) options.before = lastId;
      
      console.log(`Fetching batch #${batchCount}${lastId ? ` (before message ID: ${lastId})` : ''}`);
      
      // Fetch a batch of messages
      const messages = await channel.messages.fetch(options);
      
      // If no messages were returned, we're done
      if (messages.size === 0) {
        console.log('No more messages in channel, ending fetch');
        break;
      }
      
      console.log(`Got ${messages.size} messages in batch #${batchCount}`);
      
      // Process this batch
      let reachedCutoff = false;
      messages.forEach(msg => {
        // If message is newer than our cutoff, add it to our collection
        if (msg.createdTimestamp >= cutoffTimestamp) {
          allMessages.push(msg);
          
          // Update oldest timestamp for logging purposes
          if (msg.createdTimestamp < oldestMessageTimestamp) {
            oldestMessageTimestamp = msg.createdTimestamp;
          }
        } else {
          // We've reached messages older than our cutoff
          reachedCutoff = true;
        }
      });
      
      // Get the last message ID for pagination
      const lastMessage = messages.last();
      lastId = lastMessage.id;
      
      // If we've found messages older than our cutoff, we can stop
      if (reachedCutoff || lastMessage.createdTimestamp < cutoffTimestamp) {
        console.log(`Reached cutoff time (${new Date(cutoffTimestamp).toLocaleString()}), ending fetch`);
        keepFetching = false;
      }
      
      // Add a small delay to avoid hitting rate limits
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    
    console.log(`Fetched a total of ${allMessages.length} messages within the ${days}-day period`);
    if (allMessages.length > 0) {
      console.log(`Oldest message: ${new Date(oldestMessageTimestamp).toLocaleString()}`);
      console.log(`Newest message: ${new Date(allMessages[0].createdTimestamp).toLocaleString()}`);
    }
    
    return allMessages;
  } catch (error) {
    console.error('Error fetching historical messages:', error);
    return [];
  }
}

// ================ FORWARDING HANDLERS ================

// Add these command handlers for message forwarding
async function handleSetupForwarding(interaction, options) {
  if (!ADMIN_USER_IDS.includes(interaction.user.id)) {
    return await interaction.reply({ 
      content: 'You do not have permission to use this command. Only admins can configure message forwarding.', 
      ephemeral: true 
    });
  }

  await interaction.deferReply({ ephemeral: true });

  const webhookUrl = options.getString('webhook-url');
  const sourceChannel = options.getChannel('source-channel') || interaction.channel;

  // Validate webhook URL
  if (!webhookUrl.includes('discord.com/api/webhooks/')) {
    return await interaction.editReply('Invalid webhook URL. Please provide a valid Discord webhook URL.');
  }

  // Test the webhook
  try {
    const testResponse = await axios.post(webhookUrl, {
      content: '🔗 Message forwarding test - Configuration successful!',
      username: 'Forwarding Bot',
      avatar_url: client.user.displayAvatarURL()
    });

    if (testResponse.status === 204) {
      // Save configuration
      forwardingConfig = {
        sourceChannelId: sourceChannel.id,
        webhookUrl: webhookUrl,
        enabled: true
      };
      saveForwardingConfig();

      const setupEmbed = new EmbedBuilder()
        .setColor('#4CAF50')
        .setTitle('🔗 Message Forwarding Setup Complete')
        .setDescription('Successfully configured message forwarding!')
        .addFields(
          { name: 'Source Channel', value: `<#${sourceChannel.id}>`, inline: true },
          { name: 'Status', value: '✅ Enabled', inline: true },
          { name: 'Features', value: '• Text message forwarding\n• Image forwarding\n• Preserves sender name & avatar', inline: false }
        )
        .setFooter({ text: 'Messages from the source channel will now be forwarded' })
        .setTimestamp();

      await interaction.editReply({ embeds: [setupEmbed] });
      console.log(`Message forwarding set up: ${sourceChannel.name} -> webhook destination`);
    }
  } catch (error) {
    console.error('Webhook test failed:', error);
    await interaction.editReply('Failed to test webhook. Please check the webhook URL and permissions.');
  }
}

async function handleToggleForwarding(interaction) {
  if (!ADMIN_USER_IDS.includes(interaction.user.id)) {
    return await interaction.reply({ 
      content: 'You do not have permission to use this command.', 
      ephemeral: true 
    });
  }

  if (!forwardingConfig.sourceChannelId || !forwardingConfig.webhookUrl) {
    return await interaction.reply({ 
      content: 'Message forwarding is not configured. Use `/setup-forwarding` first.', 
      ephemeral: true 
    });
  }

  forwardingConfig.enabled = !forwardingConfig.enabled;
  saveForwardingConfig();

  const statusEmbed = new EmbedBuilder()
    .setColor(forwardingConfig.enabled ? '#4CAF50' : '#F44336')
    .setTitle('🔗 Message Forwarding Status')
    .setDescription(`Message forwarding is now **${forwardingConfig.enabled ? 'Enabled' : 'Disabled'}**`)
    .addFields(
      { name: 'Source Channel', value: `<#${forwardingConfig.sourceChannelId}>`, inline: true },
      { name: 'Status', value: forwardingConfig.enabled ? '✅ Enabled' : '❌ Disabled', inline: true }
    )
    .setTimestamp();

  await interaction.reply({ embeds: [statusEmbed], ephemeral: true });
}

async function handleForwardingStatus(interaction) {
  if (!ADMIN_USER_IDS.includes(interaction.user.id)) {
    return await interaction.reply({
      content: 'You do not have permission to use this command.',
      ephemeral: true
    });
  }
  const statusEmbed = new EmbedBuilder()
    .setColor(forwardingConfig.enabled ? '#4CAF50' : '#F44336')
    .setTitle('🔗 Message Forwarding Status')
    .setDescription('Current forwarding configuration:');

  if (forwardingConfig.sourceChannelId && forwardingConfig.webhookUrl) {
    statusEmbed.addFields(
      { name: 'Source Channel', value: `<#${forwardingConfig.sourceChannelId}>`, inline: true },
      { name: 'Status', value: forwardingConfig.enabled ? '✅ Enabled' : '❌ Disabled', inline: true },
      { name: 'Webhook', value: '✅ Configured', inline: true }
    );
  } else {
    statusEmbed.setDescription('❌ Message forwarding is not configured.\nUse `/setup-forwarding` to set it up.');
  }

  statusEmbed.setTimestamp();
  await interaction.reply({ embeds: [statusEmbed], ephemeral: true });
}

// Function to forward message via webhook
async function forwardMessage(message) {
  if (!forwardingConfig.enabled || 
      !forwardingConfig.webhookUrl || 
      message.channelId !== forwardingConfig.sourceChannelId ||
      message.author.bot) {
    return;
  }

  try {
    // Prepare the webhook payload
    const webhookPayload = {
      username: `${message.author.displayName || message.author.username} (Forwarded from Valhalla)`,
      avatar_url: message.author.displayAvatarURL({ size: 128 }),
      content: message.content || null
    };

    // Handle attachments (images, files)
    if (message.attachments.size > 0) {
      const attachments = Array.from(message.attachments.values());
      
      // For images, we can include them directly in the webhook
      const imageAttachments = attachments.filter(att => 
        att.contentType && att.contentType.startsWith('image/')
      );
      
      if (imageAttachments.length > 0) {
        // Add images as embeds
        webhookPayload.embeds = imageAttachments.map(img => ({
          image: { url: img.url },
          color: 0x7289DA
        }));
      }
      
      // For non-image files, add them as text with download links
      const otherAttachments = attachments.filter(att => 
        !att.contentType || !att.contentType.startsWith('image/')
      );
      
      if (otherAttachments.length > 0) {
        const attachmentLinks = otherAttachments.map(att => 
          `📎 [${att.name}](${att.url})`
        ).join('\n');
        
        webhookPayload.content = webhookPayload.content 
          ? `${webhookPayload.content}\n\n${attachmentLinks}`
          : attachmentLinks;
      }
    }

    // Handle embeds from the original message
    if (message.embeds.length > 0) {
      if (!webhookPayload.embeds) webhookPayload.embeds = [];
      
      // Forward original embeds (with some filtering to avoid issues)
      message.embeds.forEach(embed => {
        if (embed.data) {
          webhookPayload.embeds.push(embed.data);
        }
      });
    }

    // Send via webhook
    const response = await axios.post(forwardingConfig.webhookUrl, webhookPayload, {
      headers: {
        'Content-Type': 'application/json'
      }
    });

    if (response.status === 204) {
      console.log(`Forwarded message from ${message.author.username} in ${message.channel.name}`);
    }

  } catch (error) {
    console.error('Error forwarding message:', error.response?.data || error.message);
    
    // If webhook is invalid, disable forwarding
    if (error.response?.status === 404) {
      console.log('Webhook not found, disabling forwarding');
      forwardingConfig.enabled = false;
      saveForwardingConfig();
    }
  }
}

// ================ UTILITY FUNCTIONS ================

// Function to update Solana price status
async function updateSolanaPrice() {
  try {
    const response = await axios.get('https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd');
    const solPrice = response.data.solana.usd;
    
    client.user.setPresence({
      activities: [{ 
        name: `SOL: ${solPrice}`, 
        type: ActivityType.Watching 
      }],
      status: 'online'
    });
    
    console.log(`Updated SOL price status: ${solPrice}`);
  } catch (error) {
    console.error('Error updating Solana price:', error.message);
    client.user.setPresence({
      activities: [{ 
        name: 'DLMM Copy Trading', 
        type: ActivityType.Watching 
      }],
      status: 'online'
    });
  }
}

// ================ EVENT LISTENERS ================

// Single consolidated messageCreate handler
client.on('messageCreate', async (message) => {
  // Forward messages via webhook (skips bots internally)
  await forwardMessage(message);

  // Skip bot messages for everything else
  if (message.author.bot) return;

  // Store messages in tracked channels for AI context
  if (TRACKED_CHANNELS.includes(message.channel.id)) {
    try {
      await storeConversationMessage(
        message.channel.id,
        message.id,
        message.author.id,
        message.author.username,
        message.content
      );
    } catch (err) {
      console.error('Failed to store message:', err);
    }
  }

  // Handle AI mentions
  await handleAI(message);

  // Process trade feed messages
  if (client.feedMonitorConfig && client.feedMonitorConfig.enabled &&
      message.channelId === client.feedMonitorConfig.feedChannelId) {
    if (!client.tradeHistory.lastProcessedTimestamp ||
        message.createdTimestamp > client.tradeHistory.lastProcessedTimestamp) {
      processTradeMessage(message, true);
      client.tradeHistory.lastProcessedTimestamp = message.createdTimestamp;
    }
  }
});

// Handle interactions
client.on('interactionCreate', async interaction => {
  if (!interaction.isCommand()) return;
  
  const { commandName, options } = interaction;
  
  if (commandName === 'create-image') {
    await handleImageGeneration(interaction, options);
  } else if (commandName === 'ratio-calculate') {
    await handleRatioCalculation(interaction, options);
  } else if (commandName === 'ratio-help') {
    await handleHelp(interaction);
  } else if (commandName === 'sol-price') {
    await handleSolPrice(interaction);
  } else if (commandName === 'setup-feed-monitor') {
    if (!ADMIN_USER_IDS.includes(interaction.user.id)) {
      return await interaction.reply({ 
        content: 'You do not have permission to use this command. Only admins can configure the feed monitor.', 
        ephemeral: true 
      });
    }
    await handleSetupFeedMonitor(interaction, options);
  } else if (commandName === 'force-summary') {
    if (!ADMIN_USER_IDS.includes(interaction.user.id)) {
      return await interaction.reply({ 
        content: 'You do not have permission to use this command. Only admins can force a summary.', 
        ephemeral: true 
      });
    }
    const days = options.getNumber('days') || 1;
    await handleForceSummary(interaction, days);
  } else if (commandName === 'db-stats') {
    if (!ADMIN_USER_IDS.includes(interaction.user.id)) {
      return await interaction.reply({ 
        content: 'You do not have permission to use this command.', 
        ephemeral: true 
      });
    }
    await handleDatabaseStats(interaction);
  } else if (commandName === 'sync-database') {
    if (!ADMIN_USER_IDS.includes(interaction.user.id)) {
      return await interaction.reply({ 
        content: 'You do not have permission to use this command.', 
        ephemeral: true 
      });
    }
    const days = options.getNumber('days') || 7;
    await handleDatabaseSync(interaction, days);
  } else if (commandName === 'setup-forwarding') {
    await handleSetupForwarding(interaction, options);
  } else if (commandName === 'toggle-forwarding') {
    await handleToggleForwarding(interaction);
  } else if (commandName === 'forwarding-status') {
    await handleForwardingStatus(interaction);
  } else if (commandName === 'my-memories') {
    await handleMyMemories(interaction);
  } else if (commandName === 'forget') {
    await handleForget(interaction, options);
  } else if (commandName === 'weekly-summary') {
    if (!ADMIN_USER_IDS.includes(interaction.user.id)) {
      return await interaction.reply({
        content: 'You do not have permission to use this command.',
        ephemeral: true
      });
    }
    await handleForceSummary(interaction, 7);
  } else if (commandName === 'monthly-summary') {
    if (!ADMIN_USER_IDS.includes(interaction.user.id)) {
      return await interaction.reply({
        content: 'You do not have permission to use this command.',
        ephemeral: true
      });
    }
    await handleForceSummary(interaction, 30);
  }
});

// ================ BOT INITIALIZATION ================

// Register slash commands and initialize bot
client.once('ready', async () => {
  console.log(`Bot is online as ${client.user.tag}`);
  
  try {
    // Initialize both databases
    db.initDatabase();
    db.migrateDatabaseToV2();
    db.migrateHourlyStatsToV2();
    db.migrateHourlyStatsToV3();
    console.log('Trade database initialized and migrated');
    
    await initializeAIDatabase();
    console.log('AI database initialized');
    
    loadForwardingConfig();
    console.log('Message forwarding configuration loaded');

    // Log database stats
    const dbStats = db.getDatabaseStats();
    console.log('Database stats:', dbStats);
    
    const rest = new REST({ version: '10' }).setToken(process.env.BOT_TOKEN);
    const GUILD_ID = process.env.GUILD_ID;
    
    // Clear existing commands first to prevent duplicates
    if (GUILD_ID) {
      console.log(`Clearing all guild commands for guild ID: ${GUILD_ID}`);
      await rest.put(
        Routes.applicationGuildCommands(client.user.id, GUILD_ID),
        { body: [] }
      );
      
      console.log('Clearing all global commands to prevent duplicates');
      await rest.put(
        Routes.applicationCommands(client.user.id),
        { body: [] }
      );
      
      console.log(`Registering commands to guild ID: ${GUILD_ID}`);
      await rest.put(
        Routes.applicationGuildCommands(client.user.id, GUILD_ID),
        { body: commands }
      );
      
      console.log('Successfully registered guild commands! Commands should update instantly.');
    } else {
      console.log('Clearing all global commands before registering');
      await rest.put(
        Routes.applicationCommands(client.user.id),
        { body: [] }
      );
      
      console.log('Registering global application commands');
      await rest.put(
        Routes.applicationCommands(client.user.id),
        { body: commands }
      );
      
      console.log('Successfully registered global commands. Note: Global commands may take up to 1 hour to update.');
    }
    
    // Initialize Solana price status
    updateSolanaPrice();
    setInterval(updateSolanaPrice, 5 * 60 * 1000);
    
    // Load saved configuration
    const config = loadConfig();
    if (config.feedMonitors && config.feedMonitors.length > 0) {
      const monitor = config.feedMonitors[0];
      client.feedMonitorConfig = {
        feedChannelId: monitor.feedChannelId,
        targetChannelId: monitor.targetChannelId,
        secondaryChannelId: monitor.secondaryChannelId,
        minProfitPercent: monitor.minProfitPercent,
        enabled: monitor.enabled
      };
      
      console.log(`Restored feed monitor configuration for channel ${monitor.feedChannelId}`);
      console.log('Monitoring DLMM feed for high-profit positions...');
      
      client.tradeHistory = {
        lastProcessedTimestamp: db.getNewestTradeTimestamp(),
        trades: []
      };
      
      scheduleNextSummary();
    } else {
      console.log('No feed monitor configuration found');
    }
    
    // Schedule context cleanup for AI
    scheduleContextCleanup();

    // Schedule daily reset for escalating profit alerts
    scheduleDailyReset();
    
    // Setup token detection
    tokenModule.setupTokenDetection(client);
    console.log('Token detection system activated!');
    
  } catch (error) {
    console.error('Error during startup:', error);
  }
});

// ================ CLEANUP ================

// Clean up when the process exits
process.on('SIGINT', () => {
  console.log('Shutting down bot...');
  db.closeDatabase();
  aiDb.close();
  process.exit(0);
});

process.on('SIGTERM', () => {
  console.log('Shutting down bot...');
  db.closeDatabase();
  aiDb.close();
  process.exit(0);
});

// ================ START BOT ================

if (!process.env.BOT_TOKEN) {
  console.error('FATAL: BOT_TOKEN is not set in .env');
  process.exit(1);
}
client.login(process.env.BOT_TOKEN);