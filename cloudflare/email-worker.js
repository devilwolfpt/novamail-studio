/**
 * Cloudflare Email Worker (100% Gratuito) — Modo Duplo (Push Tunnel + Pull HTTPS 443)
 *
 * Funciona de 2 formas:
 * 1) MODO PUSH (com Cloudflare Tunnel): se NOVAMAIL_WEBHOOK_URL estiver definido, envia logo por POST.
 * 2) MODO PULL (sem precisar de porta 7844 nem Tunnel!): se ligares um KV Namespace gratuito
 *    chamado MAIL_QUEUE ao Worker, o Worker guarda os emails e o teu NovaMail vai buscá-los
 *    por HTTPS normal (porta 443)!
 *
 * Variáveis no Worker:
 * - NOVAMAIL_WEBHOOK_SECRET (obrigatório em ambos os modos — igual ao WEBHOOK_SECRET do .env)
 * - NOVAMAIL_WEBHOOK_URL (opcional, só para modo Push via Tunnel)
 *
 * Binding KV opcional (para modo Pull porta 443):
 * - MAIL_QUEUE -> KV Namespace gratuito criado na Cloudflare
 */
export default {
  async email(message, env, _ctx) {
    const rawBuffer = await new Response(message.raw).arrayBuffer();

    // 1. Tenta enviar via Webhook (Tunnel) se configurado
    if (env.NOVAMAIL_WEBHOOK_URL && env.NOVAMAIL_WEBHOOK_SECRET) {
      try {
        const res = await fetch(env.NOVAMAIL_WEBHOOK_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'message/rfc822',
            'X-Webhook-Secret': env.NOVAMAIL_WEBHOOK_SECRET,
            'X-Envelope-To': message.to,
            'X-Envelope-From': message.from,
          },
          body: rawBuffer,
        });
        if (res.ok) return;
      } catch {
        // Fallback para fila KV se o Tunnel estiver desligado
      }
    }

    // 2. Guarda na fila KV para o NovaMail ir buscar por HTTPS (porta 443)
    if (env.MAIL_QUEUE) {
      const id = `mail:${Date.now()}:${crypto.randomUUID()}`;
      const bytes = new Uint8Array(rawBuffer);
      let bin = '';
      const chunkSize = 0x8000;
      for (let i = 0; i < bytes.length; i += chunkSize) {
        bin += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
      }
      await env.MAIL_QUEUE.put(
        id,
        JSON.stringify({
          id,
          to: message.to,
          from: message.from,
          rawBase64: btoa(bin),
          receivedAt: Date.now(),
        }),
        { expirationTtl: 60 * 60 * 24 * 7 } // 7 dias
      );
      return;
    }

    message.setReject('NovaMail: configura NOVAMAIL_WEBHOOK_URL ou o binding KV MAIL_QUEUE.');
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    const secret = request.headers.get('X-Webhook-Secret') || '';
    if (!env.NOVAMAIL_WEBHOOK_SECRET || secret !== env.NOVAMAIL_WEBHOOK_SECRET) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (!env.MAIL_QUEUE) {
      return new Response(
        JSON.stringify({ error: 'KV binding MAIL_QUEUE não configurado neste Worker.' }),
        { status: 500, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (request.method === 'GET' && url.pathname === '/pull') {
      const list = await env.MAIL_QUEUE.list({ prefix: 'mail:', limit: 25 });
      const items = [];
      for (const k of list.keys) {
        const val = await env.MAIL_QUEUE.get(k.name, 'json');
        if (val) items.push(val);
      }
      return new Response(JSON.stringify({ items }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    if (request.method === 'POST' && url.pathname === '/ack') {
      const body = await request.json().catch(() => ({}));
      const ids = Array.isArray(body.ids) ? body.ids : [];
      for (const id of ids) {
        if (typeof id === 'string' && id.startsWith('mail:')) {
          await env.MAIL_QUEUE.delete(id);
        }
      }
      return new Response(JSON.stringify({ deleted: ids.length }), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({ ok: true, mode: 'novamail-cf-worker' }), {
      headers: { 'Content-Type': 'application/json' },
    });
  },
};
