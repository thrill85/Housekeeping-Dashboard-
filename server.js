const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const nodemailer = require('nodemailer');
const cron = require('node-cron');
const path = require('path');
const crypto = require('crypto');
require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;

const sessions = new Map();

const dbPath = path.join(__dirname, 'data', 'housekeeping.db');
const db = new sqlite3.Database(dbPath, (err) => {
    if (err) console.error('Datenbankfehler:', err.message);
    else console.log('Verbunden mit SQLite-Datenbank.');
});

db.serialize(() => {
    db.run(`CREATE TABLE IF NOT EXISTS rooms (room TEXT PRIMARY KEY, resort TEXT NOT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP)`);
    db.run(`CREATE TABLE IF NOT EXISTS requests (id INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT NOT NULL, resort TEXT NOT NULL, timestamp DATETIME DEFAULT CURRENT_TIMESTAMP, processed_status INTEGER DEFAULT 0, processed_at TEXT, comment TEXT, requested_by TEXT DEFAULT 'Gast', linen_change INTEGER DEFAULT 0)`);
    db.run(`CREATE TABLE IF NOT EXISTS users (username TEXT PRIMARY KEY, password TEXT NOT NULL, role TEXT NOT NULL)`);
    db.run(`CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)`);

    const defaultAdminPass = process.env.ADMIN_PASSWORD || 'admin123';
    db.run(`INSERT OR IGNORE INTO users (username, password, role) VALUES ('admin', ?, 'Admin')`, [defaultAdminPass]);

    // Standard-Systemeinstellungen initialisieren
    db.run(`INSERT OR IGNORE INTO settings (key, value) VALUES ('timezone', 'Europe/Berlin')`);
    db.run(`INSERT OR IGNORE INTO settings (key, value) VALUES ('report_email', ?)`, [process.env.REPORT_RECEIVER_EMAIL || 'admin@hotel.de']);
    db.run(`INSERT OR IGNORE INTO settings (key, value) VALUES ('report_interval', '30')`); 
    db.run(`INSERT OR IGNORE INTO settings (key, value) VALUES ('time_source', 'internet')`); 
    db.run(`INSERT OR IGNORE INTO settings (key, value) VALUES ('dst_mode', 'auto')`); 
    db.run(`INSERT OR IGNORE INTO settings (key, value) VALUES ('time_offset', '0')`); 
    
    // NEU: SMTP Konfigurationen im DB-Speicher verankern mit Fallback auf .env falls vorhanden
    db.run(`INSERT OR IGNORE INTO settings (key, value) VALUES ('smtp_host', ?)`, [process.env.SMTP_HOST || 'smtp.example.com']);
    db.run(`INSERT OR IGNORE INTO settings (key, value) VALUES ('smtp_port', ?)`, [process.env.SMTP_PORT || '587']);
    db.run(`INSERT OR IGNORE INTO settings (key, value) VALUES ('smtp_user', ?)`, [process.env.SMTP_USER || 'user@example.com']);
    db.run(`INSERT OR IGNORE INTO settings (key, value) VALUES ('smtp_pass', ?)`, [process.env.SMTP_PASS || 'password123']);
    db.run(`INSERT OR IGNORE INTO settings (key, value) VALUES ('smtp_from', ?)`, [process.env.SMTP_FROM || 'housekeeping@hotel.de']);
});

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function getSetting(key, fallback) {
    return new Promise((resolve) => {
        db.get(`SELECT value FROM settings WHERE key = ?`, [key], (err, row) => {
            if (err || !row) resolve(fallback);
            else resolve(row.value);
        });
    });
}

// Erstellt dynamisch einen Transporter basierend auf den aktuellen Datenbank-Werten
async function createDynamicTransporter() {
    const host = await getSetting('smtp_host', 'smtp.example.com');
    const port = parseInt(await getSetting('smtp_port', '587'), 10);
    const user = await getSetting('smtp_user', 'user@example.com');
    const pass = await getSetting('smtp_pass', 'password123');

    return nodemailer.createTransport({
        host, port, secure: port === 465,
        auth: { user, pass },
        tls: { rejectUnauthorized: false }
    });
}

