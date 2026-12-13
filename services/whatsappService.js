const NodeCache = require('node-cache');
const qrcode = require('qrcode');
const pino = require('pino');
const path = require('path');
const fs = require('fs');
const mongoose = require('mongoose');
const WhatsAppSession = require('../models/WhatsAppSession');
const WhatsAppMessage = require('../models/WhatsAppMessage');

const AUTH_DIR = path.join(__dirname, '..', 'whatsapp-auth');

// Message retry counter cache outside socket to persist across reconnects
const msgRetryCounterCache = new NodeCache({ stdTTL: 86400, useClones: false });

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class WhatsAppService {
  constructor() {
    this.sock = null;
    this.status = 'initializing'; // 'initializing' | 'connecting' | 'qr_ready' | 'connected' | 'disconnected'
    this.currentQR = null;
    this.connectedPhone = null;
    this.pushName = null;
    this.hasSavedSession = false;
    this.lastError = null;

    this.socketEpoch = 0;
    this.authEpoch = 0;
    this.reconnectTimer = null;
    this.initPromise = null;
    this._baileysPromise = null;
    this.activeKeys = null;

    // In-memory message store for instant E2EE retry responses
    this.messageStore = new NodeCache({ stdTTL: 604800, maxKeys: 1000, useClones: false });
  }

  async getBaileys() {
    if (!this._baileysPromise) {
      this._baileysPromise = import('@whiskeysockets/baileys');
    }
    return this._baileysPromise;
  }

  // Wait until MongoDB Atlas connection is ready before loading auth credentials
  async waitForMongo(timeoutMs = 25000) {
    if (mongoose.connection.readyState === 1) return true;
    const start = Date.now();
    while (mongoose.connection.readyState !== 1) {
      if (Date.now() - start > timeoutMs) {
        throw new Error('Timed out waiting for MongoDB connection before initializing WhatsApp.');
      }
      await delay(250);
    }
    return true;
  }

  clearTimers() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  cleanupSocket() {
    this.socketEpoch++;
    if (this.sock) {
      const oldSock = this.sock;
      this.sock = null;
      try {
        oldSock.ev.removeAllListeners();
      } catch (e) {}
      try {
        if (oldSock.ws && typeof oldSock.ws.close === 'function') {
          oldSock.ws.close();
        }
      } catch (e) {}
      try {
        oldSock.end(undefined);
      } catch (e) {}
    }
  }

  scheduleReconnect(delayMs = 3000) {
    this.clearTimers();
    const scheduledEpoch = this.socketEpoch;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (scheduledEpoch !== this.socketEpoch) return;
      this.init(true).catch((err) => {
        console.error('[WhatsApp] Scheduled reconnect error:', err.message);
      });
    }, delayMs);
  }

  // Direct, atomic MongoDB-backed auth state (eliminates Render ephemeral disk races)
  async useMongoAuthState(baileys, epoch) {
    const { BufferJSON, initAuthCreds, proto } = baileys;
    const docs = await WhatsAppSession.find({}).lean();
    const memStore = new Map();
    for (const doc of docs) {
      if (doc.key === 'creds.json' || doc.key.startsWith('k|')) {
        memStore.set(doc.key, doc.data);
      }
    }

    let creds;
    const rawCreds = memStore.get('creds.json');
    if (rawCreds) {
      try {
        creds = JSON.parse(rawCreds, BufferJSON.reviver);
      } catch (e) {
        console.warn('[WhatsApp] Stored creds.json was unreadable, starting fresh creds.');
        creds = initAuthCreds();
      }
    } else {
      creds = initAuthCreds();
    }

    let writeQueue = Promise.resolve();
    const enqueueWrite = (fn) => {
      writeQueue = writeQueue
        .then(async () => {
          if (epoch !== this.authEpoch) return;
          await fn();
        })
        .catch((err) => {
          console.error('[WhatsApp] Auth write error:', err.message);
        });
      return writeQueue;
    };

    const keyName = (type, id) => `k|${type}|${id}`;

    const saveCreds = async () => {
      if (epoch !== this.authEpoch) return;
      const serialized = JSON.stringify(creds, BufferJSON.replacer);
      memStore.set('creds.json', serialized);
      return enqueueWrite(async () => {
        if (epoch !== this.authEpoch) return;
        await WhatsAppSession.findOneAndUpdate(
          { key: 'creds.json' },
          { key: 'creds.json', data: serialized, updatedAt: new Date() },
          { upsert: true }
        );
      });
    };

    const parseKeyValue = (type, raw) => {
      if (!raw) return null;
      let value = JSON.parse(raw, BufferJSON.reviver);
      if (type === 'app-state-sync-key' && value) {
        value = proto.Message.AppStateSyncKeyData.fromObject(value);
      }
      return value;
    };

    const keys = {
      get: async (type, ids) => {
        const data = {};
        for (const id of ids) {
          const raw = memStore.get(keyName(type, id));
          const value = parseKeyValue(type, raw);
          if (value !== null && value !== undefined) {
            data[id] = value;
          }
        }
        return data;
      },
      set: async (data) => {
        if (epoch !== this.authEpoch) return;
        const ops = [];
        for (const category in data) {
          const entries = data[category];
          for (const id in entries) {
            const value = entries[id];
            const k = keyName(category, id);
            if (value !== null && value !== undefined) {
              const serialized = JSON.stringify(value, BufferJSON.replacer);
              memStore.set(k, serialized);
              ops.push({
                updateOne: {
                  filter: { key: k },
                  update: { $set: { key: k, data: serialized, updatedAt: new Date() } },
                  upsert: true
                }
              });
            } else {
              memStore.delete(k);
              ops.push({
                deleteOne: { filter: { key: k } }
              });
            }
          }
        }
        if (ops.length > 0) {
          await enqueueWrite(async () => {
            if (epoch !== this.authEpoch) return;
            await WhatsAppSession.bulkWrite(ops, { ordered: false });
          });
        }
      },
      clear: async () => {
        if (epoch !== this.authEpoch) return;
        for (const k of Array.from(memStore.keys())) {
          if (k.startsWith('k|')) memStore.delete(k);
        }
        await enqueueWrite(async () => {
          if (epoch !== this.authEpoch) return;
          await WhatsAppSession.deleteMany({ key: { $regex: /^k\|/ } });
        });
      },
      list: async function* (type) {
        const prefix = `k|${type}|`;
        for (const [k, raw] of memStore.entries()) {
          if (k.startsWith(prefix)) {
            const id = k.slice(prefix.length);
            const value = parseKeyValue(type, raw);
            if (value !== null && value !== undefined) {
              yield [id, value];
            }
          }
        }
      },
      listIds: async function* (type) {
        const prefix = `k|${type}|`;
        for (const k of memStore.keys()) {
          if (k.startsWith(prefix)) {
            yield k.slice(prefix.length);
          }
        }
      }
    };

    return {
      state: { creds, keys },
      saveCreds,
      hasSession: Boolean(creds?.me?.id)
    };
  }

  // Initialize or re-initialize Baileys connection (serialized, single active socket)
  async init(force = false) {
    if (this.initPromise && !force) {
      return this.initPromise;
    }
    if (this.initPromise && force) {
      try {
        await this.initPromise;
      } catch (e) {}
    }

    this.initPromise = this._doInit();
    try {
      return await this.initPromise;
    } finally {
      this.initPromise = null;
    }
  }

  async _doInit() {
    this.clearTimers();
    this.cleanupSocket();

    const myEpoch = this.socketEpoch;
    const myAuthEpoch = this.authEpoch;

    try {
      this.status = 'initializing';
      this.currentQR = null;
      await this.waitForMongo(25000);
      if (myEpoch !== this.socketEpoch || myAuthEpoch !== this.authEpoch) return;

      if (fs.existsSync(AUTH_DIR)) {
        try { fs.rmSync(AUTH_DIR, { recursive: true, force: true }); } catch (e) {}
      }

      const baileys = await this.getBaileys();
      const {
        default: makeWASocket,
        DisconnectReason,
        Browsers,
        fetchLatestBaileysVersion,
        makeCacheableSignalKeyStore,
        proto
      } = baileys;

      const { state, saveCreds, hasSession } = await this.useMongoAuthState(baileys, myAuthEpoch);
      if (myEpoch !== this.socketEpoch || myAuthEpoch !== this.authEpoch) return;

      this.hasSavedSession = hasSession;
      this.status = 'connecting';

      const { version } = await fetchLatestBaileysVersion().catch(() => ({
        version: [2, 3000, 1058448691]
      }));
      if (myEpoch !== this.socketEpoch || myAuthEpoch !== this.authEpoch) return;

      const logger = pino({ level: 'silent' });
      const cachedKeys = makeCacheableSignalKeyStore(state.keys, logger);
      this.activeKeys = cachedKeys;

      const sock = makeWASocket({
        version,
        logger,
        auth: {
          creds: state.creds,
          keys: cachedKeys
        },
        msgRetryCounterCache,
        getMessage: async (key) => {
          if (key?.id) {
            const memMsg = this.messageStore.get(key.id);
            if (memMsg) {
              return memMsg;
            }
            try {
              const stored = await WhatsAppMessage.findOne({ messageId: key.id });
              if (stored && stored.messageBase64) {
                const decoded = proto.Message.decode(Buffer.from(stored.messageBase64, 'base64'));
                this.messageStore.set(key.id, decoded);
                return decoded;
              }
            } catch (dbErr) {
              console.error(`[WhatsApp] Error retrieving message ${key.id} from MongoDB:`, dbErr.message);
            }
          }
          return undefined;
        },
        browser: Browsers.macOS('Chrome'),
        syncFullHistory: false,
        generateHighQualityLinkPreview: false,
        enableAutoSessionRecreation: true,
        enableRecentMessageCache: true,
        markOnlineOnConnect: true,
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 60000
      });

      if (myEpoch !== this.socketEpoch) {
        try { sock.end(undefined); } catch (e) {}
        return;
      }
      this.sock = sock;

      sock.ev.on('creds.update', async (update) => {
        if (myEpoch !== this.socketEpoch || myAuthEpoch !== this.authEpoch) return;
        if (update && typeof update === 'object' && update !== state.creds) {
          Object.assign(state.creds, update);
        }
        await saveCreds();
        if (state.creds?.me?.id) {
          this.hasSavedSession = true;
        }
      });

      sock.ev.on('connection.update', async (update) => {
        if (myEpoch !== this.socketEpoch) return;
        const { connection, lastDisconnect, qr, isNewLogin } = update;

        if (isNewLogin) {
          this.currentQR = null;
          this.status = 'connecting';
        }

        if (qr) {
          try {
            const qrUrl = await qrcode.toDataURL(qr, {
              margin: 2,
              scale: 8,
              color: {
                dark: '#0B5240',
                light: '#FFFFFF'
              }
            });
            if (myEpoch !== this.socketEpoch) return;
            this.currentQR = qrUrl;
            this.status = 'qr_ready';
            this.connectedPhone = null;
            this.pushName = null;
            this.lastError = null;
            console.log('[WhatsApp] Active QR code generated and ready for pairing.');
          } catch (qrErr) {
            console.error('[WhatsApp] Error generating QR data URL:', qrErr);
          }
        }

        if (connection === 'close') {
          if (myEpoch !== this.socketEpoch) return;
          const statusCode = lastDisconnect?.error?.output?.statusCode;
          const errMessage = lastDisconnect?.error?.message || '';
          console.log(`[WhatsApp] Connection closed (status: ${statusCode}, reason: ${errMessage})`);

          if (
            statusCode === DisconnectReason.loggedOut ||
            statusCode === DisconnectReason.forbidden ||
            statusCode === DisconnectReason.multideviceMismatch ||
            statusCode === 401
          ) {
            console.log('[WhatsApp] Session logged out or rejected. Clearing auth and generating fresh QR...');
            this.status = 'disconnected';
            this.currentQR = null;
            this.connectedPhone = null;
            this.pushName = null;
            this.hasSavedSession = false;
            this.lastError = 'WhatsApp account was unlinked. Please scan the new QR code.';
            await this.clearAuth();
            if (myEpoch === this.socketEpoch) {
              this.scheduleReconnect(800);
            }
          } else if (statusCode === DisconnectReason.connectionReplaced || statusCode === 440) {
            console.warn('[WhatsApp] Connection replaced (440) by another instance. Staying idle.');
            this.cleanupSocket();
            this.status = 'disconnected';
            this.currentQR = null;
            this.connectedPhone = null;
            this.pushName = null;
            this.lastError = 'Session was opened in another server instance. Click Reconnect to resume here.';
          } else if (statusCode === DisconnectReason.restartRequired || statusCode === 515) {
            console.log('[WhatsApp] Stream restart required (515). Reconnecting immediately...');
            this.status = 'connecting';
            this.currentQR = null;
            this.lastError = null;
            this.scheduleReconnect(250);
          } else {
            this.status = 'connecting';
            this.currentQR = null;
            this.scheduleReconnect(3000);
          }
        } else if (connection === 'open') {
          if (myEpoch !== this.socketEpoch) return;
          this.status = 'connected';
          this.currentQR = null;
          this.lastError = null;
          this.hasSavedSession = true;

          const rawId = sock.user?.id || state.creds?.me?.id || '';
          this.connectedPhone = rawId.split(':')[0] || rawId.split('@')[0];
          this.pushName = sock.user?.name || sock.user?.verifiedName || state.creds?.me?.name || 'Sri Sai Durga Diagnostics';

          await saveCreds();
          console.log(`[WhatsApp] Successfully connected! Phone: ${this.connectedPhone}, Name: ${this.pushName}`);
        }
      });
    } catch (err) {
      console.error('[WhatsApp] Initialization error:', err);
      if (myEpoch === this.socketEpoch) {
        this.status = 'disconnected';
        this.lastError = err.message;
      }
    }
  }

  async clearAuth() {
    this.authEpoch++;
    this.activeKeys = null;
    try {
      if (fs.existsSync(AUTH_DIR)) {
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
      }
      if (mongoose.connection.readyState === 1) {
        await WhatsAppSession.deleteMany({});
        await WhatsAppMessage.deleteMany({});
      }
      this.messageStore.flushAll();
      this.hasSavedSession = false;
      this.connectedPhone = null;
      this.pushName = null;
      this.currentQR = null;
      console.log('[WhatsApp] Auth sessions and message caches wiped atomically.');
    } catch (err) {
      console.error('[WhatsApp] Error clearing auth:', err.message);
    }
  }

  async waitForReadyState(timeoutMs = 5000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (this.status === 'connected' || (this.status === 'qr_ready' && this.currentQR)) {
        return;
      }
      await delay(200);
    }
  }

  async waitUntilConnected(timeoutMs = 15000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (this.status === 'connected' && this.sock) return true;
      if (this.status === 'qr_ready') return false;
      await delay(250);
    }
    return this.status === 'connected' && Boolean(this.sock);
  }

  async disconnect() {
    this.clearTimers();
    const oldSock = this.sock;
    this.socketEpoch++;
    this.sock = null;

    if (oldSock) {
      try { oldSock.ev.removeAllListeners(); } catch (e) {}
      try {
        await Promise.race([
          oldSock.logout(),
          delay(2500)
        ]);
      } catch (e) {
        try { oldSock.end(undefined); } catch (e2) {}
      }
    }

    await this.clearAuth();
    this.status = 'connecting';
    this.lastError = null;

    this.init(true).catch((err) => {
      console.error('[WhatsApp] Post-disconnect init error:', err.message);
    });
    await this.waitForReadyState(5000);

    return {
      success: true,
      message: 'WhatsApp unlinked successfully. Scan the new QR code to pair.',
      ...this.getStatus()
    };
  }

  async reconnect() {
    if (this.status === 'connected' && this.sock) {
      return this.getStatus();
    }
    this.lastError = null;
    this.init(true).catch((err) => {
      console.error('[WhatsApp] Reconnect init error:', err.message);
    });
    await this.waitForReadyState(5000);
    return this.getStatus();
  }

  async normalizeJid(phone) {
    if (!phone) throw new Error('Phone number is required');
    let clean = String(phone).replace(/\D/g, '');
    if (clean.startsWith('0')) {
      clean = clean.replace(/^0+/, '');
    }
    if (clean.length === 10) {
      clean = '91' + clean;
    }
    if (clean.length < 10 || clean.length > 15) {
      throw new Error(`Invalid phone number: ${phone}. Please enter a valid mobile number.`);
    }
    const { jidNormalizedUser } = await this.getBaileys();
    return jidNormalizedUser(`${clean}@s.whatsapp.net`);
  }

  async purgeRecipientSignalSession(jid) {
    try {
      const user = jid.split('@')[0].split(':')[0];
      const docs = await WhatsAppSession.find({
        key: { $regex: new RegExp(`^k\\|(session|device-list)\\|${user}`) }
      }).lean();
      if (docs.length > 0 && this.activeKeys) {
        const removals = {};
        for (const d of docs) {
          const [, type, id] = d.key.split('|');
          if (!removals[type]) removals[type] = {};
          removals[type][id] = null;
        }
        await this.activeKeys.set(removals);
        console.log(`[WhatsApp] Purged ${docs.length} stale signal/device key(s) for ${user}.`);
      }
    } catch (e) {
      console.warn('[WhatsApp] Could not purge recipient signal session:', e.message);
    }
  }

  async sendPdfDocument(phone, pdfBufferOrBase64, fileName = 'Report.pdf', caption = '') {
    let currentStep = 'waitUntilConnected';
    try {
      if (this.status !== 'connected' || !this.sock) {
        if (this.status === 'disconnected' && this.hasSavedSession) {
          this.init(true).catch(() => {});
        }
        if (this.initPromise) {
          try { await this.initPromise; } catch (e) {}
        }
        const ready = await this.waitUntilConnected(15000);
        if (!ready || this.status !== 'connected' || !this.sock) {
          throw new Error('WhatsApp is not linked or still connecting. Please scan the QR code or wait a moment.');
        }
      }

      const { proto, jidNormalizedUser } = await this.getBaileys();
      currentStep = 'normalizeJid';
      let jid = await this.normalizeJid(phone);

      currentStep = 'onWhatsApp';
      try {
        const existsResult = await this.sock.onWhatsApp(jid);
        if (Array.isArray(existsResult) && existsResult.length > 0) {
          if (!existsResult[0]?.exists) {
            throw new Error(`The mobile number ${phone} is not registered on WhatsApp.`);
          }
          if (existsResult[0].jid && existsResult[0].jid.endsWith('@s.whatsapp.net')) {
            jid = jidNormalizedUser(existsResult[0].jid);
          }
        }
      } catch (verifyErr) {
        if (verifyErr.message.includes('not registered on WhatsApp')) {
          throw verifyErr;
        }
        console.warn('[WhatsApp] onWhatsApp verification warning (continuing):', verifyErr.message);
      }

      currentStep = 'preparePdfBuffer';
      let pdfBuffer;
      if (Buffer.isBuffer(pdfBufferOrBase64)) {
        pdfBuffer = pdfBufferOrBase64;
      } else if (typeof pdfBufferOrBase64 === 'string') {
        const base64Data = pdfBufferOrBase64.replace(/^data:[^;]+;base64,/, '');
        pdfBuffer = Buffer.from(base64Data, 'base64');
      } else {
        throw new Error('Invalid PDF document data');
      }

      if (!pdfBuffer || pdfBuffer.length === 0) {
        throw new Error('PDF document is empty');
      }

      const safeFileName = (fileName || 'Report.pdf').replace(/[^a-zA-Z0-9._-]/g, '_');
      const finalFileName = safeFileName.endsWith('.pdf') ? safeFileName : `${safeFileName}.pdf`;

      console.log(`[WhatsApp] Sending PDF (${(pdfBuffer.length / 1024).toFixed(1)} KB) to ${jid}...`);

      const payload = {
        document: pdfBuffer,
        mimetype: 'application/pdf',
        fileName: finalFileName,
        caption: String(caption || 'Your medical test report from Sri Sai Durga Diagnostics.')
      };

      currentStep = 'sendMessage';
      let result;
      try {
        result = await this.sock.sendMessage(jid, payload);
      } catch (sendErr) {
        const msg = (sendErr?.message || '').toLowerCase();
        if (msg.includes('connection closed') || msg.includes('timed out') || msg.includes('not open')) {
          console.warn('[WhatsApp] Socket dropped mid-send, waiting for reconnect to retry...');
          const reconnected = await this.waitUntilConnected(10000);
          if (!reconnected || !this.sock) throw sendErr;
          result = await this.sock.sendMessage(jid, payload);
        } else if (msg.includes('bad-request') || msg.includes('session')) {
          console.warn('[WhatsApp] Session/bad-request error, purging recipient keys & retrying once...');
          await this.purgeRecipientSignalSession(jid);
          await delay(600);
          result = await this.sock.sendMessage(jid, payload);
        } else {
          throw sendErr;
        }
      }

      currentStep = 'persistMessage';
      if (result?.key?.id && result?.message) {
        this.messageStore.set(result.key.id, result.message);
        try {
          const rawBytes = proto.Message.encode(result.message).finish();
          await WhatsAppMessage.findOneAndUpdate(
            { messageId: result.key.id },
            {
              messageId: result.key.id,
              remoteJid: jid,
              messageBase64: Buffer.from(rawBytes).toString('base64'),
              createdAt: new Date()
            },
            { upsert: true }
          );
        } catch (dbErr) {
          console.error('[WhatsApp] Failed to persist message in MongoDB:', dbErr.message);
        }
      }

      console.log(`[WhatsApp] PDF sent successfully! Message ID: ${result?.key?.id}`);
      return {
        success: true,
        messageId: result?.key?.id,
        recipient: jid,
        fileName: finalFileName
      };
    } catch (err) {
      err.step = err.step || currentStep;
      throw err;
    }
  }

  getStatus() {
    return {
      status: this.status,
      connected: this.status === 'connected',
      hasSession: this.hasSavedSession,
      phone: this.connectedPhone,
      pushName: this.pushName,
      qr: this.currentQR,
      lastError: this.lastError,
      nodeVersion: process.version,
      baileysVersion: '7.2.1'
    };
  }
}

// Export singleton instance
const whatsappService = new WhatsAppService();
module.exports = whatsappService;
