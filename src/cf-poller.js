import { ingestRawEmail } from './ingest.js';
import { normalizeAddress } from './db.js';

/**
 * Polls a Cloudflare Worker KV queue over standard HTTPS (port 443).
 * Default interval is 95s (~909 list() ops/day) so it stays safely within
 * Cloudflare KV Free tier's 1,000 list() operations/day limit, while also
 * exposing pullNow() for instant on-demand sync when the user clicks Refresh.
 */
class CloudflarePullPoller {
  constructor() {
    this.timer = null;
    this.running = false;
    this.lastSyncAt = null;
    this.lastError = null;
    this.ingestedCount = 0;
    this.db = null;
    this.config = null;
    this.inFlight = null;
  }

  getStatus() {
    return {
      running: this.running,
      lastSyncAt: this.lastSyncAt,
      lastError: this.lastError,
      ingestedCount: this.ingestedCount,
    };
  }

  async pullNow() {
    if (!this.db || !this.config) return this.getStatus();
    if (this.inFlight) return this.inFlight;

    this.inFlight = (async () => {
      try {
        const settings = await this.db.getSettings();
        const base = (settings.cf_pull_url || '').trim().replace(/\/+$/, '');
        if (!base) {
          this.stop();
          return this.getStatus();
        }
        const res = await fetch(`${base}/pull`, {
          headers: { 'X-Webhook-Secret': this.config.webhookSecret },
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} ao consultar ${base}/pull`);
        }
        const data = await res.json();
        const items = Array.isArray(data.items) ? data.items : [];
        const ackIds = [];

        for (const item of items) {
          if (!item.rawBase64) continue;
          const rawBuffer = Buffer.from(item.rawBase64, 'base64');
          await ingestRawEmail({
            db: this.db,
            rawBuffer,
            envelopeRecipients: item.to ? [normalizeAddress(item.to)] : [],
            envelopeFrom: item.from ? normalizeAddress(item.from) : '',
            source: 'cloudflare-pull',
            authStatus: { cloudflareWorker: true },
          });
          ackIds.push(item.id);
          this.ingestedCount += 1;
        }

        if (ackIds.length > 0) {
          await fetch(`${base}/ack`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Webhook-Secret': this.config.webhookSecret,
            },
            body: JSON.stringify({ ids: ackIds }),
          });
        }

        this.lastSyncAt = Date.now();
        this.lastError = null;
      } catch (err) {
        this.lastError = err.message;
      } finally {
        this.inFlight = null;
      }
      return this.getStatus();
    })();

    return this.inFlight;
  }

  async start({ db, config, intervalMs = 95000 }) {
    this.stop();
    this.db = db;
    this.config = config;
    const settings = await db.getSettings();
    const pullUrl = (settings.cf_pull_url || '').trim().replace(/\/+$/, '');
    if (!pullUrl) return;

    this.running = true;
    this.lastError = null;

    this.pullNow();
    this.timer = setInterval(() => this.pullNow(), intervalMs);
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.running = false;
  }
}

export const cfPoller = new CloudflarePullPoller();