// Generiert das modernisierte, themenbasierte Vektor-Logo für den Bettwäschewechsel
function generateLinenLogoSVG() {
    return `
    <div style="display:inline-block; vertical-align:middle; margin-right:6px;">
        <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#005faf" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:middle;">
            <path d="M2 4v16M2 11h20M22 4v16M2 8h20M10 4v7M14 4v7"/>
            <circle cx="12" cy="16" r="2" fill="#005faf"/>
        </svg>
    </div>`;
}

function parseWallClockToUTC(wallClockStr, tz) {
    const [datePart, timePart] = wallClockStr.split('T');
    const [year, month, day] = datePart.split('-').map(Number);
    const [hour, minute] = timePart.split(':').map(Number);
    
    let date = new Date(Date.UTC(year, month - 1, day, hour, minute));
    
    for (let i = 0; i < 3; i++) {
        const formatter = new Intl.DateTimeFormat('en-US', {
            timeZone: tz, year: 'numeric', month: 'numeric', day: 'numeric',
            hour: 'numeric', minute: 'numeric', second: 'numeric', hour12: false
        });
        const parts = formatter.formatToParts(date);
        const p = {};
        parts.forEach(part => p[part.type] = part.value);
        
        const currentLocalTime = Date.UTC(parseInt(p.year), parseInt(p.month) - 1, parseInt(p.day), parseInt(p.hour), parseInt(p.minute));
        const targetLocalTime = Date.UTC(year, month - 1, day, hour, minute);
        
        const diff = targetLocalTime - currentLocalTime;
        if (diff === 0) break;
        date = new Date(date.getTime() + diff);
    }
    return date.getTime();
}

async function getVirtualNow() {
    const source = await getSetting('time_source', 'internet');
    let baseTime = new Date().getTime();
    
    if (source === 'manual') {
        const offset = parseInt(await getSetting('time_offset', '0'), 10);
        baseTime += offset;
    }
    
    let date = new Date(baseTime);
    const dstMode = await getSetting('dst_mode', 'auto');
    const tz = await getSetting('timezone', 'Europe/Berlin');
    
    if (dstMode !== 'auto') {
        const formatter = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hour12: false });
        const utcFormatter = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', hour: 'numeric', hour12: false });
        
        let tzHour = parseInt(formatter.format(date), 10);
        let utcHour = parseInt(utcFormatter.format(date), 10);
        
        let naturalOffset = tzHour - utcHour;
        if (naturalOffset < -12) naturalOffset += 24;
        if (naturalOffset > 12) naturalOffset -= 24;
        
        if (dstMode === 'summer' && naturalOffset !== 2) {
            date = new Date(date.getTime() + ((2 - naturalOffset) * 3600000));
        } else if (dstMode === 'winter' && naturalOffset !== 1) {
            date = new Date(date.getTime() + ((1 - naturalOffset) * 3600000));
        }
    }
    return date;
}

async function getLocalTimestamp() {
    const tz = await getSetting('timezone', 'Europe/Berlin');
    const virtualNow = await getVirtualNow();
    const f = new Intl.DateTimeFormat('sv-SE', {
        timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit'
    });
    return f.format(virtualNow).replace(',', '');
}

async function isWithinTimeWindow() {
    const tz = await getSetting('timezone', 'Europe/Berlin');
    const virtualNow = await getVirtualNow();
    const formatter = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hour12: false });
    const currentHour = parseInt(formatter.format(virtualNow), 10);
    return currentHour >= 0 && currentHour < 12;
}

function getSessionToken(req) {
    if (!req.headers.cookie) return null;
    const cookies = req.headers.cookie.split(';').reduce((acc, cookie) => {
        const [partsKey, ...partsValue] = cookie.split('=');
        acc[partsKey.trim()] = partsValue.join('=').trim();
        return acc;
    }, {});
    return cookies['session_token'] || null;
}

