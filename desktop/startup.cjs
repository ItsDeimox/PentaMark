'use strict';

const { appendFileSync, mkdirSync, renameSync, statSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:net');
const { dirname, join } = require('node:path');

const MAX_LOG = 1024 * 1024;

/** Plain local text log. It must never be the reason the app fails to open. */
function createLog(directory) {
  const path = join(directory, 'pentamark.log');
  try {
    mkdirSync(directory, { recursive: true });
    if (statSync(path, { throwIfNoEntry: false })?.size > MAX_LOG) renameSync(path, join(directory, 'pentamark.anterior.log'));
  } catch { /* The console still receives every line. */ }
  function write(level, value) {
    const text = value instanceof Error ? value.stack || value.message : String(value);
    const line = `${new Date().toISOString()} ${level} ${text.trimEnd()}`;
    if (level === 'ERRO') console.error(line); else console.log(line);
    try { appendFileSync(path, line + '\n', 'utf8'); } catch { /* Full or read-only disk. */ }
  }
  return { path, info: value => write('INFO', value), error: value => write('ERRO', value) };
}

function canListen(port, host) {
  return new Promise(resolve => {
    const probe = createServer();
    probe.once('error', error => resolve({ ok: false, code: error.code }));
    probe.listen({ port, host, exclusive: true }, () => probe.close(() => resolve({ ok: true })));
  });
}

/** Windows lets 0.0.0.0 share a port that another program holds on 127.0.0.1.
 * The window connects to 127.0.0.1, so it would talk to the other program. */
async function canServe(port, host) {
  for (const address of new Set([host, '127.0.0.1'])) {
    const result = await canListen(port, address);
    if (!result.ok) return result;
  }
  return { ok: true };
}

/** Windows (Hyper-V, WSL) may reserve port ranges that change on every boot, and
 * another program may own the port. Neither may stop a local editor from opening. */
async function availablePort(preferred, host, { attempts = 40, waitMs = Number(process.env.PENTAMARK_PORT_WAIT_MS) || 2500 } = {}) {
  let reason = '';
  // The previous session may still be closing; prefer keeping the usual address.
  for (const deadline = Date.now() + waitMs; Date.now() < deadline;) {
    if ((await canServe(preferred, host)).code !== 'EADDRINUSE') break;
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  for (let port = preferred; port < preferred + attempts && port <= 65535; port++) {
    const result = await canServe(port, host);
    if (result.ok) return { port, reason };
    if (!['EADDRINUSE', 'EACCES'].includes(result.code)) return { port: preferred, reason: result.code };
    reason ||= result.code;
  }
  return { port: preferred, reason };
}

/** Resolves on the child's ready message. A live child is never given up on:
 * a slow disk or a busy antivirus is not a failure. */
function waitForReady(child, { slowMs = 20_000, onSlow = () => {} } = {}) {
  return new Promise((resolve, reject) => {
    const slow = setInterval(() => onSlow(), slowMs);
    const finish = action => value => {
      clearInterval(slow);
      child.off('message', message); child.off('exit', exit); child.off('error', error);
      action(value);
    };
    const ready = finish(resolve), fail = finish(reject);
    function message(value) {
      if (value?.type === 'pentamark:server-ready') ready();
      else if (value?.type === 'pentamark:server-failed') fail(new Error(String(value.error || '')));
    }
    function exit(code) { fail(new Error(`O serviço local encerrou antes de abrir (código ${code}).`)); }
    function error(value) { fail(value); }
    child.on('message', message); child.once('exit', exit); child.once('error', error);
    // The child may already be gone when the caller starts waiting.
    if (child.exitCode !== null && child.exitCode !== undefined) exit(child.exitCode);
  });
}

function explain(error) {
  const text = error instanceof Error ? error.message : String(error);
  if (/host-already-open/.test(text)) return 'Outro PentaMark já está usando este cofre. Feche a outra janela e abra novamente.';
  if (/EADDRINUSE|EACCES.*listen|listen.*EACCES/.test(text)) return 'Nenhuma porta local ficou livre para o PentaMark. Reinicie o computador e tente novamente.';
  if (/ENOSPC|disk is full/i.test(text)) return 'O disco está cheio. Libere espaço e abra novamente.';
  if (/disk I\/O error|database disk image is malformed/.test(text)) return `O Windows não conseguiu ler ou gravar os dados do PentaMark. Verifique se o disco tem erros antes de continuar.\n${text}`;
  if (/unsupported-schema/.test(text)) return 'Os dados deste cofre foram criados por uma versão mais nova do PentaMark. Atualize o aplicativo.';
  if (/EPERM|EACCES|unable to open database/.test(text)) return `O Windows negou o acesso aos dados do PentaMark. Verifique a permissão da pasta ou o antivírus.\n${text}`;
  return text;
}

/** The portable launcher reuses its unpacked copy only after this proves it works. */
function confirmUnpackedApp(env = process.env, execPath = process.execPath) {
  const marker = env.PENTAMARK_READY_FILE;
  if (!marker || dirname(marker).toLowerCase() !== dirname(execPath).toLowerCase()) return false;
  try { writeFileSync(marker, new Date().toISOString() + '\n'); return true; } catch { return false; }
}

module.exports = { createLog, availablePort, waitForReady, explain, confirmUnpackedApp };
