import * as fs from 'fs';
import * as http from 'http';

interface WaitReply { done: boolean; results: { id: string; done: boolean; text: string }[] }
class WaitError extends Error {
  constructor(message: string, readonly code: number) { super(message); }
}

function poll(endpointFile: string, ids: string[], any: boolean, deadline: number, connectTimeout: number, connected: () => void): Promise<WaitReply> {
  // Re-read on every attempt: a reloaded window may have changed ports.
  const endpoint = JSON.parse(fs.readFileSync(endpointFile, 'utf8')) as { port?: number; token?: string };
  if (!Number.isInteger(endpoint.port) || endpoint.port! < 1 || endpoint.port! > 65535 ||
      typeof endpoint.token !== 'string' || !/^[0-9a-f]{32,}$/.test(endpoint.token)) throw new Error('endpoint unavailable');
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ ids, any });
    const req = http.request({ hostname: '127.0.0.1', port: endpoint.port, path: '/cppo/wait', method: 'POST',
      headers: { Authorization: `Bearer ${endpoint.token}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { raw += chunk; });
      res.on('error', reject);
      res.on('end', () => {
        if (res.statusCode === 401 || res.statusCode === 403) return reject(new WaitError('authorization failed', 2));
        if (res.statusCode === 404) return reject(new WaitError('unknown task, plan or review id', 2));
        if (res.statusCode !== 200) return reject(new WaitError('server could not wait for these ids', 1));
        try {
          const reply = JSON.parse(raw) as WaitReply;
          if (typeof reply.done !== 'boolean' || !Array.isArray(reply.results) || reply.results.length !== ids.length ||
              reply.results.some((r, i) => r.id !== ids[i] || typeof r.done !== 'boolean' || typeof r.text !== 'string')) throw new Error();
          resolve(reply);
        } catch { reject(new WaitError('invalid waiter response', 1)); }
      });
    });
    let timer = setTimeout(() => req.destroy(new Error('connection timed out')), connectTimeout);
    req.once('socket', (socket) => {
      const onConnect = () => {
        clearTimeout(timer);
        connected();
        // A reachable window gets a full long poll, even after a lengthy outage.
        timer = setTimeout(() => req.destroy(new Error('wait timed out')), Math.min(250_000, deadline - Date.now()));
      };
      if (socket.connecting) socket.once('connect', onConnect);
      else onConnect();
    });
    req.on('error', reject);
    req.on('close', () => clearTimeout(timer));
    req.end(body);
  });
}

async function main(): Promise<void> {
  const ids: string[] = [];
  let endpoint = '', any = false;
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--endpoint' && args[i + 1]) endpoint = args[++i];
    else if (args[i] === '--any') any = true;
    else if (args[i].startsWith('-')) throw new WaitError('usage: cppo-wait <id> [<id>…] [--any]', 2);
    else ids.push(args[i]);
  }
  if (!endpoint || !ids.length || ids.some((id) => !/^[tpr][a-z0-9]{9,}$/.test(id))) throw new WaitError('usage: cppo-wait <id> [<id>…] [--any]', 2);
  const unique = [...new Set(ids)];
  const deadline = Date.now() + 8 * 60 * 60_000;
  let unavailableSince: number | undefined;
  while (Date.now() < deadline) {
    try {
      unavailableSince ??= Date.now();
      if (Date.now() - unavailableSince >= 10 * 60_000) throw new WaitError('window unreachable for 10 minutes', 1);
      const result = await poll(endpoint, unique, any, deadline, Math.min(deadline - Date.now(),
        unavailableSince + 10 * 60_000 - Date.now()),
        () => { unavailableSince = undefined; });
      if (result.done) {
        process.stdout.write(result.results.map((r) => r.text).join('\n\n') + '\n');
        return;
      }
    } catch (err) {
      if (err instanceof WaitError) throw err;
      unavailableSince ??= Date.now();
      if (Date.now() - unavailableSince >= 10 * 60_000) throw new WaitError('window unreachable for 10 minutes', 1);
      await new Promise((resolve) => setTimeout(resolve, Math.min(5000, deadline - Date.now())));
    }
  }
  throw new WaitError('stopped waiting after 8 hours', 1);
}

void main().catch((err) => {
  process.stderr.write(`cppo-wait: ${err instanceof WaitError ? err.message : 'could not wait for these ids'}\n`);
  process.exitCode = err instanceof WaitError ? err.code : 1;
});