const authMiddleware = (requiredRole = null) => {
    return (req, res, next) => {
        const token = getSessionToken(req);
        if (!token || !sessions.has(token)) return res.status(401).json({ error: 'Nicht authentifiziert.' });
        const user = sessions.get(token);
        if (requiredRole && user.role !== requiredRole) return res.status(403).json({ error: 'Keine Berechtigung.' });
        req.user = user;
        next();
    };
};

app.get('/api/time-status', async (req, res) => {
    res.json({ withinWindow: await isWithinTimeWindow() });
});

app.post('/api/auth/login', (req, res) => {
    const { username, password } = req.body;
    db.get(`SELECT * FROM users WHERE username = ? AND password = ?`, [username, password], (err, row) => {
        if (err || !row) return res.status(401).json({ error: 'Ungültige Zugangsdaten.' });
        const token = crypto.randomBytes(32).toString('hex');
        sessions.set(token, { username: row.username, role: row.role });
        res.setHeader('Set-Cookie', `session_token=${token}; Path=/; HttpOnly; SameSite=Strict`);
        res.json({ success: true, user: { username: row.username, role: row.role } });
    });
});

app.post('/api/auth/logout', (req, res) => {
    const token = getSessionToken(req);
    if (token) sessions.delete(token);
    res.setHeader('Set-Cookie', 'session_token=; Path=/; HttpOnly; Max-Age=0');
    res.json({ success: true });
});

app.get('/api/auth/me', (req, res) => {
    const token = getSessionToken(req);
    if (!token || !sessions.has(token)) return res.status(401).json({ loggedIn: false });
    res.json({ loggedIn: true, user: sessions.get(token) });
});

app.get('/admin', (req, res) => {
    const token = getSessionToken(req);
    if (!token || !sessions.has(token)) return res.redirect('/login.html');
    res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.get('/admin/rooms-management', authMiddleware('Admin'), (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'rooms.html'));
});

app.post('/api/request', async (req, res) => {
    const { room, comment, linen_change } = req.body;
    if (!room) return res.status(400).json({ error: 'Zimmernummer fehlt.' });
    if (!await isWithinTimeWindow()) return res.status(403).json({ error: 'Außerhalb des Zeitfensters.' });

    const localNow = await getLocalTimestamp();
    db.run(`INSERT INTO requests (room, resort, comment, timestamp, requested_by, linen_change) VALUES (?, 'Hotel', ?, ?, 'Gast', ?)`, 
        [room, comment || '', localNow, linen_change ? 1 : 0], function(err) {
        if (err) return res.status(500).json({ error: 'Datenbankfehler.' });
        res.status(200).json({ success: true });
    });
});

app.get('/api/admin/rooms', authMiddleware(), (req, res) => {
    db.all(`SELECT * FROM rooms ORDER BY room ASC`, [], (err, rows) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json(rows);
    });
});

app.post('/api/admin/rooms', authMiddleware('Admin'), (req, res) => {
    const { room } = req.body;
    db.run(`INSERT OR IGNORE INTO rooms (room, resort) VALUES (?, 'Hotel')`, [room], function(err) {
        if (err) return res.status(500).json({ error: err.message });
        res.json({ success: true });
    });
});

app.delete('/api/admin/rooms/:room', authMiddleware('Admin'), (req, res) => {
    db.run(`DELETE FROM rooms WHERE room = ?`, [req.params.room], function(err) {
        if (err) return res.status(500).json({ error: err.message });
        res.json({ success: true });
    });
});

app.get('/api/admin/requests', authMiddleware(), (req, res) => {
    const { start, end, room } = req.query;
    let query = `SELECT * FROM requests WHERE 1=1`;
    let params = [];
    if (start) { query += ` AND timestamp >= ?`; params.push(`${start} 00:00:00`); }
    if (end) { query += ` AND timestamp <= ?`; params.push(`${end} 23:59:59`); }
    if (room) { query += ` AND room LIKE ?`; params.push(`%${room}%`); }
    query += ` ORDER BY timestamp DESC`;

    db.all(query, params, (err, rows) => {
        if (err) return res.status(500).json({ error: err.message });
        res.json(rows);
    });
});

