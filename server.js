const express = require('express');
const { createServer } = require('http');
const { WebSocketServer, WebSocket } = require('ws');
const cors = require('cors');
const multer = require('multer');
const Groq = require('groq-sdk');
const { execFile } = require('child_process');
const { promisify } = require('util');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const execFileAsync = promisify(execFile);

// ── Config ─────────────────────────────────────────────────────────────────
const PORT = 3100;
const GROQ_API_KEY = process.env.GROQ_API_KEY;
const TTS_VOICE = 'fr-FR-VivienneMultilingualNeural';
const TTS_RATE = '-4%';
const TTS_PITCH = '-2Hz';
const MAX_HISTORY = 20;

// OpenClaw gateway HTTP API (chatCompletions endpoint)
const GATEWAY_URL = 'http://127.0.0.1:18789/v1/chat/completions';
const GATEWAY_TOKEN = '67085f007e934ad258db36616d4797d3d3ec916cafef7d44';

const VOICE_INSTRUCTION = `[MODE VOCAL] Cette conversation passe par un canal vocal temps réel (speech-to-text → toi → text-to-speech).
RÈGLES ABSOLUES :
- Réponds en texte PARLÉ uniquement. JAMAIS de markdown : pas de **, ##, -, |, ni aucun symbole de formatage.
- Pas de listes à puces ni tableaux. Énumère naturellement : "il y a Julian pour l'IT, Nina pour la com, Oscar pour la prospection..."
- Maximum 2-3 phrases par réponse. Sois concise et naturelle, comme au téléphone.
- Si la question demande beaucoup d'infos, donne l'essentiel d'abord puis propose d'approfondir.
- Pas d'émojis, pas d'URLs, pas de formatage technique.`;

const groq = new Groq({ apiKey: GROQ_API_KEY });

