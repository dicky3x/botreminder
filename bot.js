// Pastikan zona waktu WIB sebelum ada operasi Date apa pun.
// (Disarankan juga set env TZ=Asia/Jakarta di platform / Dockerfile.)
process.env.TZ = process.env.TZ || 'Asia/Jakarta';

const fs = require('fs');
const path = require('path');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} = require('@whiskeysockets/baileys');
const express = require('express');
const cron = require('node-cron');
const qrcodeTerminal = require('qrcode-terminal');
const QRCode = require('qrcode');
const pino = require('pino');

// ==========================================
// CONFIGURATION & CONSTANTS
// ==========================================
const TEST_MODE = process.env.TEST_MODE === 'true'; // true = reminder pulang 2 menit setelah jam masuk dicatat

// Data pribadi dipindah ke environment variable (jangan di-commit ke repo)
const TARGET_PHONE = process.env.TARGET_PHONE;           // contoh: 628xxxxxxxxxx
const TARGET_LID = process.env.TARGET_LID || '';         // contoh: 1234567890@lid (balas "lid" ke bot untuk melihatnya)
const PICKUP_MESSAGE = process.env.PICKUP_MESSAGE || 'Pengingat jemput hari ini!!!';
const PICKUP_CRON = process.env.PICKUP_CRON || '40 16 * * *'; // default sama seperti sebelumnya (tiap hari)

if (!TARGET_PHONE) {
  console.error('[CONFIG] Environment variable TARGET_PHONE wajib diisi (format 628xxxxxxxxxx).');
  process.exit(1);
}

const TARGET_JID_PHONE = `${TARGET_PHONE}@s.whatsapp.net`;
// Tujuan pengiriman: pakai LID bila ada, kalau tidak pakai JID nomor telepon
const SEND_JID = TARGET_LID || TARGET_JID_PHONE;

const PORT = process.env.PORT || 3000;
const PUBLIC_URL = process.env.PUBLIC_URL || '';

// Folder sesi WhatsApp & state reminder. Arahkan AUTH_DIR ke volume persisten
// supaya tidak perlu scan QR ulang setiap restart/redeploy.
const AUTH_DIR = process.env.AUTH_DIR || path.join(__dirname, 'auth');
const STATE_FILE = path.join(AUTH_DIR, 'reminder-state.json');
fs.mkdirSync(AUTH_DIR, { recursive: true });

// State Global
let currentQR = null;
let isConnected = false;
let clockInTime = null;
let scheduledReminderTimer = null;
let sock = null;
let stateRestored = false;

// ==========================================
// STATE PERSISTENCE (agar reminder pulang tidak hilang saat restart)
// ==========================================
function saveReminderState(state) {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(state));
  } catch (err) {
    console.error('[STATE] Gagal menyimpan state:', err.message);
  }
}

