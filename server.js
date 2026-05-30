const express    = require('express');
const http       = require('http');
const { Server } = require('socket.io');
const multer     = require('multer');
const path       = require('path');
const fs         = require('fs');
const crypto     = require('crypto');
const nodemailer = require('nodemailer');

const app    = express();
const server = http.createServer(app);
const io     = new Server(server, { cors: { origin: '*' } });

// ── JSON body parser (used by RedMail API routes) ──────────────────────────────
app.use(express.json());

// ── Upload storage ─────────────────────────────────────────────────────────────
const UPLOAD_DIR  = path.join(__dirname, 'uploads');
const MAX_FILES   = 20;      // per room
const MAX_SIZE_MB = 50;

if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const storage = multer.diskStorage({
  destination: (_, __, cb) => cb(null, UPLOAD_DIR),
  filename:    (_, file, cb) => {
    const id  = crypto.randomUUID();
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `${id}${ext}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: MAX_SIZE_MB * 1024 * 1024 }
});

// Separate multer instance for inbound webhook — fields only, memory storage
const webhookMulter = multer({
  storage: multer.memoryStorage(),
  limits:  { fileSize: 5 * 1024 * 1024 }
});

// ── Rooms ──────────────────────────────────────────────────────────────────────
// rooms[name] = { password, messages[], users: Set, voiceUsers: Map,
//                 sharingUser: socketId|null, files: [{id,name,mime,path,url}] }
let rooms = {};

const BANNED_WORDS = [
  'Nigga','nigga','nigger','Nigger','Fuck','fuck','porn','Porn','cunt','Cunt',
  'faggot','fag','Faggot','Fag','wigger','goon','Gooning','Goon','gooning',
  'cum','Cum','Cock','Fuk','Wigger','sex','Gooner','gooner','sexist'
];

function filterText(text) {
  let filtered = text;
  BANNED_WORDS.forEach(word => {
    filtered = filtered.replace(new RegExp(word, 'gi'), '*'.repeat(word.length));
  });
  return filtered;
}

// Delete a file entry from a room (removes from disk too)
function removeFile(entry) {
  try { fs.unlinkSync(entry.path); } catch (_) {}
}

// Add a file to a room, enforcing the 20-file cap
function addFileToRoom(roomName, entry) {
  const room = rooms[roomName];
  if (!room) return;
  room.files.push(entry);
  while (room.files.length > MAX_FILES) {
    const oldest = room.files.shift();
    removeFile(oldest);
  }
}

// Delete all files for a room
function purgeRoomFiles(roomName) {
  if (!rooms[roomName]) return;
  rooms[roomName].files.forEach(removeFile);
  rooms[roomName].files = [];
}

// ── Static / routes ────────────────────────────────────────────────────────────
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

// Serve uploaded files
app.get('/file/:filename', (req, res) => {
  const filePath = path.join(UPLOAD_DIR, path.basename(req.params.filename));
  if (!fs.existsSync(filePath)) return res.status(404).send('Not found');
  res.sendFile(filePath);
});

// Upload endpoint — client sends socketId + roomName so we can auth the request
app.post('/upload', upload.single('file'), (req, res) => {
  const { socketId, roomName } = req.body;

  if (!req.file) return res.status(400).json({ error: 'No file' });

  // Verify the socket is actually in that room
  const sock = io.sockets.sockets.get(socketId);
  if (!sock || sock.currentRoom !== roomName || !rooms[roomName]) {
    fs.unlinkSync(req.file.path);
    return res.status(403).json({ error: 'Not authorised' });
  }

  const entry = {
    id:       crypto.randomUUID(),
    name:     req.file.originalname,
    mime:     req.file.mimetype,
    path:     req.file.path,
    filename: req.file.filename,
    url:      `/file/${req.file.filename}`,
    size:     req.file.size
  };

  addFileToRoom(roomName, entry);

  // Build a chat message describing the attachment and broadcast it
  const msg = {
    username:   sock.username,
    text:       '',
    attachment: {
      name: entry.name,
      url:  entry.url,
      mime: entry.mime,
      size: entry.size
    }
  };

  rooms[roomName].messages.push(msg);
  if (rooms[roomName].messages.length > 100) rooms[roomName].messages.shift();
  io.to(roomName).emit('chat message', msg);

  res.json({ ok: true, url: entry.url });
});

// ── Helpers ────────────────────────────────────────────────────────────────────
function broadcastRoomList() { io.emit('room-list', Object.keys(rooms)); }

function broadcastVoiceList(roomName) {
  if (!rooms[roomName]) return;
  io.to(roomName).emit('voice-list',
    Array.from(rooms[roomName].voiceUsers.entries())
      .map(([id, username]) => ({ socketId: id, username }))
  );
}

function handleVoiceLeave(socket) {
  const rn = socket.currentRoom;
  if (rn && rooms[rn]) {
    rooms[rn].voiceUsers.delete(socket.id);
    io.to(rn).emit('voice-user-left', { socketId: socket.id });
    broadcastVoiceList(rn);
  }
}

function handleScreenLeave(socket) {
  const rn = socket.currentRoom;
  if (rn && rooms[rn] && rooms[rn].sharingUser === socket.id) {
    rooms[rn].sharingUser = null;
    io.to(rn).emit('screen-share-stopped', { socketId: socket.id });
  }
}

function handleRoomDelete(roomName) {
  purgeRoomFiles(roomName);
  delete rooms[roomName];
  broadcastRoomList();
}

// ── Socket.io ──────────────────────────────────────────────────────────────────
io.on('connection', (socket) => {
  socket.lastMessageTime = 0;
  socket.emit('room-list', Object.keys(rooms));

  // ── Room Management ──────────────────────────────────────────────────────────
  socket.on('join-room', (data) => {
    const { roomName, password, username, isCreating } = data;
    if (isCreating) {
      if (rooms[roomName]) return socket.emit('error-msg', 'Room already exists.');
      rooms[roomName] = {
        password, messages: [], users: new Set(),
        voiceUsers: new Map(), sharingUser: null, files: []
      };
      broadcastRoomList();
    }
    if (!rooms[roomName]) return socket.emit('error-msg', 'Room does not exist.');
    if (rooms[roomName].password !== password) return socket.emit('error-msg', 'Incorrect password.');

    socket.join(roomName);
    socket.currentRoom = roomName;
    socket.username    = username;
    rooms[roomName].users.add(socket.id);

    socket.emit('load history', rooms[roomName].messages);
    socket.emit('voice-list',
      Array.from(rooms[roomName].voiceUsers.entries())
        .map(([id, u]) => ({ socketId: id, username: u }))
    );

    const sharerId = rooms[roomName].sharingUser;
    if (sharerId) {
      const sharerSocket = io.sockets.sockets.get(sharerId);
      if (sharerSocket) {
        socket.emit('screen-share-started', { socketId: sharerId, username: sharerSocket.username });
        io.to(sharerId).emit('screen-new-viewer', { socketId: socket.id, username });
      }
    }
  });

  socket.on('leave-room', () => {
    handleVoiceLeave(socket);
    handleScreenLeave(socket);
    const rn = socket.currentRoom;
    if (rn && rooms[rn]) {
      rooms[rn].users.delete(socket.id);
      socket.leave(rn);
      if (rooms[rn].users.size === 0) handleRoomDelete(rn);
      socket.currentRoom = null;
    }
  });

  socket.on('disconnect', () => {
    handleVoiceLeave(socket);
    handleScreenLeave(socket);
    const rn = socket.currentRoom;
    if (rn && rooms[rn]) {
      rooms[rn].users.delete(socket.id);
      if (rooms[rn].users.size === 0) handleRoomDelete(rn);
    }
  });

  // ── Chat ─────────────────────────────────────────────────────────────────────
  socket.on('chat message', (data) => {
    const now = Date.now();
    if (now - socket.lastMessageTime < 2000)
      return socket.emit('error-msg', 'Slow down! 1 message every 2 seconds.');
    if (socket.currentRoom && rooms[socket.currentRoom]) {
      socket.lastMessageTime = now;
      const cleanText = filterText(data.text);
      const msg = { username: socket.username, text: cleanText };
      rooms[socket.currentRoom].messages.push(msg);
      if (rooms[socket.currentRoom].messages.length > 100)
        rooms[socket.currentRoom].messages.shift();
      io.to(socket.currentRoom).emit('chat message', msg);
    }
  });

  // ── Voice ─────────────────────────────────────────────────────────────────────
  socket.on('voice-join', () => {
    const rn = socket.currentRoom;
    if (!rn || !rooms[rn]) return;
    const existingPeers = Array.from(rooms[rn].voiceUsers.entries())
      .map(([socketId, username]) => ({ socketId, username }));
    rooms[rn].voiceUsers.set(socket.id, socket.username);
    socket.emit('voice-users', existingPeers);
    existingPeers.forEach(({ socketId }) =>
      io.to(socketId).emit('voice-user-joined', { socketId: socket.id, username: socket.username })
    );
    broadcastVoiceList(rn);
  });

  socket.on('voice-leave', () => handleVoiceLeave(socket));

  socket.on('webrtc-signal', ({ to, signal }) => {
    if (!to || !signal) return;
    io.to(to).emit('webrtc-signal', { from: socket.id, username: socket.username, signal });
  });

  // ── Screen Share ──────────────────────────────────────────────────────────────
  socket.on('screen-share-start', () => {
    const rn = socket.currentRoom;
    if (!rn || !rooms[rn]) return;
    if (rooms[rn].sharingUser && rooms[rn].sharingUser !== socket.id)
      return socket.emit('error-msg', 'Someone is already sharing their screen.');
    rooms[rn].sharingUser = socket.id;
    const peers = Array.from(rooms[rn].users)
      .filter(id => id !== socket.id)
      .map(id => {
        const s = io.sockets.sockets.get(id);
        return s ? { socketId: id, username: s.username } : null;
      })
      .filter(Boolean);
    socket.emit('screen-peers', peers);
    socket.to(rn).emit('screen-share-started', { socketId: socket.id, username: socket.username });
  });

  socket.on('screen-share-stop', () => {
    const rn = socket.currentRoom;
    if (rn && rooms[rn]) rooms[rn].sharingUser = null;
    if (socket.currentRoom)
      io.to(socket.currentRoom).emit('screen-share-stopped', { socketId: socket.id });
  });

  socket.on('screen-signal', ({ to, signal }) => {
    if (!to || !signal) return;
    io.to(to).emit('screen-signal', { from: socket.id, username: socket.username, signal });
  });
});

// ══════════════════════════════════════════════════════════════════════════════
//  REDMAIL — Mail service  (/mail)
// ══════════════════════════════════════════════════════════════════════════════

const MAIL_DIR         = path.join(__dirname, 'mail-data');
const MAIL_USERS_FILE  = path.join(MAIL_DIR, 'users.json');
const MAIL_BOXES_DIR   = path.join(MAIL_DIR, 'mailboxes');
const MAIL_SECRET_FILE = path.join(MAIL_DIR, '.admin-secret');
const MAIL_DOMAIN      = (process.env.MAIL_DOMAIN || 'redroom.dpdns.org').trim();
const THREE_DAYS_MS    = 3 * 24 * 60 * 60 * 1000;
const SESSION_TTL_MS   = 24 * 60 * 60 * 1000;

// ── Bootstrap dirs ─────────────────────────────────────────────────────────────
[MAIL_DIR, MAIL_BOXES_DIR].forEach(d => {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
});

// ── Admin secret ───────────────────────────────────────────────────────────────
function getOrCreateAdminSecret() {
  if (process.env.MAIL_ADMIN_SECRET) return process.env.MAIL_ADMIN_SECRET.trim();
  if (fs.existsSync(MAIL_SECRET_FILE))
    return fs.readFileSync(MAIL_SECRET_FILE, 'utf8').trim();
  const secret = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(MAIL_SECRET_FILE, secret, { mode: 0o600 });
  console.log('[REDMAIL] Admin secret generated. Retrieve with:');
  console.log('  docker exec private-lobby cat /app/mail-data/.admin-secret\n');
  return secret;
}
const MAIL_ADMIN_SECRET = getOrCreateAdminSecret();

// ── External SMTP (for sending to addresses outside MAIL_DOMAIN) ───────────────
// Trim all values to guard against whitespace/CRLF from env parsing
const SMTP_HOST      = (process.env.SMTP_HOST      || '').trim();
const SMTP_PORT      = parseInt((process.env.SMTP_PORT || '587').trim(), 10);
const SMTP_USER      = (process.env.SMTP_USER      || '').trim();
const SMTP_PASS      = (process.env.SMTP_PASS      || '').trim();
const SMTP_FROM      = (process.env.SMTP_FROM      || `noreply@${MAIL_DOMAIN}`).trim();
const INBOUND_SECRET = (process.env.INBOUND_WEBHOOK_SECRET || '').trim();

let smtpTransport = null;

if (SMTP_HOST && SMTP_USER && SMTP_PASS) {
  smtpTransport = nodemailer.createTransport({
    host:       SMTP_HOST,
    port:       SMTP_PORT,
    // port 465 = immediate SSL; 587/2525 = plain STARTTLS upgrade
    secure:     SMTP_PORT === 465,
    // Force STARTTLS on 587/2525 — required by Brevo; rejects unencrypted fallback
    requireTLS: SMTP_PORT !== 465,
    auth: {
      user: SMTP_USER,
      pass: SMTP_PASS
    },
    tls: {
      // Accept Brevo's certificate chain; set to true for stricter production hardening
      rejectUnauthorized: true
    }
  });

  // Verify the SMTP connection at startup so misconfigurations surface immediately
  // rather than silently failing on first send attempt.
  smtpTransport.verify((err) => {
    if (err) {
      console.error(`[REDMAIL] SMTP connection verify FAILED (${SMTP_HOST}:${SMTP_PORT}):`, err.message);
      console.error('[REDMAIL] Check SMTP_USER/SMTP_PASS credentials in your compose env.');
      // Keep smtpTransport alive — it will surface the real error on send
    } else {
      console.log(`[REDMAIL] External SMTP ready → ${SMTP_HOST}:${SMTP_PORT} (from: ${SMTP_FROM})`);
    }
  });

} else {
  const missing = ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS']
    .filter(k => !(process.env[k] || '').trim())
    .join(', ');
  console.warn(`[REDMAIL] External SMTP not configured — missing env: ${missing}`);
  console.warn('[REDMAIL] Set those variables to enable outbound email to external addresses.');
}

/** Returns true if `addr` belongs to a domain OTHER than MAIL_DOMAIN */
function isExternalAddress(addr) {
  if (!addr || !addr.includes('@')) return false;
  const domain = addr.split('@').pop().toLowerCase().trim();
  return domain !== MAIL_DOMAIN.toLowerCase();
}

/** Strip HTML tags for plain-text fallback (used for inbound HTML emails) */
function stripHtml(html) {
  return (html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Parse inbound webhook payload from multiple providers.
 * Supports: Brevo (JSON items[]), Mailgun (multipart), SendGrid (multipart).
 * Returns { from, to, subject, text } or null if unparseable.
 */
function parseInboundWebhook(body) {
  if (!body) return null;

  // ── Brevo wraps the email object inside an items[] array ──────────────────
  if (Array.isArray(body.items) && body.items.length > 0) {
    body = body.items[0];
  }

  // ── Brevo JSON: {From:{Name,Address}, To:[{Name,Address}], Subject, RawTextBody} ──
  if (typeof body.Subject === 'string' && (body.From || body.RawTextBody !== undefined)) {
    const fromAddr = typeof body.From === 'object'
      ? (body.From.Address || '')
      : String(body.From || '');
    const toEntry  = Array.isArray(body.To) ? body.To[0] : body.To;
    const toAddr   = typeof toEntry === 'object'
      ? (toEntry.Address || '')
      : String(toEntry || '');
    return {
      from:    fromAddr.trim(),
      to:      toAddr.trim(),
      subject: String(body.Subject).trim() || '(no subject)',
      text:    String(body.RawTextBody || stripHtml(body.RawHtmlBody) || '').trim()
    };
  }

  // ── Mailgun (form: sender, recipient, subject, body-plain / stripped-text) ──
  if (body.sender || (body.from && body['body-plain'] !== undefined)) {
    return {
      from:    String(body.sender || body.from || '').trim(),
      to:      String(body.recipient || body.To  || body.to || '').trim(),
      subject: String(body.subject  || '(no subject)').trim(),
      text:    String(body['body-plain'] || body['stripped-text'] || body.text || '').trim()
    };
  }

  // ── SendGrid Inbound Parse (form: from, to/envelope, subject, text/html) ──
  if (body.from && body.envelope !== undefined) {
    let toAddr = body.to || '';
    try {
      const env = JSON.parse(body.envelope);
      if (env.to) toAddr = Array.isArray(env.to) ? env.to[0] : env.to;
    } catch {}
    return {
      from:    String(body.from).trim(),
      to:      String(toAddr).trim(),
      subject: String(body.subject || '(no subject)').trim(),
      text:    String(body.text    || stripHtml(body.html) || '').trim()
    };
  }

  return null;
}

// ── User store ─────────────────────────────────────────────────────────────────
function loadMailUsers() {
  try { return JSON.parse(fs.readFileSync(MAIL_USERS_FILE, 'utf8')); }
  catch { return {}; }
}
function saveMailUsers(users) {
  fs.writeFileSync(MAIL_USERS_FILE, JSON.stringify(users, null, 2));
}
function hashMailPw(pw, salt) {
  return crypto.pbkdf2Sync(pw, salt, 100000, 64, 'sha512').toString('hex');
}
function verifyMailPw(pw, salt, hash) {
  return crypto.timingSafeEqual(
    Buffer.from(hashMailPw(pw, salt), 'hex'),
    Buffer.from(hash, 'hex')
  );
}

// ── Session store (in-memory) ──────────────────────────────────────────────────
const mailSessions = new Map(); // token → { username, expires }

function createMailSession(username) {
  const token = crypto.randomBytes(32).toString('hex');
  mailSessions.set(token, { username, expires: Date.now() + SESSION_TTL_MS });
  return token;
}
function getMailSession(token) {
  if (!token) return null;
  const s = mailSessions.get(token);
  if (!s) return null;
  if (Date.now() > s.expires) { mailSessions.delete(token); return null; }
  return s;
}

// ── Middleware ─────────────────────────────────────────────────────────────────
function mailAuth(req, res, next) {
  const token = (req.headers.authorization || '').replace('Bearer ', '');
  const s     = getMailSession(token);
  if (!s) return res.status(401).json({ error: 'Unauthorized — please log in' });
  req.mailUser = s.username;
  next();
}
function adminAuth(req, res, next) {
  if (req.headers['x-admin-secret'] !== MAIL_ADMIN_SECRET)
    return res.status(403).json({ error: 'Forbidden — invalid admin secret' });
  next();
}
function checkWebhookSecret(req, res, next) {
  if (!INBOUND_SECRET) return next();
  const provided = req.query.secret || req.headers['x-webhook-secret'] || '';
  if (provided !== INBOUND_SECRET) return res.status(403).json({ error: 'Forbidden' });
  next();
}

// ── Mailbox helpers ────────────────────────────────────────────────────────────
function mailboxDir(username, folder) {
  const dir = path.join(MAIL_BOXES_DIR, username, folder);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function listMailFolder(username, folder) {
  const dir = mailboxDir(username, folder);
  return fs.readdirSync(dir)
    .filter(f => f.endsWith('.json'))
    .map(f => {
      try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); }
      catch { return null; }
    })
    .filter(Boolean)
    .sort((a, b) => b.timestamp - a.timestamp);
}
function readMailMsg(username, folder, id) {
  const safe = path.basename(id);
  const file = path.join(mailboxDir(username, folder), `${safe}.json`);
  if (!fs.existsSync(file)) return null;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}
function writeMailMsg(username, folder, msg) {
  const file = path.join(mailboxDir(username, folder), `${msg.id}.json`);
  fs.writeFileSync(file, JSON.stringify(msg));
}
function deleteMailMsg(username, folder, id) {
  const safe = path.basename(id);
  const file = path.join(mailboxDir(username, folder), `${safe}.json`);
  try { if (fs.existsSync(file)) fs.unlinkSync(file); } catch {}
}

// ── Auto-cleanup: delete messages older than 3 days (runs hourly) ───────────────
function mailCleanup() {
  const cutoff = Date.now() - THREE_DAYS_MS;
  try {
    if (!fs.existsSync(MAIL_BOXES_DIR)) return;
    for (const user of fs.readdirSync(MAIL_BOXES_DIR)) {
      for (const folder of ['inbox', 'sent']) {
        const dir = path.join(MAIL_BOXES_DIR, user, folder);
        if (!fs.existsSync(dir)) continue;
        for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.json'))) {
          try {
            const msg = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
            if (msg.timestamp < cutoff) fs.unlinkSync(path.join(dir, file));
          } catch {}
        }
      }
    }
  } catch (err) { console.error('[REDMAIL] Cleanup error:', err.message); }
}
mailCleanup();
setInterval(mailCleanup, 60 * 60 * 1000);

// ── RedMail frontend ───────────────────────────────────────────────────────────
app.get('/mail', (_, res) => res.sendFile(path.join(__dirname, 'mail.html')));

// Exposes domain + SMTP status to the frontend JS (no auth required)
app.get('/mail/config.js', (_, res) => {
  res.type('application/javascript');
  res.send(
    `window.REDMAIL_DOMAIN=${JSON.stringify(MAIL_DOMAIN)};\n` +
    `window.REDMAIL_SMTP_ENABLED=${smtpTransport !== null};\n`
  );
});

// ── Auth routes ────────────────────────────────────────────────────────────────
app.post('/mail/api/login', (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password)
    return res.status(400).json({ error: 'Username and password are required' });

  const users = loadMailUsers();
  const u     = users[username.toLowerCase()];
  if (!u) return res.status(401).json({ error: 'Invalid credentials' });

  try {
    if (!verifyMailPw(password, u.salt, u.hash))
      return res.status(401).json({ error: 'Invalid credentials' });
  } catch {
    return res.status(401).json({ error: 'Invalid credentials' });
  }

  const token = createMailSession(username.toLowerCase());
  res.json({ token, username: username.toLowerCase(), email: u.email });
});

app.get('/mail/api/me', mailAuth, (req, res) => {
  const u = loadMailUsers()[req.mailUser];
  if (!u) return res.status(404).json({ error: 'User not found' });
  res.json({ username: req.mailUser, email: u.email });
});

// ── Mail CRUD ─────────────────────────────────────────────────────────────────
app.get('/mail/api/inbox', mailAuth, (req, res) => {
  const msgs = listMailFolder(req.mailUser, 'inbox');
  res.json(msgs.map(({ id, from, subject, timestamp, read, external }) =>
    ({ id, from, subject, timestamp, read, external: !!external })
  ));
});

app.get('/mail/api/sent', mailAuth, (req, res) => {
  const msgs = listMailFolder(req.mailUser, 'sent');
  res.json(msgs.map(({ id, to, subject, timestamp, external }) =>
    ({ id, to, subject, timestamp, external: !!external })
  ));
});

app.get('/mail/api/email/:folder/:id', mailAuth, (req, res) => {
  const { folder, id } = req.params;
  if (!['inbox', 'sent'].includes(folder))
    return res.status(400).json({ error: 'Invalid folder' });
  const msg = readMailMsg(req.mailUser, folder, id);
  if (!msg) return res.status(404).json({ error: 'Message not found' });
  if (folder === 'inbox' && !msg.read) {
    msg.read = true;
    writeMailMsg(req.mailUser, 'inbox', msg);
  }
  res.json(msg);
});

// ── Send — routes to internal OR external depending on recipient ───────────────
app.post('/mail/api/send', mailAuth, async (req, res) => {
  const { to, subject, body } = req.body || {};
  if (!to || !subject || !body)
    return res.status(400).json({ error: 'to, subject, and body are required' });

  const users     = loadMailUsers();
  const fromUser  = req.mailUser;
  const fromEmail = users[fromUser]?.email;
  const toAddr    = to.trim();

  // ── External send ───────────────────────────────────────────────────────────
  if (isExternalAddress(toAddr)) {
    if (!smtpTransport)
      return res.status(503).json({
        error: 'External email is not configured on this server. Ask your admin to set SMTP credentials.'
      });

    try {
      await smtpTransport.sendMail({
        from:    `"${fromUser}" <${SMTP_FROM}>`,
        replyTo: fromEmail,
        to:      toAddr,
        subject: String(subject).slice(0, 200),
        text:    String(body).slice(0, 20000)
      });

      const id = crypto.randomUUID();
      const timestamp = Date.now();
      writeMailMsg(fromUser, 'sent', {
        id, from: fromEmail, to: toAddr,
        subject:  String(subject).slice(0, 200),
        body:     String(body).slice(0, 20000),
        timestamp, external: true
      });
      console.log(`[REDMAIL] External send: ${fromEmail} → ${toAddr}`);
      return res.json({ ok: true });
    } catch (err) {
      console.error('[REDMAIL] SMTP error:', err.message);
      return res.status(502).json({ error: 'Failed to deliver to external address: ' + err.message });
    }
  }

  // ── Internal send ───────────────────────────────────────────────────────────
  const toUsername = toAddr.includes('@')
    ? toAddr.split('@')[0].toLowerCase()
    : toAddr.toLowerCase();
  const toUser = users[toUsername];

  if (!toUser)
    return res.status(404).json({ error: `No user "${toUsername}" on this server` });

  const id        = crypto.randomUUID();
  const timestamp = Date.now();

  writeMailMsg(toUsername, 'inbox', {
    id, from: fromEmail, to: toUser.email,
    subject: String(subject).slice(0, 200),
    body:    String(body).slice(0, 20000),
    timestamp, read: false
  });
  writeMailMsg(fromUser, 'sent', {
    id, from: fromEmail, to: toUser.email,
    subject: String(subject).slice(0, 200),
    body:    String(body).slice(0, 20000),
    timestamp
  });

  res.json({ ok: true });
});

app.delete('/mail/api/email/:folder/:id', mailAuth, (req, res) => {
  const { folder, id } = req.params;
  if (!['inbox', 'sent'].includes(folder))
    return res.status(400).json({ error: 'Invalid folder' });
  deleteMailMsg(req.mailUser, folder, id);
  res.json({ ok: true });
});

// ── Inbound email webhook ──────────────────────────────────────────────────────
// Configure Brevo → Transactional → Inbound Parsing with:
//   Forwarding URL: https://redroom.dpdns.org/mail/webhook/inbound?secret=INBOUND_WEBHOOK_SECRET
//   Method: POST
//
// Brevo sends JSON (Content-Type: application/json) with an items[] array.
// Always returns HTTP 200 to prevent provider retry loops.
app.post(
  '/mail/webhook/inbound',
  checkWebhookSecret,
  (req, res, next) => {
    // Mailgun & SendGrid send multipart/form-data; Brevo sends JSON (already parsed by express.json)
    if (req.is('multipart/form-data')) return webhookMulter.any()(req, res, next);
    next();
  },
  async (req, res) => {
    try {
      const parsed = parseInboundWebhook(req.body);
      if (!parsed || !parsed.from || !parsed.to) {
        console.warn('[REDMAIL] Inbound: could not parse payload from', req.ip);
        return res.json({ ok: true, status: 'parse_error' }); // 200 avoids provider retries
      }

      // Extract the local username from the To address
      const toUsername = parsed.to.includes('@')
        ? parsed.to.split('@')[0].toLowerCase()
        : parsed.to.toLowerCase();

      const users = loadMailUsers();
      if (!users[toUsername]) {
        console.log(`[REDMAIL] Inbound: no local user "${toUsername}", discarding`);
        return res.json({ ok: true, status: 'unknown_recipient' });
      }

      const id = crypto.randomUUID(), timestamp = Date.now();
      writeMailMsg(toUsername, 'inbox', {
        id,
        from:     parsed.from,
        to:       users[toUsername].email,
        subject:  String(parsed.subject).slice(0, 200),
        body:     String(parsed.text).slice(0, 20000),
        timestamp,
        read:     false,
        external: true
      });

      console.log(`[REDMAIL] Inbound: "${parsed.subject}" from ${parsed.from} → ${toUsername}`);
      res.json({ ok: true });
    } catch (err) {
      console.error('[REDMAIL] Inbound webhook error:', err.message);
      res.status(500).json({ error: 'Internal error' });
    }
  }
);

// ── Admin API ──────────────────────────────────────────────────────────────────
app.post('/mail/admin/create-user', adminAuth, (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password)
    return res.status(400).json({ error: 'username and password required' });

  const clean = username.toLowerCase().replace(/[^a-z0-9._-]/g, '');
  if (clean !== username.toLowerCase())
    return res.status(400).json({ error: 'Username: lowercase letters, numbers, . _ - only' });
  if (clean.length < 2 || clean.length > 32)
    return res.status(400).json({ error: 'Username must be 2–32 characters' });

  const users = loadMailUsers();
  if (users[clean]) return res.status(409).json({ error: 'User already exists' });

  const salt  = crypto.randomBytes(16).toString('hex');
  const hash  = hashMailPw(password, salt);
  const email = `${clean}@${MAIL_DOMAIN}`;

  users[clean] = { salt, hash, email, created: Date.now() };
  saveMailUsers(users);

  mailboxDir(clean, 'inbox');
  mailboxDir(clean, 'sent');

  console.log(`[REDMAIL] Created user: ${email}`);
  res.json({ ok: true, email });
});

app.get('/mail/admin/users', adminAuth, (req, res) => {
  const users = loadMailUsers();
  res.json(Object.entries(users).map(([username, { email, created }]) =>
    ({ username, email, created })
  ));
});

app.delete('/mail/admin/user/:username', adminAuth, (req, res) => {
  const un    = req.params.username.toLowerCase();
  const users = loadMailUsers();
  if (!users[un]) return res.status(404).json({ error: 'User not found' });
  delete users[un];
  saveMailUsers(users);
  try { fs.rmSync(path.join(MAIL_BOXES_DIR, un), { recursive: true, force: true }); } catch {}
  console.log(`[REDMAIL] Deleted user: ${un}`);
  res.json({ ok: true });
});

app.patch('/mail/admin/user/:username/password', adminAuth, (req, res) => {
  const un = req.params.username.toLowerCase();
  const { password } = req.body || {};
  if (!password) return res.status(400).json({ error: 'password required' });
  const users = loadMailUsers();
  if (!users[un]) return res.status(404).json({ error: 'User not found' });
  const salt = crypto.randomBytes(16).toString('hex');
  users[un]  = { ...users[un], salt, hash: hashMailPw(password, salt) };
  saveMailUsers(users);
  res.json({ ok: true });
});

// ── Start server ───────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 8080;
server.listen(PORT, '0.0.0.0', () => console.log(`Server running on port ${PORT}`));
