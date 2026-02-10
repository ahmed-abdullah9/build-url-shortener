const express = require('express');
const mysql = require('mysql2/promise');
const cors = require('cors');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const { body, validationResult } = require('express-validator');
const QRCode = require('qrcode');
const useragent = require('user-agent-parser');
const geoip = require('geoip-lite');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(cors());
app.use(express.json());

// Rate limiting
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100, // Limit each IP to 100 requests per windowMs
  message: { error: 'Too many requests, please try again later.' }
});
app.use('/api/shorten', limiter);

// Database connection
const dbConfig = {
  host: 'localhost',
  user: 'root',
  password: 'root',
  database: 'shorturl_db'
};

let db;

// Initialize database
async function initializeDB() {
  try {
    // Create database if it doesn't exist
    const connection = await mysql.createConnection({
      host: dbConfig.host,
      user: dbConfig.user,
      password: dbConfig.password
    });
    
    await connection.execute('CREATE DATABASE IF NOT EXISTS shorturl_db');
    await connection.end();

    // Connect to the database
    db = await mysql.createConnection(dbConfig);
    console.log('Connected to MySQL database');

    // Create tables
    await createTables();
  } catch (error) {
    console.error('Database connection failed:', error);
    process.exit(1);
  }
}

async function createTables() {
  try {
    // URLs table
    const urlsTable = `
      CREATE TABLE IF NOT EXISTS urls (
        id INT AUTO_INCREMENT PRIMARY KEY,
        original_url TEXT NOT NULL,
        short_code VARCHAR(255) UNIQUE NOT NULL,
        custom_alias VARCHAR(255),
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        expires_at TIMESTAMP NULL,
        is_active BOOLEAN DEFAULT true,
        INDEX idx_short_code (short_code),
        INDEX idx_custom_alias (custom_alias)
      )
    `;

    // Clicks table
    const clicksTable = `
      CREATE TABLE IF NOT EXISTS clicks (
        id INT AUTO_INCREMENT PRIMARY KEY,
        url_id INT NOT NULL,
        clicked_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        ip_hash VARCHAR(255),
        referrer TEXT,
        user_agent TEXT,
        country VARCHAR(100),
        city VARCHAR(100),
        device_type VARCHAR(50),
        browser VARCHAR(100),
        FOREIGN KEY (url_id) REFERENCES urls(id) ON DELETE CASCADE,
        INDEX idx_url_id (url_id),
        INDEX idx_clicked_at (clicked_at)
      )
    `;

    await db.execute(urlsTable);
    await db.execute(clicksTable);
    console.log('Database tables created successfully');
  } catch (error) {
    console.error('Error creating tables:', error);
  }
}

