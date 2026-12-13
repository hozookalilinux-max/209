// package.json dependencies:
// npm install express @whiskeysockets/baileys pino qrcode-terminal
// optional for calls: npm install baileys-voip node-datachannel
// optional for cloudflared: download from github releases

const express = require('express');
const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, Browsers } = require('@whiskeysockets/baileys');
const pino = require('pino');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const PORT = process.env.PORT || 3000;
const AUTH_DIR = './auth_info_baileys';

let sock = null;
let connectionState = 'disconnected';
let pairingCode = null;
let pairingStatus = null; // null | 'requesting' | 'sent' | 'error'
let pairingError = null;
let publicUrl = null;
let messageStore = {};
let contactsCache = {};
let cfProcess = null;

// ============ CLOUDFLARE TUNNEL ============
function startCloudflareTunnel() {
    if (cfProcess) return cfProcess;
    cfProcess = spawn('cloudflared', ['tunnel', '--url', `http://localhost:${PORT}`, '--no-autoupdate'], {
        stdio: ['ignore', 'pipe', 'pipe']
    });

    const handleOut = (data) => {
        const text = data.toString();
        const match = text.match(/https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/);
        if (match && !publicUrl) {
            publicUrl = match[0];
            console.log(`[CF] Public URL: ${publicUrl}`);
        }
    };

    cfProcess.stdout.on('data', handleOut);
    cfProcess.stderr.on('data', handleOut);
    cfProcess.on('close', () => { publicUrl = null; cfProcess = null; });
    return cfProcess;
}

// ============ BAILEYS CONNECTION ============
async function connectToWhatsApp(phoneNumber = null, customPairCode = null) {
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

    sock = makeWASocket({
        auth: state,
        printQRInTerminal: false,
        logger: pino({ level: 'silent' }),
        browser: Browsers.ubuntu('Chrome'),
        markOnlineOnConnect: false,
        generateHighQualityLinkPreview: true,
        syncFullHistory: false,
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            connectionState = 'qr_ready';
            console.log('[QR] QR received');
        }

        if (connection === 'open') {
            connectionState = 'connected';
            pairingStatus = null;
            pairingCode = null;
            console.log('[WA] Connected successfully');
        }

        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
            connectionState = 'disconnected';
            console.log(`[WA] Disconnected. Reconnect: ${shouldReconnect}`);
            if (shouldReconnect && !pairingCode) {
                setTimeout(() => connectToWhatsApp(), 3000);
            }
        }
    });

    // ===== MESSAGE EVENTS =====
    sock.ev.on('messages.upsert', ({ messages, type }) => {
        if (type !== 'notify') return;
        for (const msg of messages) {
            const jid = msg.key.remoteJid;
            if (!jid || jid === 'status@broadcast') continue;
            if (!messageStore[jid]) messageStore[jid] = [];
            messageStore[jid].push({
                id: msg.key.id,
                from: msg.key.fromMe ? 'me' : (msg.pushName || jid.split('@')[0]),
                fromJid: msg.key.participant || jid,
                text: msg.message?.conversation ||
                      msg.message?.extendedTextMessage?.text ||
                      msg.message?.imageMessage?.caption ||
                      msg.message?.videoMessage?.caption ||
                      '[media]',
                timestamp: msg.messageTimestamp,
                key: msg.key,
                isGroup: jid.endsWith('@g.us'),
                msgObject: msg
            });
            if (messageStore[jid].length > 200) messageStore[jid].shift();
        }
    });

    // ===== CALL EVENTS =====
    try {
        const { createCallManager } = require('baileys-voip');
        const calls = createCallManager(sock);
        calls.on('incoming', async (offer) => {
            console.log(`[CALL] Incoming from ${offer.from}, video: ${offer.isVideo}`);
            await offer.reject();
        });
    } catch (e) {
        console.log('[CALL] baileys-voip not installed');
    }

    // ===== PAIRING CODE — this is what sends the WA notification =====
    if (phoneNumber && !state.creds.registered) {
        // Wait for socket to be ready to request pairing
        await new Promise(resolve => setTimeout(resolve, 2000));
        try {
            pairingStatus = 'requesting';
            const code = customPairCode
                ? await sock.requestPairingCode(phoneNumber, customPairCode)
                : await sock.requestPairingCode(phoneNumber);
            pairingCode = code;
            pairingStatus = 'sent';
            console.log(`[PAIRING] Code: ${code} — notification sent to WA ${phoneNumber}`);
        } catch (e) {
            pairingStatus = 'error';
            pairingError = e.message;
            console.error('[PAIRING] Error:', e.message);
        }
    }

    return sock;
}