function loadReminderState() {
  try {
    if (!fs.existsSync(STATE_FILE)) return null;
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch (err) {
    console.error('[STATE] Gagal membaca state:', err.message);
    return null;
  }
}

function clearReminderState() {
  try {
    if (fs.existsSync(STATE_FILE)) fs.unlinkSync(STATE_FILE);
  } catch (err) {
    console.error('[STATE] Gagal menghapus state:', err.message);
  }
}

// ==========================================
// EXPRESS KEEP-ALIVE & QR WEB SERVER
// ==========================================
const app = express();

app.get('/', (req, res) => {
  if (isConnected) {
    res.status(200).send('Bot OK - WhatsApp Terhubung & Aktif ✅');
  } else if (currentQR) {
    res.status(200).send(`
      <div style="font-family: sans-serif; text-align: center; padding-top: 50px;">
        <h2>Bot Belum Terhubung!</h2>
        <p>Silakan lakukan scan QR Code di link berikut:</p>
        <a href="/qr" style="display: inline-block; padding: 10px 20px; background: #25D366; color: white; border-radius: 5px; text-decoration: none; font-weight: bold;">Buka Scan QR Code</a>
      </div>
    `);
  } else {
    res.status(200).send('Bot OK - Sedang menyiapkan QR Code...');
  }
});

app.get('/qr', async (req, res) => {
  if (isConnected) {
    return res.send(`
      <div style="font-family: sans-serif; text-align: center; padding-top: 50px;">
        <h1 style="color: #25D366;">✅ WhatsApp Sudah Terhubung!</h1>
        <p>Anda tidak perlu melakukan scan QR code lagi.</p>
      </div>
    `);
  }

  if (!currentQR) {
    return res.send(`
      <div style="font-family: sans-serif; text-align: center; padding-top: 50px;">
        <h2>Sedang Membuat QR Code...</h2>
        <p>Halaman ini akan otomatis me-refresh dalam 5 detik.</p>
        <script>setTimeout(() => location.reload(), 5000);</script>
      </div>
    `);
  }

  try {
    const qrImageUrl = await QRCode.toDataURL(currentQR);
    res.send(`
      <!DOCTYPE html>
      <html>
        <head>
          <title>Scan WA Bot QR Code</title>
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <meta http-equiv="refresh" content="15">
          <style>
            body {
              font-family: Arial, sans-serif;
              display: flex;
              flex-direction: column;
              align-items: center;
              justify-content: center;
              min-height: 100vh;
              margin: 0;
              background-color: #f0f2f5;
            }
            .card {
              background: white;
              padding: 30px;
              border-radius: 12px;
              box-shadow: 0 4px 12px rgba(0,0,0,0.1);
              text-align: center;
              max-width: 90%;
            }
            img { width: 280px; height: 280px; margin: 20px 0; }
            .info { color: #666; font-size: 14px; }
          </style>
        </head>
        <body>
          <div class="card">
            <h2>Scan QR Code WhatsApp</h2>
            <p>Buka WhatsApp > Tautan Perangkat > Tautkan Perangkat</p>
            <img src="${qrImageUrl}" alt="WhatsApp QR Code" />
            <p class="info">Halaman me-refresh otomatis setiap 15 detik jika QR diperbarui.</p>
          </div>
        </body>
      </html>
    `);
  } catch (err) {
    res.status(500).send('Gagal membuat gambar QR Code: ' + err.message);
  }
});

app.listen(PORT, () => {
  console.log(`[EXPRESS] Keep-alive & QR web server running on port ${PORT}`);
});

// ==========================================
// HELPER FUNCTIONS
// ==========================================
async function safeSendMessage(jid, content) {
  if (!sock) {
    console.error('[WA] Cannot send message: Socket is not initialized.');
    return;
  }
  try {
    const result = await sock.sendMessage(jid, content);
    console.log(`[WA] Message sent successfully to ${jid}`);
    return result;
  } catch (error) {
    console.error(`[WA ERROR] Failed to send message to ${jid}:`, error);
  }
}

function calculateClockOut(timeStr) {
  const [hours, minutes] = timeStr.split(':').map(Number);
  const clockInDate = new Date();
  clockInDate.setHours(hours, minutes, 0, 0);

  const clockOutDate = new Date(clockInDate.getTime() + (9.5 * 60 * 60 * 1000));

  const outHours = String(clockOutDate.getHours()).padStart(2, '0');
  const outMinutes = String(clockOutDate.getMinutes()).padStart(2, '0');

  return {
    clockOutStr: `${outHours}:${outMinutes}`,
    targetTimestamp: clockOutDate.getTime()
  };
}

async function sendReturnReminder(inStr, outStr, late = false) {
  const suffix = late ? ' (terlambat karena bot sempat mati)' : '';
  const message = `🔔 Waktunya Pulang! Masuk jam ${inStr}, pulang jam ${outStr}${suffix}`;
  await safeSendMessage(SEND_JID, { text: message });

  clockInTime = null;
  scheduledReminderTimer = null;
  clearReminderState();
}

function scheduleReturnReminder(inStr, outStr, targetTimestamp) {
  if (scheduledReminderTimer) {
    clearTimeout(scheduledReminderTimer);
    scheduledReminderTimer = null;
  }

  let delayMs;
  let effectiveTarget = targetTimestamp;

  if (TEST_MODE) {
    delayMs = 2 * 60 * 1000;
    effectiveTarget = Date.now() + delayMs;
    console.log('[TEST MODE] Reminder dijadwalkan dalam 2 menit.');
  } else {
    delayMs = targetTimestamp - Date.now();
  }

  if (delayMs <= 0) {
    console.log('[WA] Waktu clock-out sudah lewat untuk hari ini.');
    clearReminderState();
    return;
  }

  console.log(`[SCHEDULE] Reminder pulang dijadwalkan dalam ${(delayMs / 1000 / 60).toFixed(1)} menit.`);

  // Simpan agar bertahan jika bot restart
  saveReminderState({ clockInStr: inStr, clockOutStr: outStr, targetTimestamp: effectiveTarget });

  scheduledReminderTimer = setTimeout(() => sendReturnReminder(inStr, outStr), delayMs);
}

// Pulihkan reminder yang tertunda setelah bot restart (dipanggil sekali setelah terhubung)
async function restoreReminderIfAny() {
  if (stateRestored) return;
  stateRestored = true;

  const saved = loadReminderState();
  if (!saved || !saved.targetTimestamp) return;

  const diff = saved.targetTimestamp - Date.now();
  const TWO_HOURS = 2 * 60 * 60 * 1000;

  if (diff > 0) {
    console.log('[STATE] Memulihkan reminder pulang yang tertunda.');
    clockInTime = saved.clockInStr;
    scheduleReturnReminder(saved.clockInStr, saved.clockOutStr, saved.targetTimestamp);
  } else if (-diff < TWO_HOURS) {
    console.log('[STATE] Reminder terlewat saat bot mati, kirim sekarang.');
    await sendReturnReminder(saved.clockInStr, saved.clockOutStr, true);
  } else {
    console.log('[STATE] State reminder kedaluwarsa, dihapus.');
    clearReminderState();
  }
}

// ==========================================
// MAIN BOT CONNECTION
// ==========================================
async function startBot() {
  console.log('[WA] Starting WhatsApp Bot...');

  const { state, saveCreds } = await useMultiFileAuthState(path.join(AUTH_DIR, 'session'));
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: false,
    syncFullHistory: false,
    markOnlineOnConnect: true,
    fireInitQueries: false,
    browser: ['Chrome', 'Chrome', '120']
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      currentQR = qr;
      console.log('\n[QR] QR Code Baru Tersedia!');
      if (PUBLIC_URL) {
        console.log(`👉 Buka di browser: ${PUBLIC_URL.replace(/\/$/, '')}/qr\n`);
      } else {
        console.log(`👉 Buka path /qr pada URL aplikasi Anda (port ${PORT}).\n`);
      }
      qrcodeTerminal.generate(qr, { small: true });
    }

    if (connection === 'close') {
      isConnected = false;
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

      console.log(`[WA] Connection closed. Reason code: ${statusCode}. Reconnecting in 3s: ${shouldReconnect}`);

      if (shouldReconnect) {
        setTimeout(startBot, 3000);
      } else {
        console.log('[WA] Connection logged out. Hapus folder sesi lalu restart untuk scan QR ulang.');
      }
    } else if (connection === 'open') {
      isConnected = true;
      currentQR = null;
      console.log('[WA] WhatsApp Connection Successfully Opened! 🎉');
      setupCronJobs();
      restoreReminderIfAny();
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      if (!msg.message || msg.key.fromMe) continue;

      const remoteJid = msg.key.remoteJid;
      const text = (
        msg.message.conversation ||
        msg.message.extendedTextMessage?.text ||
        ''
      ).trim();

      console.log(`\n[PESAN MASUK] From JID: ${remoteJid} | Text: "${text}"`);

      if (text.toLowerCase() === 'ping' || text.toLowerCase() === 'lid') {
        await safeSendMessage(remoteJid, {
          text: `🤖 Bot Online!\nJID/LID Anda adalah: *${remoteJid}*`
        });
        continue;
      }

      const isTargetUser = (TARGET_LID && remoteJid === TARGET_LID) ||
                           (remoteJid === TARGET_JID_PHONE) ||
                           remoteJid.includes(TARGET_PHONE);

      if (!isTargetUser) {
        console.log('[IGNORE] Pesan diabaikan karena bukan dari nomor target.');
        continue;
      }

      const timeRegex = /^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$/;
      if (timeRegex.test(text)) {
        const [h, m] = text.split(':');
        clockInTime = `${h.padStart(2, '0')}:${m}`;

        const { clockOutStr, targetTimestamp } = calculateClockOut(clockInTime);

        const replyText = `Sip! Masuk ${clockInTime} dicatat ✅ Pulang jam ${clockOutStr}`;
        await safeSendMessage(remoteJid, { text: replyText });

        scheduleReturnReminder(clockInTime, clockOutStr, targetTimestamp);
      }
    }
  });
}

// ==========================================
// CRON JOBS SETUP
// ==========================================
let cronInitialized = false;

function setupCronJobs() {
  if (cronInitialized) return;
  cronInitialized = true;

  console.log('[CRON] Initializing Scheduled Jobs...');

  cron.schedule('10 8 * * 1-5', async () => {
    console.log('[CRON] Running 08:10 Morning Clock-in Query...');
    await safeSendMessage(SEND_JID, { text: 'Selamat pagi. Jam berapa clock in hari ini?' });
  }, { timezone: 'Asia/Jakarta' });

  cron.schedule(PICKUP_CRON, async () => {
    console.log('[CRON] Running Pickup Reminder...');
    await safeSendMessage(SEND_JID, { text: PICKUP_MESSAGE });
  }, { timezone: 'Asia/Jakarta' });
}

startBot();