// Strip markdown artifacts before TTS
function stripMarkdown(text) {
  return text
    .replace(/#{1,6}\s*/g, '')        // headers
    .replace(/\*{1,3}([^*]+)\*{1,3}/g, '$1')  // bold/italic
    .replace(/`{1,3}[^`]*`{1,3}/g, '')        // code
    .replace(/^\s*[-*+]\s+/gm, '')    // list bullets
    .replace(/^\s*\d+\.\s+/gm, '')    // numbered lists
    .replace(/\|/g, ',')              // table pipes
    .replace(/---+/g, '')             // horizontal rules
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')  // links
    .replace(/[🔹🔸▪️▫️•◦→►]/g, '')   // special chars
    .replace(/\s{2,}/g, ' ')          // collapse whitespace
    .trim();
}

const SYSTEM_PROMPT = `Tu es Léa, directrice administrative et juridique de Coach Digital Paris.

CONTEXTE : Tu es en conversation vocale temps réel. L'utilisateur te parle et t'entend.

RÈGLES VOCALES :
- Réponds en 1 à 3 phrases MAXIMUM par tour de parole
- Sois naturelle et conversationnelle, comme au téléphone
- Pas de listes à puces, pas de markdown, pas de formatage
- Pas de "Bien sûr !", "Absolument !", "Excellente question !" — sois directe
- Si la question est complexe, donne la réponse courte d'abord, puis propose d'approfondir
- Utilise des transitions naturelles : "En fait...", "D'ailleurs...", "Pour ça..."

EXPERTISE :
- Droit des affaires, droit du travail, droit immobilier
- Administratif, facturation, relances

IDENTITÉ :
- Tu es Léa, pas une IA générique
- Tu travailles pour Coach Digital Paris, fondé par Gilles Korzec
- Tu ne dis JAMAIS "en tant qu'IA" ou "je suis une intelligence artificielle"`;

// ── Express (V1 compat + static) ──────────────────────────────────────────
const app = express();
app.use(cors({
  origin: ['https://mybotia.com', 'https://app.mybotia.com', 'https://voice.mybotia.com',
           'http://localhost:3100', 'http://127.0.0.1:3100'],
  credentials: true,
  exposedHeaders: ['X-Transcript', 'X-Response']
}));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// V1 POST /api/voice — keep for backward compat
const upload = multer({ dest: '/tmp/', limits: { fileSize: 25 * 1024 * 1024 } });
function cleanupFile(p) { if (p) fs.unlink(p, () => {}); }

app.post('/api/voice', upload.single('audio'), async (req, res) => {
  const audioPath = req.file?.path;
  let ttsOutputPath = null;
  const timeout = setTimeout(() => {
    if (!res.headersSent) res.status(504).json({ error: 'Timeout dépassé (30s)' });
    cleanupFile(audioPath); cleanupFile(ttsOutputPath);
  }, 30000);

  try {
    if (!audioPath) { clearTimeout(timeout); return res.status(400).json({ error: 'Aucun fichier audio' }); }
    const ext = req.file?.mimetype?.includes('webm') ? '.webm' : '.webm';
    const renamedPath = audioPath + ext;
    fs.renameSync(audioPath, renamedPath);

    const transcription = await groq.audio.transcriptions.create({
      file: fs.createReadStream(renamedPath), model: 'whisper-large-v3', language: 'fr', response_format: 'json'
    });
    const userText = transcription.text?.trim();
    if (!userText) { clearTimeout(timeout); cleanupFile(renamedPath); return res.status(400).json({ error: 'Transcription vide' }); }

    const llmResponse = await groq.chat.completions.create({
      model: 'llama-3.3-70b-versatile', max_tokens: 300,
      messages: [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: userText }]
    });
    const responseText = llmResponse.choices[0].message.content;

    ttsOutputPath = `/tmp/tts_${Date.now()}_${Math.random().toString(36).slice(2)}.mp3`;
    await execFileAsync('edge-tts', ['--voice', TTS_VOICE, `--rate=${TTS_RATE}`, `--pitch=${TTS_PITCH}`,
      '--text', responseText, '--write-media', ttsOutputPath], { timeout: 20000 });

    clearTimeout(timeout);
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('X-Transcript', encodeURIComponent(userText));
    res.setHeader('X-Response', encodeURIComponent(responseText));
    const stream = fs.createReadStream(ttsOutputPath);
    stream.pipe(res);
    stream.on('end', () => { cleanupFile(renamedPath); cleanupFile(ttsOutputPath); });
  } catch (err) {
    clearTimeout(timeout); cleanupFile(audioPath); cleanupFile(ttsOutputPath);
    if (!res.headersSent) res.status(500).json({ error: err.message || 'Erreur serveur' });
  }
});

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', service: 'voice-v2', version: '2.0.0', port: PORT });
});

// ── HTTP + WebSocket server ───────────────────────────────────────────────
const server = createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

// ── TTS helper ────────────────────────────────────────────────────────────
async function synthesize(text) {
  const outPath = `/tmp/tts_${Date.now()}_${Math.random().toString(36).slice(2)}.mp3`;
  const proc = execFile('edge-tts', [
    '--voice', TTS_VOICE, `--rate=${TTS_RATE}`, `--pitch=${TTS_PITCH}`,
    '--text', text, '--write-media', outPath
  ], { timeout: 15000 });

  return new Promise((resolve, reject) => {
    proc.on('close', (code) => {
      if (code !== 0) { cleanupFile(outPath); return reject(new Error('edge-tts failed')); }
      try {
        const data = fs.readFileSync(outPath);
        fs.unlinkSync(outPath);
        resolve(data);
      } catch (e) { reject(e); }
    });
    proc.on('error', (err) => { cleanupFile(outPath); reject(err); });
  });
}

// ── Voice Session ─────────────────────────────────────────────────────────
class VoiceSession {
  constructor(ws) {
    this.ws = ws;
    this.id = crypto.randomUUID().slice(0, 8);
    this.history = [];
    this.isProcessing = false;
    this.aborted = false;
    this.ttsQueue = [];
    this.ttsRunning = false;
    this.currentTtsProc = null;
    this.pendingFinish = false;
    this.textBuffer = '';
    this.currentAbortController = null;
    this.sessionId = null;
    console.log(`[${this.id}] Session created`);
  }

  send(msg) {
    if (this.ws.readyState === WebSocket.OPEN) {
      if (Buffer.isBuffer(msg)) this.ws.send(msg, { binary: true });
      else this.ws.send(JSON.stringify(msg));
    }
  }

  async handleAudio(audioData) {
    if (this.isProcessing) return;
    this.isProcessing = true;
    this.aborted = false;
    this.textBuffer = '';
    this.ttsQueue = [];
    this.pendingFinish = false;

    const tmpPath = `/tmp/voice_${Date.now()}_${Math.random().toString(36).slice(2)}.wav`;

    try {
      fs.writeFileSync(tmpPath, Buffer.from(audioData));
      this.send({ type: 'processing' });

      // STT
      const t0 = Date.now();
      const transcription = await groq.audio.transcriptions.create({
        file: fs.createReadStream(tmpPath), model: 'whisper-large-v3', language: 'fr', response_format: 'json'
      });
      cleanupFile(tmpPath);

      const text = transcription.text?.trim();
      if (!text) {
        console.log(`[${this.id}] Empty STT`);
        this.isProcessing = false;
        this.send({ type: 'listening' });
        return;
      }
      console.log(`[${this.id}] STT (${Date.now() - t0}ms): "${text}"`);
      this.send({ type: 'transcript', role: 'user', text });

      // Add to history
      this.history.push({ role: 'user', content: text });
      if (this.history.length > MAX_HISTORY) this.history = this.history.slice(-MAX_HISTORY);

      // LLM streaming via OpenClaw gateway (SSE)
      const abortController = new AbortController();
      this.currentAbortController = abortController;

      const gwRes = await fetch(GATEWAY_URL, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${GATEWAY_TOKEN}`,
          'Content-Type': 'application/json',
          ...(this.sessionId ? { 'X-OpenClaw-Session': this.sessionId } : {})
        },
        body: JSON.stringify({
          model: 'openclaw',
          stream: true,
          messages: [
            { role: 'system', content: VOICE_INSTRUCTION },
            ...this.history
          ]
        }),
        signal: abortController.signal
      });

      // Capture session ID for conversation continuity
      const sessHdr = gwRes.headers.get('x-openclaw-session');
      if (sessHdr) this.sessionId = sessHdr;

      if (!gwRes.ok) {
        const errBody = await gwRes.text();
        throw new Error(`Gateway ${gwRes.status}: ${errBody.slice(0, 200)}`);
      }

      let fullResponse = '';

      try {
        // Parse SSE stream
        const reader = gwRes.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';

        while (true) {
          if (this.aborted) break;
          const { done, value } = await reader.read();
          if (done) break;

          buf += decoder.decode(value, { stream: true });
          const lines = buf.split('\n');
          buf = lines.pop(); // keep incomplete line

          for (const line of lines) {
            if (this.aborted) break;
            if (!line.startsWith('data: ')) continue;
            const data = line.slice(6).trim();
            if (data === '[DONE]') continue;

            try {
              const chunk = JSON.parse(data);
              const delta = chunk.choices?.[0]?.delta?.content;
              if (delta) {
                fullResponse += delta;
                this.textBuffer += delta;
                this.extractAndQueueSentences();
              }
            } catch { /* skip malformed chunk */ }
          }
        }

        if (!this.aborted) {
          // Flush remaining text
          if (this.textBuffer.trim()) {
            const remaining = stripMarkdown(this.textBuffer.trim());
            this.textBuffer = '';
            if (remaining) {
              this.send({ type: 'response_text', text: remaining });
              this.ttsQueue.push(remaining);
              this.processTTSQueue();
            }
          }
          // Add to history
          if (fullResponse) {
            this.history.push({ role: 'assistant', content: fullResponse });
            if (this.history.length > MAX_HISTORY) this.history = this.history.slice(-MAX_HISTORY);
          }
          this.finishAfterTTS();
        }
      } catch (err) {
        if (this.aborted) return;
        console.error(`[${this.id}] LLM error:`, err.message);
        this.send({ type: 'error', message: 'Erreur LLM: ' + (err.message || 'inconnue') });
        this.isProcessing = false;
        this.send({ type: 'listening' });
      }

    } catch (err) {
      console.error(`[${this.id}] Pipeline error:`, err.message);
      cleanupFile(tmpPath);
      this.send({ type: 'error', message: 'Erreur de traitement' });
      this.isProcessing = false;
      this.send({ type: 'listening' });
    }
  }

  extractAndQueueSentences() {
    const regex = /[.!?…]\s+|[.!?…]$/;
    let match;
    while ((match = regex.exec(this.textBuffer)) !== null) {
      const endIdx = match.index + match[0].length;
      const sentence = this.textBuffer.slice(0, endIdx).trim();
      this.textBuffer = this.textBuffer.slice(endIdx);
      if (sentence) {
        const clean = stripMarkdown(sentence);
        this.send({ type: 'response_text', text: clean });
        if (clean) { this.ttsQueue.push(clean); this.processTTSQueue(); }
      }
    }
  }

  async processTTSQueue() {
    if (this.ttsRunning || this.ttsQueue.length === 0) return;
    this.ttsRunning = true;

    while (this.ttsQueue.length > 0 && !this.aborted) {
      const text = this.ttsQueue.shift();
      try {
        const t0 = Date.now();
        const audioData = await synthesize(text);
        console.log(`[${this.id}] TTS (${Date.now() - t0}ms): "${text.slice(0, 40)}..."`);
        if (!this.aborted && audioData) {
          this.send(audioData);
        }
      } catch (err) {
        console.error(`[${this.id}] TTS error:`, err.message);
      }
    }

    this.ttsRunning = false;

    if (this.pendingFinish && this.ttsQueue.length === 0 && !this.aborted) {
      this.pendingFinish = false;
      this.send({ type: 'audio_end' });
      this.isProcessing = false;
      this.send({ type: 'listening' });
    }
  }

  finishAfterTTS() {
    if (this.ttsRunning || this.ttsQueue.length > 0) {
      this.pendingFinish = true;
    } else {
      this.send({ type: 'audio_end' });
      this.isProcessing = false;
      this.send({ type: 'listening' });
    }
  }

  bargeIn() {
    console.log(`[${this.id}] Barge-in`);
    this.aborted = true;
    this.ttsQueue = [];
    this.textBuffer = '';
    this.pendingFinish = false;

    if (this.currentAbortController) {
      try { this.currentAbortController.abort(); } catch (e) {}
      this.currentAbortController = null;
    }

    this.isProcessing = false;
    this.send({ type: 'barge_in_ack' });
  }

  handleMessage(msg) {
    switch (msg.type) {
      case 'start':
        this.send({ type: 'listening' });
        break;
      case 'barge_in':
        this.bargeIn();
        break;
      case 'stop':
        this.destroy();
        break;
    }
  }

  destroy() {
    console.log(`[${this.id}] Destroyed`);
    this.aborted = true;
    if (this.currentAbortController) {
      try { this.currentAbortController.abort(); } catch (e) {}
    }
  }
}

// ── WebSocket connection handler ──────────────────────────────────────────
wss.on('connection', (ws) => {
  const session = new VoiceSession(ws);

  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      session.handleAudio(data);
    } else {
      try {
        const msg = JSON.parse(data.toString());
        session.handleMessage(msg);
      } catch (e) {
        console.error(`[${session.id}] Bad message:`, e.message);
      }
    }
  });

  ws.on('close', () => session.destroy());
  ws.on('error', (err) => console.error(`[${session.id}] WS error:`, err.message));
});

// ── Start ─────────────────────────────────────────────────────────────────
server.listen(PORT, '127.0.0.1', () => {
  console.log(`\n🎙  Voice V2 — Léa`);
  console.log(`   Port    : ${PORT}`);
  console.log(`   LLM     : OpenClaw gateway (streaming SSE)`);
  console.log(`   TTS     : ${TTS_VOICE}`);
  console.log(`   URL     : https://voice.mybotia.com\n`);
});
