// database.js - Updated to track SOL gains separately
const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

// Ensure the data directory exists
const DATA_DIR = path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

// Connect to the database
const DB_PATH = path.join(DATA_DIR, 'trades.db');
const db = new Database(DB_PATH);

// Initialize the database
function initDatabase() {
  // Enable foreign keys
  db.pragma('foreign_keys = ON');

  // Create trades table
  db.prepare(`
    CREATE TABLE IF NOT EXISTS trades (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id TEXT UNIQUE NOT NULL,
      token TEXT NOT NULL,
      profit_percent REAL NOT NULL,
      sol_amount REAL DEFAULT 0,
      timestamp INTEGER NOT NULL,
      is_win INTEGER NOT NULL,
      user_id TEXT
    )
  `).run();

  // Create hourly_stats table
  db.prepare(`
    CREATE TABLE IF NOT EXISTS hourly_stats (
      hour_key TEXT PRIMARY KEY,
      timestamp INTEGER NOT NULL,
      total_trades INTEGER NOT NULL,
      wins INTEGER NOT NULL,
      losses INTEGER NOT NULL,
      total_profit_percent REAL NOT NULL,
      total_sol_amount REAL DEFAULT 0,
      total_sol_gains REAL DEFAULT 0,
      average_profit_percent REAL NOT NULL
    )
  `).run();

  // Create index for faster querying by timestamp
  db.prepare(`
    CREATE INDEX IF NOT EXISTS idx_trades_timestamp ON trades (timestamp)
  `).run();

  console.log('Database initialized');
  return db;
}

// Database migration functions
function migrateDatabaseToV2() {
  try {
    // Check if sol_amount column exists by trying to add it
    db.prepare("ALTER TABLE trades ADD COLUMN sol_amount REAL DEFAULT 0").run();
    console.log('Database migrated to v2: sol_amount column added');
  } catch (error) {
    if (error.message.includes('duplicate column name')) {
      console.log('Database already migrated: sol_amount column exists');
    } else {
      console.error('Error adding sol_amount column:', error);
      throw error;
    }
  }
}

function migrateHourlyStatsToV2() {
  try {
    // Check if total_sol_amount column exists by trying to add it
    db.prepare("ALTER TABLE hourly_stats ADD COLUMN total_sol_amount REAL DEFAULT 0").run();
    console.log('Hourly stats table migrated to v2: total_sol_amount column added');
  } catch (error) {
    if (error.message.includes('duplicate column name')) {
      console.log('Hourly stats already migrated: total_sol_amount column exists');
    } else {
      console.error('Error adding total_sol_amount column to hourly_stats:', error);
      throw error;
    }
  }
}