// ============ API ENDPOINTS ============

// --- CONNECT with phone + pairing code ---
app.post('/api/connect', async (req, res) => {
    const { phone, customCode } = req.body;
    if (!phone) return res.status(400).json({ error: 'phone required (62...)' });

    const normalized = phone.replace(/\D/g, '');
    if (!normalized.startsWith('62')) {
        return res.status(400).json({ error: 'use 62 country code' });
    }

    connectionState = 'connecting';
    pairingCode = null;
    pairingStatus = 'requesting';
    pairingError = null;

    try {
        if (sock) {
            try { sock.end(undefined); } catch (e) {}
        }
        // Fire and don't await fully — pairing code will arrive async
        connectToWhatsApp(normalized, customCode || null).catch(e => {
            pairingStatus = 'error';
            pairingError = e.message;
        });
        res.json({ status: 'requesting', message: 'Menunggu kode pairing...' });
    } catch (e) {
        pairingStatus = 'error';
        pairingError = e.message;
        res.status(500).json({ error: e.message });
    }
});

// --- POLL STATE ---
app.get('/api/state', (req, res) => {
    res.json({
        state: connectionState,
        pairingCode: pairingCode,
        pairingStatus: pairingStatus,
        pairingError: pairingError,
        publicUrl: publicUrl,
        me: sock?.user || null
    });
});

// --- CANCEL pairing ---
app.post('/api/cancel-pairing', (req, res) => {
    pairingCode = null;
    pairingStatus = null;
    pairingError = null;
    connectionState = 'disconnected';
    try { if (sock) sock.end(undefined); } catch (e) {}
    res.json({ status: 'cancelled' });
});

// --- LIST CHATS ---
app.get('/api/chats', (req, res) => {
    const chats = Object.keys(messageStore).map(jid => {
        const msgs = messageStore[jid];
        const last = msgs[msgs.length - 1];
        return {
            jid,
            name: last?.from || jid.split('@')[0],
            lastMessage: last?.text || '',
            lastTime: last?.timestamp,
            isGroup: jid.endsWith('@g.us')
        };
    });
    res.json(chats);
});

app.get('/api/messages/:jid', (req, res) => {
    const jid = decodeURIComponent(req.params.jid);
    res.json(messageStore[jid] || []);
});

