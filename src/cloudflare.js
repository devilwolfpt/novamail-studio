import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';

const CANDIDATE_PATHS = [
  'cloudflared',
  'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
  'C:\\Program Files\\cloudflared\\cloudflared.exe',
];

function findCloudflaredBinary() {
  for (const bin of CANDIDATE_PATHS) {
    if (bin !== 'cloudflared' && !fs.existsSync(bin)) continue;
    try {
      const version = execFileSync(bin, ['--version'], {
        encoding: 'utf8',
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
      return { installed: true, path: bin, version };
    } catch {
      // try next
    }
  }
  return { installed: false, path: null, version: null };
}

class CloudflareManager {
  constructor() {
    this.quickTunnelProc = null;
    this.quickTunnelUrl = null;
    this.quickTunnelLogs = [];
    this.quickTunnelError = null;

    this.tokenTunnelProc = null;
    this.tokenTunnelConnected = false;
    this.tokenTunnelLogs = [];
    this.tokenTunnelError = null;
  }

  getStatus() {
    const bin = findCloudflaredBinary();
    const cfDir = path.join(os.homedir(), '.cloudflared');
    const hasCert = fs.existsSync(path.join(cfDir, 'cert.pem'));
    const hasConfig =
      fs.existsSync(path.join(cfDir, 'config.yml')) ||
      fs.existsSync(path.resolve(process.cwd(), 'cloudflare/tunnel-config.yml'));

    return {
      binary: bin,
      cfDir,
      authenticated: hasCert,
      hasTunnelConfig: hasConfig,
      quickTunnel: {
        running: Boolean(this.quickTunnelProc),
        url: this.quickTunnelUrl,
        error: this.quickTunnelError,
        logs: this.quickTunnelLogs.slice(-12),
      },
      tokenTunnel: {
        running: Boolean(this.tokenTunnelProc),
        connected: this.tokenTunnelConnected,
        error: this.tokenTunnelError,
        logs: this.tokenTunnelLogs.slice(-12),
      },
    };
  }

  startQuickTunnel(localPort) {
    if (this.quickTunnelProc) {
      return Promise.resolve(this.getStatus().quickTunnel);
    }

    const bin = findCloudflaredBinary();
    if (!bin.installed) {
      throw new Error('cloudflared não encontrado neste computador.');
    }

    this.quickTunnelUrl = null;
    this.quickTunnelError = null;
    this.quickTunnelLogs = [];

    return new Promise((resolve) => {
      const proc = spawn(
        bin.path,
        ['tunnel', '--no-autoupdate', '--protocol', 'http2', '--url', `http://127.0.0.1:${localPort}`],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      this.quickTunnelProc = proc;

      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve(this.getStatus().quickTunnel);
        }
      }, 10000);

      const handleChunk = (chunk) => {
        const text = chunk.toString('utf8');
        for (const line of text.split(/\r?\n/)) {
          const clean = line.trim();
          if (!clean) continue;
          this.quickTunnelLogs.push(clean);
          if (this.quickTunnelLogs.length > 40) this.quickTunnelLogs.shift();
          const urlMatch = clean.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
          if (urlMatch) {
            this.quickTunnelUrl = urlMatch[0];
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              resolve(this.getStatus().quickTunnel);
            }
          }
        }
      };

      proc.stdout.on('data', handleChunk);
      proc.stderr.on('data', handleChunk);

      proc.on('exit', (code) => {
        this.quickTunnelProc = null;
        if (code !== 0 && !this.quickTunnelUrl) {
          this.quickTunnelError = `cloudflared terminou com código ${code}`;
        }
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(this.getStatus().quickTunnel);
        }
      });
    });
  }

  stopQuickTunnel() {
    if (this.quickTunnelProc) {
      this.quickTunnelProc.kill();
      this.quickTunnelProc = null;
    }
    this.quickTunnelUrl = null;
    return this.getStatus().quickTunnel;
  }

  startTokenTunnel(rawToken) {
    const token = String(rawToken || '').trim();
    if (!token || token.length < 20) {
      throw new Error('Token do túnel Cloudflare inválido.');
    }

    this.stopQuickTunnel();
    this.stopTokenTunnel();

    const bin = findCloudflaredBinary();
    if (!bin.installed) {
      throw new Error('cloudflared não encontrado neste computador.');
    }

    this.tokenTunnelConnected = false;
    this.tokenTunnelError = null;
    this.tokenTunnelLogs = [];

    return new Promise((resolve) => {
      const proc = spawn(
        bin.path,
        ['tunnel', '--no-autoupdate', '--protocol', 'http2', 'run', '--token', token],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      this.tokenTunnelProc = proc;

      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve(this.getStatus().tokenTunnel);
        }
      }, 8000);

      const handleChunk = (chunk) => {
        const text = chunk.toString('utf8');
        for (const line of text.split(/\r?\n/)) {
          const clean = line.trim().replace(token, '[REDACTED]');
          if (!clean) continue;
          this.tokenTunnelLogs.push(clean);
          if (this.tokenTunnelLogs.length > 40) this.tokenTunnelLogs.shift();
          if (/Registered tunnel connection/i.test(clean)) {
            this.tokenTunnelConnected = true;
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              resolve(this.getStatus().tokenTunnel);
            }
          }
          if (/failed to|error=|Provided Tunnel token is not valid/i.test(clean)) {
            if (/:7844.*timeout/i.test(clean)) {
              this.tokenTunnelError =
                'A rede atual bloqueia a porta 7844 do cloudflared. Usa o Modo Pull HTTPS (porta 443) abaixo ou corre no 2.º PC em casa.';
            } else {
              this.tokenTunnelError = clean;
            }
          }
        }
      };

      proc.stdout.on('data', handleChunk);
      proc.stderr.on('data', handleChunk);

      proc.on('exit', (code) => {
        this.tokenTunnelProc = null;
        this.tokenTunnelConnected = false;
        if (code !== 0 && !this.tokenTunnelError) {
          this.tokenTunnelError = `cloudflared terminou com código ${code}`;
        }
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(this.getStatus().tokenTunnel);
        }
      });
    });
  }

  stopTokenTunnel() {
    if (this.tokenTunnelProc) {
      this.tokenTunnelProc.kill();
      this.tokenTunnelProc = null;
    }
    this.tokenTunnelConnected = false;
    return this.getStatus().tokenTunnel;
  }
}

export const cloudflareManager = new CloudflareManager();