function migrateHourlyStatsToV3() {
  try {
    // Check if total_sol_gains column exists by trying to add it
    db.prepare("ALTER TABLE hourly_stats ADD COLUMN total_sol_gains REAL DEFAULT 0").run();
    console.log('Hourly stats table migrated to v3: total_sol_gains column added');
    
    // Update existing hourly stats to calculate gains from the trades
    const hourlyStats = db.prepare('SELECT hour_key FROM hourly_stats WHERE hour_key IS NOT NULL').all();
    
    console.log(`Found ${hourlyStats.length} hourly stats to update with SOL gains data`);
    
    let updatedCount = 0;
    for (const stat of hourlyStats) {
      try {
        // Check if hour_key is valid before processing
        if (!stat.hour_key || typeof stat.hour_key !== 'string') {
          console.log(`Skipping invalid hour_key: ${stat.hour_key}`);
          continue;
        }
        
        // Parse the hour key to get the time range
        const parts = stat.hour_key.split('-');
        if (parts.length !== 4) {
          console.log(`Skipping malformed hour_key: ${stat.hour_key}`);
          continue;
        }
        
        const [year, month, day, hour] = parts.map(Number);
        
        // Validate the parsed values
        if (isNaN(year) || isNaN(month) || isNaN(day) || isNaN(hour)) {
          console.log(`Skipping hour_key with invalid numbers: ${stat.hour_key}`);
          continue;
        }
        
        const startTime = new Date(year, month - 1, day, hour, 0, 0, 0).getTime();
        const endTime = new Date(year, month - 1, day, hour, 59, 59, 999).getTime();
        
        // Calculate total SOL gains for this hour (only positive amounts)
        const gainsResult = db.prepare(`
          SELECT SUM(sol_amount) as total_gains
          FROM trades
          WHERE timestamp >= ? AND timestamp <= ? AND sol_amount > 0
        `).get(startTime, endTime);
        
        const totalGains = gainsResult.total_gains || 0;
        
        // Update the hourly stat
        db.prepare(`
          UPDATE hourly_stats
          SET total_sol_gains = ?
          WHERE hour_key = ?
        `).run(totalGains, stat.hour_key);
        
        updatedCount++;
      } catch (error) {
        console.error(`Error processing hour_key ${stat.hour_key}:`, error);
        continue;
      }
    }
    
    console.log(`Successfully updated ${updatedCount} hourly stat records with SOL gains data`);
    
    // Clean up any records with null hour_key if they exist
    const cleanupResult = db.prepare('DELETE FROM hourly_stats WHERE hour_key IS NULL').run();
    if (cleanupResult.changes > 0) {
      console.log(`Cleaned up ${cleanupResult.changes} hourly stats records with null hour_key`);
    }
    
  } catch (error) {
    if (error.message.includes('duplicate column name')) {
      console.log('Hourly stats already migrated: total_sol_gains column exists');
      
      // Still try to update existing records that might not have gains data
      try {
        const hourlyStats = db.prepare('SELECT hour_key, total_sol_gains FROM hourly_stats WHERE hour_key IS NOT NULL AND (total_sol_gains IS NULL OR total_sol_gains = 0)').all();
        
        console.log(`Found ${hourlyStats.length} existing hourly stats that need SOL gains calculation`);
        
        let updatedCount = 0;
        for (const stat of hourlyStats) {
          try {
            if (!stat.hour_key || typeof stat.hour_key !== 'string') continue;
            
            const parts = stat.hour_key.split('-');
            if (parts.length !== 4) continue;
            
            const [year, month, day, hour] = parts.map(Number);
            if (isNaN(year) || isNaN(month) || isNaN(day) || isNaN(hour)) continue;
            
            const startTime = new Date(year, month - 1, day, hour, 0, 0, 0).getTime();
            const endTime = new Date(year, month - 1, day, hour, 59, 59, 999).getTime();
            
            const gainsResult = db.prepare(`
              SELECT SUM(sol_amount) as total_gains
              FROM trades
              WHERE timestamp >= ? AND timestamp <= ? AND sol_amount > 0
            `).get(startTime, endTime);
            
            const totalGains = gainsResult.total_gains || 0;
            
            // Only update if there are actual gains to record
            if (totalGains > 0) {
              db.prepare(`
                UPDATE hourly_stats
                SET total_sol_gains = ?
                WHERE hour_key = ?
              `).run(totalGains, stat.hour_key);
              updatedCount++;
            }
          } catch (error) {
            console.error(`Error updating existing hour_key ${stat.hour_key}:`, error);
            continue;
          }
        }
        
        if (updatedCount > 0) {
          console.log(`Updated ${updatedCount} existing hourly stats with SOL gains data`);
        }
      } catch (updateError) {
        console.error('Error updating existing hourly stats:', updateError);
      }
    } else {
      console.error('Error adding total_sol_gains column to hourly_stats:', error);
      throw error;
    }
  }
}

// Add a trade to the database
function addTrade(trade) {
  try {
    // Check if trade already exists
    const existingTrade = db.prepare('SELECT id FROM trades WHERE message_id = ?').get(trade.messageId);
    if (existingTrade) {
      // Trade already exists, skip silently
      return false;
    }

    // Debug log
    console.log(`Adding trade to database: ${trade.token} (${trade.profitPercent}%, ${trade.solAmount || 0} SOL)`);

    // Insert the trade with SOL amount
    const result = db.prepare(`
      INSERT INTO trades (message_id, token, profit_percent, sol_amount, timestamp, is_win, user_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      trade.messageId,
      trade.token,
      trade.profitPercent,
      trade.solAmount || 0,
      trade.timestamp,
      trade.isWin ? 1 : 0,
      trade.userId || null
    );

    // Update hourly stats
    updateHourlyStats(trade);

    return result.lastInsertRowid;
  } catch (error) {
    console.error('Error adding trade to database:', error);
    console.error('Trade data:', JSON.stringify(trade));
    return false;
  }
}

// Update hourly statistics
function updateHourlyStats(trade) {
  try {
    // Calculate hour key (YYYY-MM-DD-HH)
    const date = new Date(trade.timestamp);
    const hourKey = `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}-${date.getHours()}`;

    // Check if hour already exists
    const hourData = db.prepare('SELECT * FROM hourly_stats WHERE hour_key = ?').get(hourKey);

    if (hourData) {
      // Update existing hour data
      const newTotalTrades = hourData.total_trades + 1;
      const newWins = hourData.wins + (trade.isWin ? 1 : 0);
      const newLosses = hourData.losses + (trade.isWin ? 0 : 1);
      const newTotalProfit = hourData.total_profit_percent + trade.profitPercent;
      const newTotalSolAmount = (hourData.total_sol_amount || 0) + (trade.solAmount || 0);
      
      // Only add to gains if SOL amount is positive
      const newTotalSolGains = (hourData.total_sol_gains || 0) + Math.max(0, trade.solAmount || 0);
      const newAvgProfit = newTotalProfit / newTotalTrades;

      db.prepare(`
        UPDATE hourly_stats
        SET total_trades = ?,
            wins = ?,
            losses = ?,
            total_profit_percent = ?,
            total_sol_amount = ?,
            total_sol_gains = ?,
            average_profit_percent = ?
        WHERE hour_key = ?
      `).run(
        newTotalTrades,
        newWins,
        newLosses,
        newTotalProfit,
        newTotalSolAmount,
        newTotalSolGains,
        newAvgProfit,
        hourKey
      );
    } else {
      // Insert new hour data
      db.prepare(`
        INSERT INTO hourly_stats (
          hour_key, timestamp, total_trades, wins, losses, 
          total_profit_percent, total_sol_amount, total_sol_gains, average_profit_percent
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        hourKey,
        date.getTime(),
        1,
        trade.isWin ? 1 : 0,
        trade.isWin ? 0 : 1,
        trade.profitPercent,
        trade.solAmount || 0,
        Math.max(0, trade.solAmount || 0), // Only positive amounts for gains
        trade.profitPercent
      );
    }
  } catch (error) {
    console.error('Error updating hourly stats:', error);
  }
}