// Utility functions
function generateShortCode(length = 6) {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let result = '';
  for (let i = 0; i < length; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return result;
}

function hashIP(ip) {
  return crypto.createHash('sha256').update(ip + 'shorturl_salt').digest('hex');
}

function parseUserAgent(userAgent) {
  const parsed = useragent(userAgent);
  return {
    browser: `${parsed.browser.name} ${parsed.browser.version}`.trim(),
    device: parsed.device.type || 'desktop'
  };
}

function getLocation(ip) {
  const geo = geoip.lookup(ip);
  if (geo) {
    return {
      country: geo.country,
      city: geo.city
    };
  }
  return { country: 'Unknown', city: 'Unknown' };
}

// API Routes

// Shorten URL
app.post('/api/shorten', [
  body('url').isURL().withMessage('Please provide a valid URL'),
  body('customAlias').optional().isLength({ min: 3, max: 50 }).withMessage('Custom alias must be 3-50 characters'),
  body('expiresAt').optional().isISO8601().withMessage('Invalid expiration date')
], async (req, res) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ error: errors.array()[0].msg });
  }

  try {
    const { url, customAlias, expiresAt } = req.body;
    let shortCode = customAlias;

    // If no custom alias, generate short code
    if (!shortCode) {
      do {
        shortCode = generateShortCode();
        const [existing] = await db.execute('SELECT id FROM urls WHERE short_code = ?', [shortCode]);
        if (existing.length === 0) break;
      } while (true);
    } else {
      // Check if custom alias already exists
      const [existing] = await db.execute('SELECT id FROM urls WHERE short_code = ?', [shortCode]);
      if (existing.length > 0) {
        return res.status(400).json({ error: 'Custom alias already exists' });
      }
    }

    // Insert URL
    const [result] = await db.execute(
      'INSERT INTO urls (original_url, short_code, custom_alias, expires_at) VALUES (?, ?, ?, ?)',
      [url, shortCode, customAlias || null, expiresAt || null]
    );

    // Generate QR code
    const shortUrl = `${req.protocol}://${req.get('host')}/${shortCode}`;
    const qrCode = await QRCode.toDataURL(shortUrl);

    res.json({
      success: true,
      id: result.insertId,
      shortCode,
      shortUrl,
      originalUrl: url,
      qrCode,
      createdAt: new Date().toISOString(),
      expiresAt: expiresAt || null
    });
  } catch (error) {
    console.error('Error shortening URL:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Get all links with stats
app.get('/api/links', async (req, res) => {
  try {
    const query = `
      SELECT 
        u.id,
        u.original_url,
        u.short_code,
        u.custom_alias,
        u.created_at,
        u.expires_at,
        u.is_active,
        COUNT(c.id) as click_count
      FROM urls u
      LEFT JOIN clicks c ON u.id = c.url_id
      GROUP BY u.id
      ORDER BY u.created_at DESC
    `;

    const [links] = await db.execute(query);

    // Generate QR codes for each link
    const linksWithQR = await Promise.all(links.map(async (link) => {
      const shortUrl = `${req.protocol}://${req.get('host')}/${link.short_code}`;
      const qrCode = await QRCode.toDataURL(shortUrl);
      return {
        ...link,
        shortUrl,
        qrCode,
        clickCount: parseInt(link.click_count) || 0
      };
    }));

    res.json({ success: true, links: linksWithQR });
  } catch (error) {
    console.error('Error fetching links:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Get detailed analytics for a specific link
app.get('/api/links/:id/stats', async (req, res) => {
  try {
    const linkId = req.params.id;

    // Get link info
    const [linkInfo] = await db.execute('SELECT * FROM urls WHERE id = ?', [linkId]);
    if (linkInfo.length === 0) {
      return res.status(404).json({ error: 'Link not found' });
    }

    // Get total clicks
    const [totalClicks] = await db.execute('SELECT COUNT(*) as total FROM clicks WHERE url_id = ?', [linkId]);

    // Get clicks by date (last 30 days)
    const [clicksByDate] = await db.execute(`
      SELECT DATE(clicked_at) as date, COUNT(*) as clicks
      FROM clicks 
      WHERE url_id = ? AND clicked_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)
      GROUP BY DATE(clicked_at)
      ORDER BY date ASC
    `, [linkId]);

    // Get clicks by country
    const [clicksByCountry] = await db.execute(`
      SELECT country, COUNT(*) as clicks
      FROM clicks 
      WHERE url_id = ? AND country IS NOT NULL
      GROUP BY country
      ORDER BY clicks DESC
      LIMIT 10
    `, [linkId]);

    // Get clicks by referrer
    const [clicksByReferrer] = await db.execute(`
      SELECT 
        CASE 
          WHEN referrer IS NULL OR referrer = '' THEN 'Direct'
          WHEN referrer LIKE '%google%' THEN 'Google'
          WHEN referrer LIKE '%facebook%' THEN 'Facebook'
          WHEN referrer LIKE '%twitter%' THEN 'Twitter'
          WHEN referrer LIKE '%linkedin%' THEN 'LinkedIn'
          ELSE 'Other'
        END as source,
        COUNT(*) as clicks
      FROM clicks 
      WHERE url_id = ?
      GROUP BY source
      ORDER BY clicks DESC
    `, [linkId]);

    // Get clicks by device type
    const [clicksByDevice] = await db.execute(`
      SELECT device_type, COUNT(*) as clicks
      FROM clicks 
      WHERE url_id = ?
      GROUP BY device_type
      ORDER BY clicks DESC
    `, [linkId]);

    // Get clicks by browser
    const [clicksByBrowser] = await db.execute(`
      SELECT browser, COUNT(*) as clicks
      FROM clicks 
      WHERE url_id = ?
      GROUP BY browser
      ORDER BY clicks DESC
      LIMIT 10
    `, [linkId]);

    res.json({
      success: true,
      link: linkInfo[0],
      stats: {
        totalClicks: totalClicks[0].total,
        clicksByDate: clicksByDate,
        clicksByCountry: clicksByCountry,
        clicksByReferrer: clicksByReferrer,
        clicksByDevice: clicksByDevice,
        clicksByBrowser: clicksByBrowser
      }
    });
  } catch (error) {
    console.error('Error fetching link stats:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Delete link
app.delete('/api/links/:id', async (req, res) => {
  try {
    const linkId = req.params.id;
    
    const [result] = await db.execute('DELETE FROM urls WHERE id = ?', [linkId]);
    
    if (result.affectedRows === 0) {
      return res.status(404).json({ error: 'Link not found' });
    }

    res.json({ success: true, message: 'Link deleted successfully' });
  } catch (error) {
    console.error('Error deleting link:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Redirect route (must be last)
app.get('/:shortCode', async (req, res) => {
  try {
    const shortCode = req.params.shortCode;

    // Get URL info
    const [urlData] = await db.execute(
      'SELECT * FROM urls WHERE short_code = ? AND is_active = true',
      [shortCode]
    );

    if (urlData.length === 0) {
      return res.status(404).json({ error: 'Short URL not found' });
    }

    const url = urlData[0];

    // Check if expired
    if (url.expires_at && new Date() > new Date(url.expires_at)) {
      return res.status(410).json({ error: 'Short URL has expired' });
    }

    // Track click
    const clientIP = req.ip || req.connection.remoteAddress || req.socket.remoteAddress;
    const userAgent = req.headers['user-agent'] || '';
    const referrer = req.headers.referer || '';

    const ipHash = hashIP(clientIP);
    const { browser, device } = parseUserAgent(userAgent);
    const { country, city } = getLocation(clientIP);

    await db.execute(`
      INSERT INTO clicks (url_id, ip_hash, referrer, user_agent, country, city, device_type, browser)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `, [url.id, ipHash, referrer, userAgent, country, city, device, browser]);

    // Redirect
    res.redirect(url.original_url);
  } catch (error) {
    console.error('Error processing redirect:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Health check
app.get('/api/health', (req, res) => {
  res.json({ status: 'OK', timestamp: new Date().toISOString() });
});

// Start server
initializeDB().then(() => {
  app.listen(PORT, () => {
    console.log(`ShortURL server running on port ${PORT}`);
  });
});

module.exports = app;