const express  = require('express');
const http     = require('http');
const WebSocket = require('ws');
const path     = require('path');
const { Pool } = require('pg');
const tmi      = require('tmi.js');

// ─── PostgreSQL ────────────────────────────────────────────────────────────────
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false,
});

async function initDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS participantes (
      id        SERIAL PRIMARY KEY,
      nick      TEXT NOT NULL,
      id_jogo   TEXT NOT NULL UNIQUE,
      timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  console.log('[db] Tabela pronta');
}

// ─── Config ────────────────────────────────────────────────────────────────────
const CONFIG = {
  TWITCH_USERNAME: process.env.TWITCH_USERNAME || '',
  TWITCH_TOKEN:    process.env.TWITCH_TOKEN    || '',
  TWITCH_CHANNEL:  process.env.TWITCH_CHANNEL  || '',
  PORT:            process.env.PORT            || 3000,
};

// ─── Estado ────────────────────────────────────────────────────────────────────
let coletando = true;
let ganhador  = null;

// ─── Express + WS ─────────────────────────────────────────────────────────────
const app    = express();
const server = http.createServer(app);
const wss    = new WebSocket.Server({ server });

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function broadcast(data) {
  const msg = JSON.stringify(data);
  wss.clients.forEach(c => {
    if (c.readyState === WebSocket.OPEN) c.send(msg);
  });
}

async function sendState(ws) {
  const { rows } = await pool.query(
    'SELECT nick, id_jogo FROM participantes ORDER BY timestamp ASC'
  );
  ws.send(JSON.stringify({
    type: 'STATE',
    coletando,
    participantes: rows,
    ganhador,
    total: rows.length,
  }));
}

wss.on('connection', ws => sendState(ws));

// ─── API ───────────────────────────────────────────────────────────────────────
app.post('/api/play', (_req, res) => {
  coletando = true;
  ganhador  = null;
  broadcast({ type: 'PLAY' });
  res.json({ ok: true });
});

app.post('/api/pause', (_req, res) => {
  coletando = false;
  broadcast({ type: 'PAUSE' });
  res.json({ ok: true });
});

app.post('/api/sortear', async (_req, res) => {
  const { rows } = await pool.query(
    'SELECT nick, id_jogo FROM participantes ORDER BY RANDOM() LIMIT 1'
  );
  if (!rows.length) return res.json({ ok: false, erro: 'Lista vazia' });

  const { rows: ct } = await pool.query('SELECT COUNT(*)::int AS total FROM participantes');
  ganhador  = rows[0];
  coletando = false;

  broadcast({ type: 'GANHADOR', ganhador, total: ct[0].total });
  res.json({ ok: true, ganhador });
});

app.post('/api/limpar', async (_req, res) => {
  await pool.query('DELETE FROM participantes');
  ganhador  = null;
  coletando = true;
  broadcast({ type: 'LIMPAR' });
  res.json({ ok: true });
});

app.get('/api/participantes', async (_req, res) => {
  const { rows } = await pool.query(
    'SELECT nick, id_jogo FROM participantes ORDER BY timestamp ASC'
  );
  res.json(rows);
});

// ─── Bot Twitch ────────────────────────────────────────────────────────────────
const ID_REGEX = /\b2\d{7}\b/;

const bot = new tmi.Client({
  identity: { username: CONFIG.TWITCH_USERNAME, password: CONFIG.TWITCH_TOKEN },
  channels: [CONFIG.TWITCH_CHANNEL],
});

bot.on('message', async (_channel, tags, message, self) => {
  if (self || !coletando) return;

  const match = message.match(ID_REGEX);
  if (!match) return;

  const idJogo = match[0];
  const nick   = tags['display-name'] || tags.username;

  const result = await pool.query(
    `INSERT INTO participantes (nick, id_jogo)
     VALUES ($1, $2)
     ON CONFLICT (id_jogo) DO NOTHING`,
    [nick, idJogo]
  );

  if (result.rowCount === 0) {
    console.log(`[dup] ${idJogo} ignorado`);
    return;
  }

  const { rows: ct } = await pool.query('SELECT COUNT(*)::int AS total FROM participantes');
  broadcast({
    type: 'NOVO_PARTICIPANTE',
    participante: { nick, id_jogo: idJogo },
    total: ct[0].total,
  });
  console.log(`[+] ${nick} → ${idJogo} (total: ${ct[0].total})`);
});

bot.connect()
  .then(() => console.log(`[bot] Conectado → #${CONFIG.TWITCH_CHANNEL}`))
  .catch(err => console.error('[bot] Erro:', err));

// ─── Start ─────────────────────────────────────────────────────────────────────
initDB().then(() => {
  server.listen(CONFIG.PORT, () => {
    console.log(`[server] Porta ${CONFIG.PORT}`);
  });
}).catch(err => {
  console.error('[db] Erro fatal:', err);
  process.exit(1);
});