app.post('/api/send', async (req, res) => {
    const { jid, text } = req.body;
    if (!sock || !jid || !text) return res.status(400).json({ error: 'missing params' });
    try {
        const sent = await sock.sendMessage(jid, { text });
        res.json({ status: 'sent', key: sent.key });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/delete-message', async (req, res) => {
    const { jid, messageKey } = req.body;
    if (!sock) return res.status(400).json({ error: 'not connected' });
    try {
        await sock.sendMessage(jid, { delete: messageKey });
        res.json({ status: 'deleted' });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/hide-message', async (req, res) => {
    const { jid, messageId, fromMe, timestamp } = req.body;
    if (!sock) return res.status(400).json({ error: 'not connected' });
    try {
        await sock.chatModify({
            clear: {
                messages: [{ id: messageId, fromMe: fromMe || false, timestamp: String(timestamp) }]
            }
        }, jid);
        if (messageStore[jid]) {
            messageStore[jid] = messageStore[jid].filter(m => m.id !== messageId);
        }
        res.json({ status: 'hidden' });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/block', async (req, res) => {
    const { jid, action } = req.body;
    if (!sock) return res.status(400).json({ error: 'not connected' });
    try {
        await sock.updateBlockStatus(jid, action || 'block');
        res.json({ status: action || 'block' });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/blocklist', async (req, res) => {
    if (!sock) return res.status(400).json({ error: 'not connected' });
    try {
        const list = await sock.fetchBlocklist();
        res.json(list);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/report', async (req, res) => {
    const { jid } = req.body;
    if (!sock) return res.status(400).json({ error: 'not connected' });
    try {
        if (typeof sock.reportSpam === 'function') {
            const result = await sock.reportSpam(jid);
            return res.json({ status: 'reported', result });
        }
        res.json({ status: 'attempted', note: 'use @aldy11/baileys for reportSpam' });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/profile-pic/:jid', async (req, res) => {
    const jid = decodeURIComponent(req.params.jid);
    if (!sock) return res.status(400).json({ error: 'not connected' });
    try {
        const url = await sock.profilePictureUrl(jid, 'image');
        res.json({ url });
    } catch (e) {
        res.json({ url: null, error: e.message });
    }
});

app.post('/api/group/create', async (req, res) => {
    const { subject, participants } = req.body;
    if (!sock) return res.status(400).json({ error: 'not connected' });
    try {
        const jids = participants.map(p => p.includes('@') ? p : `${p}@s.whatsapp.net`);
        const group = await sock.groupCreate(subject, jids);
        res.json({ status: 'created', gid: group.gid, id: group.id });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/group/leave', async (req, res) => {
    const { jid } = req.body;
    if (!sock) return res.status(400).json({ error: 'not connected' });
    try {
        await sock.groupLeave(jid);
        res.json({ status: 'left' });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/group/meta/:jid', async (req, res) => {
    const jid = decodeURIComponent(req.params.jid);
    if (!sock) return res.status(400).json({ error: 'not connected' });
    try {
        const meta = await sock.groupMetadata(jid);
        res.json(meta);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/group/participants', async (req, res) => {
    const { jid, participants, action } = req.body;
    if (!sock) return res.status(400).json({ error: 'not connected' });
    try {
        const result = await sock.groupParticipantsUpdate(jid, participants, action);
        res.json(result);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/call', async (req, res) => {
    const { jid, video } = req.body;
    if (!sock) return res.status(400).json({ error: 'not connected' });
    try {
        const { createCallManager } = require('baileys-voip');
        const calls = createCallManager(sock);
        const call = await calls.place(jid, { video: !!video });
        res.json({ status: 'calling', callId: call.id, state: call.status });
    } catch (e) {
        res.status(500).json({ error: 'baileys-voip required: ' + e.message });
    }
});

// ============ WEB UI ============
const HTML = `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>WA Bot - P</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#0a0a0a;color:#e0e0e0;min-height:100vh}
.header{background:#111;padding:12px 16px;display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #222}
.header h1{font-size:16px;font-weight:500}
.badge{font-size:11px;padding:3px 8px;border-radius:10px;background:#1a1a1a;color:#888}
.badge.on{background:#0a2a0a;color:#4caf50}
.badge.off{background:#2a0a0a;color:#f44336}
.badge.wait{background:#2a2a0a;color:#ffc107}
.container{display:flex;height:calc(100vh - 50px)}
.sidebar{width:280px;background:#0f0f0f;border-right:1px solid #1a1a1a;overflow-y:auto;flex-shrink:0}
.chat-item{padding:10px 14px;border-bottom:1px solid #141414;cursor:pointer;transition:background .1s}
.chat-item:hover{background:#181818}
.chat-item.active{background:#1a1a1a}
.chat-item .name{font-size:13px;font-weight:500;margin-bottom:2px}
.chat-item .preview{font-size:11px;color:#666;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.main{flex:1;display:flex;flex-direction:column;min-width:0}
.messages{flex:1;overflow-y:auto;padding:12px;display:flex;flex-direction:column;gap:6px}
.msg{padding:8px 12px;border-radius:8px;max-width:70%;font-size:13px;line-height:1.4;position:relative}
.msg.in{background:#1a1a1a;align-self:flex-start}
.msg.out{background:#0a3a1a;align-self:flex-end}
.msg .meta{font-size:10px;color:#666;margin-top:3px}
.msg .actions{display:none;position:absolute;top:-28px;right:0;background:#222;border-radius:4px;padding:2px;gap:2px}
.msg:hover .actions{display:flex}
.msg .actions button{background:none;border:none;color:#aaa;cursor:pointer;padding:4px 6px;font-size:11px;border-radius:3px}
.msg .actions button:hover{background:#333;color:#fff}
.input-area{padding:10px;background:#0f0f0f;border-top:1px solid #1a1a1a;display:flex;gap:8px}
.input-area input{flex:1;padding:10px 14px;border-radius:20px;border:1px solid #222;background:#111;color:#e0e0e0;font-size:13px;outline:none}
.input-area input:focus{border-color:#333}
.input-area button{padding:10px 18px;border-radius:20px;border:none;background:#1a6b3a;color:#fff;cursor:pointer;font-size:13px}
.input-area button:hover{background:#1e7a44}
.connect-panel{padding:30px;max-width:440px;margin:40px auto;background:#111;border-radius:12px;border:1px solid #1a1a1a}
.connect-panel h2{font-size:18px;margin-bottom:6px}
.connect-panel p.sub{font-size:12px;color:#666;margin-bottom:20px}
.form-group{margin-bottom:14px}
.form-group label{display:block;font-size:12px;color:#888;margin-bottom:4px}
.form-group input{width:100%;padding:10px;border-radius:6px;border:1px solid #222;background:#0a0a0a;color:#e0e0e0;font-size:14px}
.form-group input:focus{border-color:#333;outline:none}
.btn{padding:10px 20px;border-radius:6px;border:none;background:#1a6b3a;color:#fff;cursor:pointer;font-size:13px;width:100%}
.btn:hover{background:#1e7a44}
.btn:disabled{opacity:.4;cursor:not-allowed}
.btn.secondary{background:#222;margin-top:8px}
.btn.secondary:hover{background:#2a2a2a}
.pairing-card{background:#0a0a0a;border:1px solid #1a3a1a;border-radius:10px;padding:20px;margin-top:16px}
.pairing-card .label{font-size:11px;color:#4caf50;text-transform:uppercase;letter-spacing:1px;margin-bottom:8px;display:flex;align-items:center;gap:6px}
.pairing-card .label .dot{width:6px;height:6px;background:#4caf50;border-radius:50%;animation:pulse 1.5s infinite}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.3}}
.pairing-code{font-size:28px;font-family:'SF Mono',monospace;text-align:center;padding:16px;background:#050505;border-radius:8px;letter-spacing:6px;color:#4caf50;user-select:all;cursor:pointer;font-weight:600}
.pairing-code:active{background:#0a0a0a}
.pairing-hint{font-size:11px;color:#888;text-align:center;margin-top:10px;line-height:1.6}
.pairing-hint b{color:#ccc}
.notif-box{background:#0a1a2a;border:1px solid #1a3a5a;border-radius:8px;padding:12px;margin-top:12px;font-size:12px;color:#64b5f6;line-height:1.6}
.notif-box .title{font-weight:600;margin-bottom:4px;display:flex;align-items:center;gap:6px}
.notif-box.error{background:#2a0a0a;border-color:#3a1a1a;color:#f44336}
.waiting-box{background:#1a1a0a;border:1px solid #3a3a1a;border-radius:8px;padding:20px;margin-top:16px;text-align:center}
.waiting-box .spinner{width:24px;height:24px;border:2px solid #333;border-top-color:#ffc107;border-radius:50%;animation:spin 1s linear infinite;margin:0 auto 10px}
@keyframes spin{to{transform:rotate(360deg)}}
.waiting-box .txt{font-size:12px;color:#ffc107}
.public-url{padding:10px;background:#0a0a0a;border-radius:6px;font-family:monospace;font-size:12px;word-break:break-all;margin:10px 0;color:#64b5f6}
.toolbar{padding:8px 12px;background:#0f0f0f;border-bottom:1px solid #1a1a1a;display:flex;gap:6px;flex-wrap:wrap}
.toolbar button{font-size:11px;padding:4px 10px;border-radius:4px;border:1px solid #222;background:#111;color:#aaa;cursor:pointer}
.toolbar button:hover{background:#1a1a1a;color:#fff}
.toolbar button.danger{border-color:#3a0a0a;color:#f44336}
.toolbar button.danger:hover{background:#2a0a0a}
.hidden{display:none!important}
.steps{font-size:11px;color:#666;line-height:1.8;margin-top:14px;padding:12px;background:#0a0a0a;border-radius:6px}
.steps b{color:#aaa}
</style>
</head>
<body>
<div class="header">
  <h1>WA Bot <span style="color:#444;font-weight:400">P</span></h1>
  <span class="badge" id="statusBadge">disconnected</span>
</div>

<div id="connectView" class="connect-panel">
  <h2>Connect WhatsApp</h2>
  <p class="sub">Masukkan nomor WhatsApp dengan kode 62. Kode pairing akan dikirim langsung ke WhatsApp kamu.</p>

  <div class="form-group">
    <label>Nomor WhatsApp (62...)</label>
    <input type="tel" id="phoneInput" placeholder="628123456789" autocomplete="off">
  </div>
  <div class="form-group">
    <label>Kode pairing custom (opsional, 8 karakter)</label>
    <input type="text" id="customCodeInput" placeholder="contoh: PAIR1234" maxlength="8" autocomplete="off" style="text-transform:uppercase">
  </div>

  <button class="btn" id="connectBtn" onclick="doConnect()">Minta Kode Pairing</button>

  <!-- WAITING STATE -->
  <div id="waitingBox" class="waiting-box hidden">
    <div class="spinner"></div>
    <div class="txt">Menghubungi WhatsApp...</div>
  </div>

  <!-- PAIRING CODE RESULT -->
  <div id="pairingCard" class="pairing-card hidden">
    <div class="label"><span class="dot"></span> Kode Pairing Terkirim</div>
    <div class="pairing-code" id="pairingCodeDisplay" onclick="copyCode()">--------</div>
    <div class="pairing-hint">
      <b>Cek notifikasi WhatsApp di HP kamu</b><br>
      Atau buka <b>WhatsApp → Settings → Linked Devices → Link with phone number</b><br>
      lalu masukkan kode di atas
    </div>
    <button class="btn secondary" onclick="doCancel()">Batal</button>
  </div>

  <!-- ERROR STATE -->
  <div id="errorBox" class="notif-box error hidden">
    <div class="title">Gagal</div>
    <div id="errorText"></div>
  </div>

  <div class="steps">
    <b>Cara pakai:</b><br>
    1. Isi nomor 62 (contoh: 628123456789)<br>
    2. Klik "Minta Kode Pairing"<br>
    3. Notifikasi WA masuk di HP kamu<br>
    4. Buka WhatsApp → Linked Devices → Link with phone number<br>
    5. Masukkan kode 8 digit yang muncul
  </div>

  <div id="publicUrlBox" class="hidden">
    <p style="font-size:11px;color:#666;margin-top:16px">Public URL:</p>
    <div class="public-url" id="publicUrlText"></div>
  </div>
</div>

<div id="mainView" class="container hidden">
  <div class="sidebar" id="chatList"></div>
  <div class="main">
    <div class="toolbar">
      <span style="font-size:11px;color:#666;padding:4px 8px" id="chatTitle">Select a chat</span>
      <button onclick="doCreateGroup()">+ Group</button>
      <button onclick="doBlockChat()">Block</button>
      <button onclick="doReportChat()">Report</button>
      <button class="danger" onclick="doLeaveGroup()" id="leaveBtn" style="display:none">Leave Group</button>
      <button onclick="doVideoCall()">📹 Call</button>
    </div>
    <div class="messages" id="messages"></div>
    <div class="input-area">
      <input type="text" id="msgInput" placeholder="Type a message..." onkeydown="if(event.key==='Enter')doSend()">
      <button onclick="doSend()">Send</button>
    </div>
  </div>
</div>

<script>
let currentJid = null;
let lastPairingStatus = null;

async function poll() {
  try {
    const r = await fetch('/api/state');
    const s = await r.json();
    const badge = document.getElementById('statusBadge');
    badge.textContent = s.state;
    badge.className = 'badge ' + (s.state === 'connected' ? 'on' : s.state === 'connecting' ? 'wait' : 'off');

    const waitingBox = document.getElementById('waitingBox');
    const pairingCard = document.getElementById('pairingCard');
    const errorBox = document.getElementById('errorBox');
    const connectBtn = document.getElementById('connectBtn');

    // Reset
    waitingBox.classList.add('hidden');
    pairingCard.classList.add('hidden');
    errorBox.classList.add('hidden');

    if (s.state === 'connecting' || s.pairingStatus === 'requesting') {
      waitingBox.classList.remove('hidden');
      connectBtn.disabled = true;
      connectBtn.textContent = 'Menunggu...';
    } else if (s.pairingStatus === 'sent' && s.pairingCode) {
      pairingCard.classList.remove('hidden');
      document.getElementById('pairingCodeDisplay').textContent = s.pairingCode;
      connectBtn.disabled = false;
      connectBtn.textContent = 'Minta Kode Pairing';
    } else if (s.pairingStatus === 'error') {
      errorBox.classList.remove('hidden');
      document.getElementById('errorText').textContent = s.pairingError || 'Gagal menghubungi WhatsApp';
      connectBtn.disabled = false;
      connectBtn.textContent = 'Coba Lagi';
    } else {
      connectBtn.disabled = false;
      connectBtn.textContent = 'Minta Kode Pairing';
    }

    if (s.publicUrl) {
      document.getElementById('publicUrlBox').classList.remove('hidden');
      document.getElementById('publicUrlText').textContent = s.publicUrl;
    }

    if (s.state === 'connected') {
      document.getElementById('connectView').classList.add('hidden');
      document.getElementById('mainView').classList.remove('hidden');
      loadChats();
    } else {
      document.getElementById('connectView').classList.remove('hidden');
      document.getElementById('mainView').classList.add('hidden');
    }
  } catch(e) {}
}

async function doConnect() {
  const phone = document.getElementById('phoneInput').value.trim();
  const customCode = document.getElementById('customCodeInput').value.trim().toUpperCase();
  if (!phone) return alert('Isi nomor WhatsApp dengan kode 62');
  if (!phone.replace(/\D/g,'').startsWith('62')) return alert('Nomor harus diawali 62');
  document.getElementById('waitingBox').classList.remove('hidden');
  document.getElementById('pairingCard').classList.add('hidden');
  document.getElementById('errorBox').classList.add('hidden');
  try {
    const r = await fetch('/api/connect', {
      method: 'POST',
      headers: {'Content-Type':'application/json'},
      body: JSON.stringify({ phone, customCode: customCode || null })
    });
    if (!r.ok) {
      const err = await r.json();
      throw new Error(err.error || 'connect failed');
    }
  } catch(e) {
    document.getElementById('errorBox').classList.remove('hidden');
    document.getElementById('errorText').textContent = e.message;
  }
}

async function doCancel() {
  await fetch('/api/cancel-pairing', { method: 'POST' });
  document.getElementById('pairingCard').classList.add('hidden');
  document.getElementById('waitingBox').classList.add('hidden');
}

function copyCode() {
  const code = document.getElementById('pairingCodeDisplay').textContent;
  if (navigator.clipboard) {
    navigator.clipboard.writeText(code);
    const el = document.getElementById('pairingCodeDisplay');
    const orig = el.textContent;
    el.textContent = 'COPIED';
    setTimeout(() => el.textContent = orig, 800);
  }
}

async function loadChats() {
  try {
    const r = await fetch('/api/chats');
    const chats = await r.json();
    const el = document.getElementById('chatList');
    el.innerHTML = chats.map(c =>
      '<div class="chat-item' + (c.jid === currentJid ? ' active' : '') + '" onclick="openChat(\\'' + c.jid.replace(/'/g, "\\\\'") + '\\')">' +
        '<div class="name">' + esc(c.name) + '</div>' +
        '<div class="preview">' + esc(c.lastMessage || '') + '</div>' +
      '</div>'
    ).join('');
  } catch(e) {}
}

async function openChat(jid) {
  currentJid = jid;
  document.getElementById('chatTitle').textContent = jid.split('@')[0];
  document.getElementById('leaveBtn').style.display = jid.endsWith('@g.us') ? 'inline-block' : 'none';
  loadChats();
  await loadMessages();
}

async function loadMessages() {
  if (!currentJid) return;
  try {
    const r = await fetch('/api/messages/' + encodeURIComponent(currentJid));
    const msgs = await r.json();
    const el = document.getElementById('messages');
    el.innerHTML = msgs.map(m => {
      const isOut = m.from === 'me';
      return '<div class="msg ' + (isOut ? 'out' : 'in') + '">' +
        esc(m.text) +
        '<div class="meta">' + esc(m.from) + ' · ' + new Date(m.timestamp * 1000).toLocaleTimeString() + '</div>' +
        '<div class="actions">' +
          '<button onclick="deleteMsg(\\'' + m.id + '\\',' + m.key.fromMe + ',' + m.timestamp + ')" title="Delete for all">🗑</button>' +
          '<button onclick="hideMsg(\\'' + m.id + '\\',' + m.key.fromMe + ',' + m.timestamp + ')" title="Hide locally">👤</button>' +
        '</div>' +
      '</div>';
    }).join('');
    el.scrollTop = el.scrollHeight;
  } catch(e) {}
}

async function doSend() {
  const input = document.getElementById('msgInput');
  const text = input.value.trim();
  if (!text || !currentJid) return;
  input.value = '';
  try {
    await fetch('/api/send', {
      method: 'POST',
      headers: {'Content-Type':'application/json'},
      body: JSON.stringify({ jid: currentJid, text })
    });
    setTimeout(loadMessages, 500);
  } catch(e) { alert('Error: ' + e.message); }
}

async function deleteMsg(id, fromMe, ts) {
  if (!confirm('Hapus pesan ini untuk semua?')) return;
  try {
    await fetch('/api/delete-message', {
      method: 'POST',
      headers: {'Content-Type':'application/json'},
      body: JSON.stringify({ jid: currentJid, messageKey: { id, fromMe, remoteJid: currentJid } })
    });
    setTimeout(loadMessages, 500);
  } catch(e) { alert('Error: ' + e.message); }
}

async function hideMsg(id, fromMe, ts) {
  try {
    await fetch('/api/hide-message', {
      method: 'POST',
      headers: {'Content-Type':'application/json'},
      body: JSON.stringify({ jid: currentJid, messageId: id, fromMe, timestamp: ts })
    });
    setTimeout(loadMessages, 500);
  } catch(e) { alert('Error: ' + e.message); }
}

async function doBlockChat() {
  if (!currentJid) return;
  if (!confirm('Blokir kontak/grup ini?')) return;
  await fetch('/api/block', {
    method: 'POST',
    headers: {'Content-Type':'application/json'},
    body: JSON.stringify({ jid: currentJid, action: 'block' })
  });
  alert('Diblokir');
}

async function doReportChat() {
  if (!currentJid) return;
  if (!confirm('Report chat ini sebagai spam?')) return;
  await fetch('/api/report', {
    method: 'POST',
    headers: {'Content-Type':'application/json'},
    body: JSON.stringify({ jid: currentJid })
  });
  alert('Report dikirim');
}

async function doCreateGroup() {
  const subject = prompt('Nama grup:');
  if (!subject) return;
  const parts = prompt('Nomor peserta (pisah koma, contoh: 628123,628456):');
  if (!parts) return;
  const participants = parts.split(',').map(p => p.trim()).filter(Boolean);
  try {
    const r = await fetch('/api/group/create', {
      method: 'POST',
      headers: {'Content-Type':'application/json'},
      body: JSON.stringify({ subject, participants })
    });
    const data = await r.json();
    if (data.error) throw new Error(data.error);
    alert('Grup dibuat: ' + data.gid);
    loadChats();
  } catch(e) { alert('Error: ' + e.message); }
}

async function doLeaveGroup() {
  if (!currentJid || !currentJid.endsWith('@g.us')) return;
  if (!confirm('Keluar dari grup ini?')) return;
  await fetch('/api/group/leave', {
    method: 'POST',
    headers: {'Content-Type':'application/json'},
    body: JSON.stringify({ jid: currentJid })
  });
  currentJid = null;
  loadChats();
  document.getElementById('messages').innerHTML = '';
}

async function doVideoCall() {
  if (!currentJid) return;
  try {
    const r = await fetch('/api/call', {
      method: 'POST',
      headers: {'Content-Type':'application/json'},
      body: JSON.stringify({ jid: currentJid, video: true })
    });
    const data = await r.json();
    if (data.error) throw new Error(data.error);
    alert('Memanggil... ' + data.callId);
  } catch(e) { alert('Error call: ' + e.message); }
}

function esc(s) {
  if (!s) return '';
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

setInterval(poll, 1500);
poll();
fetch('/api/start-cf', { method: 'POST' }).catch(()=>{});
</script>
</body>
</html>`;

app.get('/', (req, res) => res.send(HTML));

app.post('/api/start-cf', (req, res) => {
    if (!publicUrl) startCloudflareTunnel();
    res.json({ url: publicUrl });
});

app.listen(PORT, () => {
    console.log(`[SERVER] http://localhost:${PORT}`);
    setTimeout(() => {
        try { startCloudflareTunnel(); } catch (e) { console.log('[CF] cloudflared not found'); }
    }, 1000);
});