// Get trades within a date range
function getTradesInTimeRange(startTime, endTime) {
  try {
    return db.prepare(`
      SELECT * FROM trades
      WHERE timestamp >= ? AND timestamp <= ?
      ORDER BY timestamp DESC
    `).all(startTime, endTime);
  } catch (error) {
    console.error('Error getting trades in time range:', error);
    return [];
  }
}

// Get hourly stats within a date range
function getHourlyStatsInTimeRange(startTime, endTime) {
  try {
    return db.prepare(`
      SELECT * FROM hourly_stats
      WHERE timestamp >= ? AND timestamp <= ?
      ORDER BY timestamp ASC
    `).all(startTime, endTime);
  } catch (error) {
    console.error('Error getting hourly stats in time range:', error);
    return [];
  }
}

// Get the timestamp of the newest trade
function getNewestTradeTimestamp() {
  try {
    const result = db.prepare(`
      SELECT MAX(timestamp) as newest_timestamp
      FROM trades
    `).get();
    
    return result.newest_timestamp || 0;
  } catch (error) {
    console.error('Error getting newest trade timestamp:', error);
    return 0;
  }
}

// Import trades from in-memory collection
function importTrades(trades) {
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO trades (message_id, token, profit_percent, sol_amount, timestamp, is_win, user_id)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  const importTradesBatch = db.transaction((tradeBatch) => {
    let successCount = 0;
    for (const trade of tradeBatch) {
      const result = stmt.run(
        trade.messageId,
        trade.token,
        trade.profitPercent,
        trade.solAmount || 0,
        trade.timestamp,
        trade.isWin ? 1 : 0,
        trade.userId || null
      );
      
      if (result.changes === 1) {
        successCount++;
        updateHourlyStats(trade);
      }
    }
    return successCount;
  });

  try {
    const imported = importTradesBatch(trades);
    console.log(`Imported ${imported} trades to database`);
    return imported;
  } catch (error) {
    console.error('Error importing trades to database:', error);
    return 0;
  }
}

// Get database statistics
function getDatabaseStats() {
  try {
    const tradeCount = db.prepare('SELECT COUNT(*) as count FROM trades').get().count;
    const hourlyStatsCount = db.prepare('SELECT COUNT(*) as count FROM hourly_stats').get().count;
    const oldestTradeResult = db.prepare('SELECT MIN(timestamp) as oldest FROM trades').get();
    const newestTradeResult = db.prepare('SELECT MAX(timestamp) as newest FROM trades').get();
    
    const oldestTrade = oldestTradeResult.oldest ? new Date(oldestTradeResult.oldest).toLocaleString() : 'N/A';
    const newestTrade = newestTradeResult.newest ? new Date(newestTradeResult.newest).toLocaleString() : 'N/A';
    
    return {
      tradeCount,
      hourlyStatsCount,
      oldestTrade,
      newestTrade
    };
  } catch (error) {
    console.error('Error getting database stats:', error);
    return {
      tradeCount: 0,
      hourlyStatsCount: 0,
      oldestTrade: 'N/A',
      newestTrade: 'N/A'
    };
  }
}

// Close the database connection
function closeDatabase() {
  db.close();
  console.log('Database connection closed');
}

module.exports = {
  initDatabase,
  migrateDatabaseToV2,
  migrateHourlyStatsToV2,
  migrateHourlyStatsToV3,
  addTrade,
  getTradesInTimeRange,
  getHourlyStatsInTimeRange,
  getNewestTradeTimestamp,
  importTrades,
  getDatabaseStats,
  closeDatabase
};