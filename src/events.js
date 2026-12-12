/**
 * Lightweight Server-Sent Events (SSE) broadcaster keyed by user ID.
 */
class MailEventBus {
  constructor() {
    this.clients = new Map(); // userId -> Set<res>
  }

  subscribe(userId, res) {
    if (!this.clients.has(userId)) {
      this.clients.set(userId, new Set());
    }
    this.clients.get(userId).add(res);

    res.on('close', () => {
      const set = this.clients.get(userId);
      if (set) {
        set.delete(res);
        if (set.size === 0) this.clients.delete(userId);
      }
    });
  }

  emitToUser(userId, eventName, payload) {
    const set = this.clients.get(userId);
    if (!set || set.size === 0) return;
    const data = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of set) {
      res.write(data);
    }
  }
}

export const mailEvents = new MailEventBus();
