import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

// Sobe Vite HMR (porta 8787, com proxy /api -> wrangler dev na porta 8788) + túnel HTTPS
// temporário (trycloudflare.com) para testar em iPhone real sem deploy e sem cache obsoleto de assets.
const WEB_PORT = Number(process.env.BALLNINJA_WEB_PORT ?? '8787');
const API_PORT = Number(process.env.BALLNINJA_API_PORT ?? '8788');
const isWin = process.platform === 'win32';
const cwd = process.cwd();

function resolveCloudflared() {
  const candidates = isWin
    ? [
        'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
        'C:\\Program Files\\cloudflared\\cloudflared.exe',
      ]
    : ['/usr/local/bin/cloudflared', '/usr/bin/cloudflared'];
  for (const p of candidates) {
    if (existsSync(p)) {
      return p;
    }
  }
  return 'cloudflared';
}

const viteBin = resolve(cwd, 'node_modules', 'vite', 'bin', 'vite.js');
const wranglerBin = resolve(cwd, 'node_modules', 'wrangler', 'bin', 'wrangler.js');

const children = [];
let shuttingDown = false;
let tunnelUrl = null;
let viteReady = false;
let wranglerReady = false;

function printBannerIfReady() {
  if (!tunnelUrl || !viteReady || !wranglerReady) {
    return;
  }
  console.log('\n============================================================');
  console.log(`  HTTPS local pronto (HMR ao vivo): ${tunnelUrl}`);
  console.log('  Edite o código: recarrega ao vivo sem reiniciar!');
  console.log('  Pressione Ctrl+C para encerrar tudo.');
  console.log('============================================================\n');
}

function spawnManaged(label, command, args, envExtra = {}) {
  const child = spawn(command, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    env: { ...process.env, ...envExtra },
  });
  children.push(child);

  const handleChunk = (chunk, isErr) => {
    const text = chunk.toString('utf8');
    if (label === 'vite' && text.includes(String(WEB_PORT))) {
      viteReady = true;
      printBannerIfReady();
    }
    if (label === 'wrangler' && text.includes(`http://127.0.0.1:${API_PORT}`)) {
      wranglerReady = true;
      printBannerIfReady();
    }
    if (label === 'tunnel') {
      const match = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
      if (match && !tunnelUrl) {
        tunnelUrl = match[0];
        printBannerIfReady();
      }
    }
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) {
        continue;
      }
      if (label === 'tunnel' && !line.includes('trycloudflare.com') && !line.includes('ERR')) {
        continue;
      }
      const stream = isErr ? process.stderr : process.stdout;
      stream.write(`[${label}] ${line}\n`);
    }
  };

  child.stdout.on('data', (chunk) => handleChunk(chunk, false));
  child.stderr.on('data', (chunk) => handleChunk(chunk, true));
  child.on('exit', (code) => {
    if (!shuttingDown && code !== 0) {
      console.error(`[${label}] encerrou com código ${code ?? 'desconhecido'}`);
      shutdown(code ?? 1);
    }
  });
  return child;
}

function shutdown(exitCode = 0) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  for (const child of children) {
    try {
      if (isWin && child.pid) {
        spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore' });
      } else {
        child.kill('SIGTERM');
      }
    } catch {
      // Ignora erro ao finalizar processo filho.
    }
  }
  setTimeout(() => process.exit(exitCode), 250);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

const cloudflaredBin = resolveCloudflared();

console.log('Iniciando Vite HMR, Wrangler local (/api) e Cloudflare Quick Tunnel...');
spawnManaged(
  'wrangler',
  process.execPath,
  [wranglerBin, 'dev', '--port', String(API_PORT), '--ip', '127.0.0.1'],
);
spawnManaged(
  'vite',
  process.execPath,
  [viteBin, '--config', 'frontend/vite.config.ts'],
  {
    BALLNINJA_WEB_PORT: String(WEB_PORT),
    BALLNINJA_API_PORT: String(API_PORT),
  },
);
spawnManaged('tunnel', cloudflaredBin, [
  'tunnel',
  '--protocol',
  'http2',
  '--url',
  `http://127.0.0.1:${WEB_PORT}`,
]);