app.post('/api/admin/requests', authMiddleware(), async (req, res) => {
    const { room, comment, linen_change } = req.body;
    const requested_by = req.user.username; 

    const tz = await getSetting('timezone', 'Europe/Berlin');
    const virtualNowObj = await getVirtualNow();
    const localDate = new Date(virtualNowObj.toLocaleString('en-US', { timeZone: tz }));
    
    const localNow = await getLocalTimestamp();
    const currentReportTime = localDate.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
    const isAfterNoon = (localDate.getHours() >= 12);

    db.run(`INSERT INTO requests (room, resort, comment, timestamp, processed_status, processed_at, requested_by, linen_change) VALUES (?, 'Hotel', ?, ?, ?, ?, ?, ?)`, 
        [room, comment || '', localNow, isAfterNoon ? 1 : 0, isAfterNoon ? `${currentReportTime} (Sofort-Mail)` : null, requested_by, linen_change ? 1 : 0], async function(err) {
        if (err) return res.status(500).json({ error: 'Datenbankfehler.' });

        if (isAfterNoon) {
            const receiver = await getSetting('report_email', 'admin@hotel.de');
            const fromField = await getSetting('smtp_from', 'housekeeping@hotel.de');
            
            // Modernisiertes Material-3 Mail-Layout für Sofort-Alarme
            const linenBadge = linen_change ? `<span style="background-color:#d2e4ff; color:#001d36; padding: 4px 10px; border-radius: 8px; font-size: 11px; font-weight: bold; display: inline-flex; align-items: center;">${generateLinenLogoSVG()} WECHSEL ERFORDERLICH</span>` : `<span style="color:#43474e; font-size:12px;">Nein</span>`;
            
            const alertHtml = `
            <div style="font-family:'Roboto',Arial,sans-serif; max-width:600px; background-color:#f8f9ff; border:1px solid #e1e2ec; padding:24px; border-radius:28px; color:#1a1c1e;">
                <div style="background-color:#ffdad9; padding:16px 20px; border-radius:20px; margin-bottom:20px;">
                    <h2 style="color:#ba1a1a; margin:0; font-size:18px; display:flex; align-items:center; gap:8px;">🚨 SOFORT-ALARM: Nachbuchung</h2>
                    <p style="margin:4px 0 0 0; font-size:13px; color:#410002;">Mitarbeiter <b>${requested_by}</b> hat eine manuelle Buchung nach dem regulären 12-Uhr-Zeitfenster durchgeführt.</p>
                </div>
                <table border="0" cellpadding="10" cellspacing="0" style="width:100%; font-size:14px; background:white; border-radius:16px; border:1px solid #e1e2ec; overflow:hidden;">
                    <tr style="background-color:#f0f4f9; color:#43474e; text-align:left; font-weight:bold; font-size:12px; text-transform:uppercase;">
                        <th>Zimmer</th>
                        <th>Bettwäsche</th>
                        <th>Sonderwunsch / Kommentar</th>
                    </tr>
                    <tr>
                        <td style="font-size:16px; font-weight:bold; color:#005faf; border-bottom:1px solid #e1e2ec;">Zimmer ${room}</td>
                        <td style="border-bottom:1px solid #e1e2ec;">${linenBadge}</td>
                        <td style="color:#43474e; border-bottom:1px solid #e1e2ec;">${comment || '<span style="color:#9ca3af; italic">-</span>'}</td>
                    </tr>
                </table>
                <p style="font-size:11px; color:#74777f; margin-top:20px; text-align:center;">Echtzeit-Systembenachrichtigung um ${currentReportTime} Uhr generiert.</p>
            </div>`;

            try {
                const transporter = await createDynamicTransporter();
                await transporter.sendMail({ from: fromField, to: receiver, subject: `🚨 Nachbuchung Zimmer ${room} (Ersteller: ${requested_by})`, html: alertHtml });
            } catch (mailErr) {
                console.error("Sofort-Mail Fehler:", mailErr);
            }
        }
        res.json({ success: true });
    });
});

