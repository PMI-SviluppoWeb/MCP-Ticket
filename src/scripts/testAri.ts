/**
 * Diagnostica di connettività verso Asterisk REST Interface (ARI).
 * Fase 1: nessuna logica di business, solo verifica rete + autenticazione.
 *
 * Uso: npm run ari:test
 * Credenziali lette da .env: IP_ARI, PORT_IP_ARI, USER_ARI, USER_ARI_PASSWORD
 */
import * as http from 'http';
import * as net from 'net';
import dotenv from 'dotenv';
import { join } from 'path';

dotenv.config({ path: join(process.cwd(), '.env') });

const host = (process.env.IP_ARI || process.env.ARI_HOST || '').trim();
const port = parseInt(process.env.PORT_IP_ARI || process.env.ARI_PORT || '8088', 10);
const user = (process.env.USER_ARI || process.env.ARI_USERNAME || '').trim();
const pass = process.env.USER_ARI_PASSWORD || process.env.ARI_PASSWORD || '';
const timeoutMs = parseInt(process.env.ARI_TIMEOUT_MS || '10000', 10);

const baseUrl = `http://${host}:${port}/ari`;
const basicAuth = user || pass ? 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64') : undefined;

interface TcpResult {
  ok: boolean;
  elapsed: number;
  code?: string;
  message?: string;
}

interface HttpResult {
  ok: boolean;
  status?: number;
  headers?: http.IncomingHttpHeaders;
  body?: string;
  elapsed: number;
  code?: string;
  message?: string;
}

function tcpCheck(): Promise<TcpResult> {
  return new Promise((resolve) => {
    const start = Date.now();
    const socket = net.createConnection({ host, port });
    let settled = false;

    const done = (r: TcpResult) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(r);
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done({ ok: true, elapsed: Date.now() - start }));
    socket.once('timeout', () =>
      done({ ok: false, elapsed: Date.now() - start, code: 'ETIMEDOUT', message: 'Timeout TCP' })
    );
    socket.once('error', (err: NodeJS.ErrnoException) =>
      done({ ok: false, elapsed: Date.now() - start, code: err.code, message: err.message })
    );
  });
}

function httpGet(path: string, withAuth: boolean): Promise<HttpResult> {
  return new Promise((resolve) => {
    const start = Date.now();
    const url = `${baseUrl}${path}`;
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (withAuth && basicAuth) headers.Authorization = basicAuth;

    const req = http.get(url, { headers, timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        resolve({
          ok: res.statusCode !== undefined && res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode,
          headers: res.headers,
          body,
          elapsed: Date.now() - start,
        });
      });
    });

    req.once('timeout', () => {
      req.destroy();
      resolve({ ok: false, elapsed: Date.now() - start, code: 'ETIMEDOUT', message: 'Timeout HTTP' });
    });
    req.once('error', (err: NodeJS.ErrnoException) => {
      resolve({ ok: false, elapsed: Date.now() - start, code: err.code, message: err.message });
    });
  });
}

function explainHttp(r: HttpResult): string {
  if (r.code) {
    switch (r.code) {
      case 'ECONNREFUSED':
        return 'Connessione rifiutata: porta chiusa o servizio ARI non in ascolto.';
      case 'ETIMEDOUT':
        return 'Timeout: firewall/blocco di rete o IP non raggiungibile.';
      case 'EHOSTUNREACH':
      case 'ENETUNREACH':
        return 'Host/rete non raggiungibile: IP o routing errati.';
      case 'ENOTFOUND':
        return 'Host non risolto: controllo del campo IP.';
      default:
        return `Errore di rete (${r.code}).`;
    }
  }
  if (r.status === 401) return 'Endpoint raggiunto ma autenticazione FALLITA: utente/password ARI errati.';
  if (r.status === 403) return 'Endpoint raggiunto ma accesso vietato: permessi ARI insufficienti.';
  if (r.status === 404) return 'Endpoint raggiunto ma path non trovato (ARI attivo, URL da verificare).';
  if (r.status && r.status >= 200 && r.status < 300) return 'OK: ARI raggiungibile e autenticazione valida.';
  return `Risposta inattesa (HTTP ${r.status ?? 'n/d'}).`;
}

function snippet(text?: string, max = 900): string {
  if (!text) return '(corpo vuoto)';
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max)}\n... [troncato, ${t.length} byte totali]` : t;
}

async function main() {
  console.log('=== TEST CONNETTIVITA ARI ===');
  console.log(`Host:       ${host || '(mancante)'}`);
  console.log(`Porta:      ${port}`);
  console.log(`Utente:     ${user || '(mancante)'}`);
  console.log(`Password:   ${pass ? `*** (${pass.length} caratteri)` : '(mancante)'}`);
  console.log(`Base URL:   ${baseUrl}`);
  console.log('');

  if (!host) {
    console.error('ERRORE: IP_ARI mancante nel .env');
    process.exit(2);
  }
  if (!user || !pass) {
    console.warn('AVVISO: credenziali ARI mancanti. Il test HTTP senza auth probabilmente dara 401.');
    console.warn('        Verranno eseguiti comunque il test TCP e la richiesta anonima.\n');
  }

  console.log('--- 1) Test TCP sulla porta ---------------------------------');
  const tcp = await tcpCheck();
  if (tcp.ok) {
    console.log(`OK: connessione TCP a ${host}:${port} stabilita in ${tcp.elapsed} ms`);
  } else {
    console.log(`FALLITO: ${tcp.code} - ${tcp.message} (${tcp.elapsed} ms)`);
    if (tcp.code === 'ECONNREFUSED')
      console.log('        -> ARI non in ascolto o porta diversa; verifica http.conf / manager ARI.');
    if (tcp.code === 'ETIMEDOUT' || tcp.code === 'EHOSTUNREACH')
      console.log('        -> Firewall del Nethesis o segmento di rete diverso.');
    console.log('\n=== ESITO FASE 1: FALLITO (rete/porta) ===');
    process.exit(1);
  }

  console.log('\n--- 2) GET /ari/api-docs/resources.json ---------------------');
  const docs = await httpGet('/api-docs/resources.json', true);
  console.log(`HTTP status: ${docs.status ?? docs.code} (${docs.elapsed} ms)`);
  console.log(`Diagnosi:    ${explainHttp(docs)}`);
  console.log(`Content-Type: ${docs.headers?.['content-type'] ?? 'n/d'}`);
  console.log('Corpo:', snippet(docs.body));

  console.log('\n--- 3) GET /ari/asterisk/info -------------------------------');
  const info = await httpGet('/asterisk/info', true);
  console.log(`HTTP status: ${info.status ?? info.code} (${info.elapsed} ms)`);
  console.log(`Diagnosi:    ${explainHttp(info)}`);
  console.log('Corpo:', snippet(info.body));

  console.log('\n--- 4) GET /ari/channels -----------------------------------');
  const channels = await httpGet('/channels', true);
  console.log(`HTTP status: ${channels.status ?? channels.code} (${channels.elapsed} ms)`);
  console.log(`Diagnosi:    ${explainHttp(channels)}`);
  console.log('Corpo:', snippet(channels.body));

  const authOk = channels.status === 200 || info.status === 200 || docs.status === 200;
  console.log('\n=== ESITO FASE 1: ' + (authOk ? 'SUCCESSO (ARI raggiungibile + auth valida)' : 'FALLITO (vedi diagnosi sopra)') + ' ===');
  process.exit(authOk ? 0 : 1);
}

main().catch((e) => {
  console.error('Errore imprevisto durante il test ARI:', e);
  process.exit(1);
});