app.get('/api/admin/export', authMiddleware(), (req, res) => {
    const { start, end, room } = req.query;
    let query = `SELECT timestamp, room, requested_by, linen_change, comment, processed_status FROM requests WHERE 1=1` ;
    let params = [];
    if (start) { query += ` AND timestamp >= ?`; params.push(`${start} 00:00:00`); }
    if (end) { query += ` AND timestamp <= ?`; params.push(`${end} 23:59:59`); }
    if (room) { query += ` AND room LIKE ?`; params.push(`%${room}%`); }
    query += ` ORDER BY timestamp ASC`;

    db.all(query, params, (err, rows) => {
        if (err) return res.status(500).send('Fehler.');
        let csv = 'Zeitstempel,Zimmer,Erstellt Von,Bettwaeschewechsel,Kommentar,Status\n';
        rows.forEach(row => { csv += `"${row.timestamp}","${row.room}","${row.requested_by}","${row.linen_change === 1 ? 'JA':'NEIN'}","${row.comment || ''}",${row.processed_status}\n`; });
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename=export_${Date.now()}.csv`);
        res.send(csv);
    });
});

// --- EXKLUSIVE ADMIN EINSTELLUNGEN ENDPUNKTE ---
app.get('/api/admin/settings', authMiddleware('Admin'), async (req, res) => {
    const timezone = await getSetting('timezone', 'Europe/Berlin');
    const report_email = await getSetting('report_email', 'admin@hotel.de');
    const report_interval = await getSetting('report_interval', '30');
    const time_source = await getSetting('time_source', 'internet');
    const dst_mode = await getSetting('dst_mode', 'auto');
    const current_local = await getLocalTimestamp();
    
    // NEU: SMTP Parameter für die UI-Befüllung auslesen
    const smtp_host = await getSetting('smtp_host', 'smtp.example.com');
    const smtp_port = await getSetting('smtp_port', '587');
    const smtp_user = await getSetting('smtp_user', 'user@example.com');
    const smtp_pass = await getSetting('smtp_pass', 'password123');
    const smtp_from = await getSetting('smtp_from', 'housekeeping@hotel.de');

    res.json({ 
        timezone, report_email, report_interval, time_source, dst_mode, server_time: current_local,
        smtp_host, smtp_port, smtp_user, smtp_pass, smtp_from
    });
});

app.post('/api/admin/settings', authMiddleware('Admin'), async (req, res) => {
    const { 
        timezone, report_email, report_interval, time_source, dst_mode, manual_datetime,
        smtp_host, smtp_port, smtp_user, smtp_pass, smtp_from
    } = req.body;
    
    db.serialize(() => {
        db.run(`INSERT OR REPLACE INTO settings (key, value) VALUES ('timezone', ?)`, [timezone]);
        db.run(`INSERT OR REPLACE INTO settings (key, value) VALUES ('report_email', ?)`, [report_email]);
        db.run(`INSERT OR REPLACE INTO settings (key, value) VALUES ('report_interval', ?)`, [report_interval]);
        db.run(`INSERT OR REPLACE INTO settings (key, value) VALUES ('time_source', ?)`, [time_source]);
        db.run(`INSERT OR REPLACE INTO settings (key, value) VALUES ('dst_mode', ?)`, [dst_mode]);
        
        // NEU: Speichern der SMTP UI-Felder in der relationalen DB
        db.run(`INSERT OR REPLACE INTO settings (key, value) VALUES ('smtp_host', ?)`, [smtp_host]);
        db.run(`INSERT OR REPLACE INTO settings (key, value) VALUES ('smtp_port', ?)`, [smtp_port]);
        db.run(`INSERT OR REPLACE INTO settings (key, value) VALUES ('smtp_user', ?)`, [smtp_user]);
        db.run(`INSERT OR REPLACE INTO settings (key, value) VALUES ('smtp_pass', ?)`, [smtp_pass]);
        db.run(`INSERT OR REPLACE INTO settings (key, value) VALUES ('smtp_from', ?)`, [smtp_from]);
        
        if (time_source === 'manual' && manual_datetime) {
            const absoluteTargetTime = parseWallClockToUTC(manual_datetime, timezone);
            const realTime = new Date().getTime();
            const offset = absoluteTargetTime - realTime;
            db.run(`INSERT OR REPLACE INTO settings (key, value) VALUES ('time_offset', ?)`, [offset.toString()]);
        } else if (time_source === 'internet') {
            db.run(`INSERT OR REPLACE INTO settings (key, value) VALUES ('time_offset', '0')`);
        }

        db.run(`SELECT 1`, [], () => {
            startReportCron();
            res.json({ success: true });
        });
    });
});

app.get('/api/admin/users', authMiddleware('Admin'), (req, res) => {
    db.all(`SELECT username, role FROM users ORDER BY username ASC`, [], (err, rows) => {
        res.json(rows || []);
    });
});

app.post('/api/admin/users', authMiddleware('Admin'), (req, res) => {
    const { username, password, role } = req.body;
    db.run(`INSERT OR REPLACE INTO users (username, password, role) VALUES (?, ?, ?)`, [username, password, role], (err) => {
        if (err) return res.status(500).json({ error: 'Fehler.' });
        res.json({ success: true });
    });
});

app.delete('/api/admin/users/:username', authMiddleware('Admin'), (req, res) => {
    if (req.params.username === 'admin' || req.params.username === req.user.username) {
        return res.status(400).json({ error: 'Aktion unzulässig.' });
    }
    db.run(`DELETE FROM users WHERE username = ?`, [req.params.username], () => res.json({ success: true }));
});

app.post('/api/admin/system/restart', authMiddleware('Admin'), (req, res) => {
    res.json({ success: true });
    setTimeout(() => process.exit(0), 1000); 
});

app.post('/api/admin/system/reset-requests', authMiddleware('Admin'), (req, res) => {
    db.run(`DELETE FROM requests`, () => res.json({ success: true }));
});

app.post('/api/admin/system/reset-rooms', authMiddleware('Admin'), (req, res) => {
    db.run(`DELETE FROM rooms`, () => res.json({ success: true }));
});

// --- CRON REPORT INTERVALL LOGIK ---
let reportCronTask = null;

async function startReportCron() {
    if (reportCronTask) reportCronTask.stop();

    const intervalMinutes = await getSetting('report_interval', '30');
    let cronPattern = `*/30 * * * *`; 
    if (intervalMinutes === '15') cronPattern = `*/15 * * * *`;
    if (intervalMinutes === '60') cronPattern = `0 * * * *`;
    if (intervalMinutes === '720') cronPattern = `0 */12 * * *`;

    reportCronTask = cron.schedule(cronPattern, async () => {
        const tz = await getSetting('timezone', 'Europe/Berlin');
        const virtualNow = await getVirtualNow();
        const localDateStr = virtualNow.toLocaleDateString('sv-SE', { timeZone: tz });
        const currentReportTime = virtualNow.toLocaleTimeString('de-DE', { timeZone: tz, hour: '2-digit', minute: '2-digit' });

        db.all(`SELECT * FROM requests WHERE timestamp >= ? ORDER BY timestamp DESC`, [`${localDateStr} 00:00:00`], async (err, rows) => {
            if (err || !rows || rows.length === 0) return;
            const newRequests = rows.filter(row => row.processed_status === 0);
            if (newRequests.length === 0) return;

            // Hochmodernes Intervall-Report Theme basierend auf Material-3 Designparametern
            let htmlTable = `
            <div style="font-family:'Roboto',Arial,sans-serif; max-width:750px; background-color:#f8f9ff; padding:24px; border-radius:28px; color:#1a1c1e; border:1px solid #e1e2ec;">
                <div style="margin-bottom:20px; border-bottom:2px solid #e1e2ec; padding-bottom:12px;">
                    <h2 style="color:#005faf; margin:0; font-size:22px; tracking-tight: -0.5px;">Housekeeping Intervall-Report</h2>
                    <p style="margin:4px 0 0 0; font-size:12px; color:#43474e;">Es liegen <b>${newRequests.length} neue Anforderungen</b> vor. Aktualisierungsstand: ${currentReportTime} Uhr.</p>
                </div>
                <table border="0" cellpadding="12" cellspacing="0" style="width:100%; font-size:13px; background-color:white; border-radius:20px; border:1px solid #e1e2ec; border-collapse:separate; overflow:hidden;">
                    <thead>
                        <tr style="background-color:#f0f4f9; color:#43474e; text-align:left; font-weight:bold; font-size:11px; text-transform:uppercase; letter-spacing:0.5px;">
                            <th style="padding:14px 12px;">Zeit</th>
                            <th style="padding:14px 12px;">Zimmer</th>
                            <th style="padding:14px 12px;">Typ/Ersteller</th>
                            <th style="padding:14px 12px;">Bettwäsche</th>
                            <th style="padding:14px 12px;">Sonderwunsch / Kommentar</th>
                        </tr>
                    </thead>
                    <tbody>`;

            rows.forEach(row => {
                const requestTime = row.timestamp.split(' ')[1].substring(0, 5);
                const isUnprocessed = row.processed_status === 0;
                
                // Dynamische Modernisierung des Wäschewechsel-Logos im Zeilenkontext
                const linenCell = row.linen_change === 1 
                    ? `<div style="background-color:#d2e4ff; color:#001d36; padding:4px 8px; border-radius:8px; font-weight:bold; font-size:11px; display:inline-block; border:1px solid #a8c7fa;">${generateLinenLogoSVG()} JA</div>`
                    : `<span style="color:#74777f;">Nein</span>`;

                const creatorBadge = row.requested_by === 'Gast'
                    ? `<span style="background-color:#e8e0ff; color:#1d0061; padding:2px 8px; border-radius:6px; font-size:11px; font-weight:500;">Gast</span>`
                    : `<span style="background-color:#dfefe3; color:#116629; padding:2px 8px; border-radius:6px; font-size:11px; font-weight:500;">${row.requested_by}</span>`;

                htmlTable += `
                <tr style="${isUnprocessed ? 'font-weight:600; background-color:#ffffff;' : 'color:#74777f; background-color:#f8f9ff;'} border-bottom:1px solid #e1e2ec;">
                    <td style="border-bottom:1px solid #e1e2ec; color:#535f70;">${requestTime} Uhr</td>
                    <td style="border-bottom:1px solid #e1e2ec; font-size:14px; color:#1a1c1e;"><b>Zimmer ${row.room}</b></td>
                    <td style="border-bottom:1px solid #e1e2ec;">${creatorBadge}</td>
                    <td style="border-bottom:1px solid #e1e2ec;">${linenCell}</td>
                    <td style="border-bottom:1px solid #e1e2ec; color:#43474e;">${row.comment || '<span style="color:#c4c6d0; font-weight:normal;">- keine -</span>'}</td>
                </tr>`;
            });
            
            htmlTable += `</tbody></table></div>`;

            try {
                const receiver = await getSetting('report_email', 'admin@hotel.de');
                const fromField = await getSetting('smtp_from', 'housekeeping@hotel.de');
                const transporter = await createDynamicTransporter();
                
                await transporter.sendMail({ from: fromField, to: receiver, subject: `Housekeeping Update: ${newRequests.length} offene Anforderung(en)`, html: htmlTable });
                
                const idsToUpdate = newRequests.map(r => r.id);
                const placeholders = idsToUpdate.map(() => '?').join(',');
                db.run(`UPDATE requests SET processed_status = 1, processed_at = ? WHERE id IN (${placeholders})`, [currentReportTime, ...idsToUpdate]);
            } catch (cronMailErr) {
                console.error("Cron Mail Sende-Fehler:", cronMailErr);
            }
        });
    });
}

startReportCron();
app.listen(PORT, () => console.log(`Server läuft auf Port ${PORT}`));
