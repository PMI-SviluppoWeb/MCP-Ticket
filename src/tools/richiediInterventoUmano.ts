import {
  EnvConfig,
  ToolContext,
  RichiediInterventoUmanoOutput,
  ValidationError,
  MCPError,
  RichiediInterventoUmanoInputSchema,
} from '../types';

// Mappa reparto -> destinazione sul centralino.
// Le code si raggiungono via dialplan interno (canale Local), mentre
// l'interno diretto si chiama come endpoint PJSIP.
const REPARTI = {
  assistenza: { tipo: 'coda', numero: '102' },
  amministrazione: { tipo: 'coda', numero: '101' },
  commerciale: { tipo: 'interno', numero: '201' },
} as const;

type Reparto = keyof typeof REPARTI;

const REPARTO_DEFAULT: Reparto = 'assistenza';

const MESSAGGIO_ERRORE =
  'Impossibile contattare il centralino per il trasferimento, avvisa il cliente che verrà richiamato a breve';

function normalizzaBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

// Caller ID mostrato agli operatori: se il numero del cliente è valido
// viene presentato come "Cliente", così sanno chi richiamare.
function callerIdDaTelefono(telefono?: string): string | undefined {
  if (!telefono) return undefined;
  const cifre = telefono.replace(/\D/g, '');
  if (cifre.length < 6 || cifre.length > 15) return undefined;
  return `"Cliente" <${cifre}>`;
}

export async function richiediInterventoUmano(
  input: unknown,
  config: EnvConfig,
  ctx?: ToolContext
): Promise<RichiediInterventoUmanoOutput> {
  // Validazione input: tutti i parametri sono opzionali
  const parseResult = RichiediInterventoUmanoInputSchema.safeParse(input ?? {});
  if (!parseResult.success) {
    throw new ValidationError(
      'Parametri non validi per la richiesta di intervento umano',
      parseResult.error.issues
    );
  }

  const reparto: Reparto = parseResult.data.reparto ?? REPARTO_DEFAULT;
  const motivo = parseResult.data.motivo || undefined;
  // Se il tool non riceve il numero, si usa quello del chiamante arrivato
  // da Retell nella query string della sessione MCP.
  const telefonoCliente =
    parseResult.data.telefono_cliente || ctx?.callerNumber || undefined;

  const baseUrl = normalizzaBaseUrl(config.ASTERISK_ARI_URL ?? '');
  const user = (config.ASTERISK_ARI_USER ?? '').trim();
  const pass = config.ASTERISK_ARI_PASS ?? '';

  if (!baseUrl || !user || !pass) {
    console.error(
      '[richiediInterventoUmano] Configurazione ARI mancante: verificare ASTERISK_ARI_URL, ASTERISK_ARI_USER e ASTERISK_ARI_PASS'
    );
    throw new MCPError(MESSAGGIO_ERRORE, 'ARI_NOT_CONFIGURED', 500);
  }

  // ARI (POST /ari/channels) legge i parametri dalla query string.
  const destinazione = REPARTI[reparto];
  const params = new URLSearchParams();

  if (destinazione.tipo === 'coda') {
    // Su FreePBX/Nethesis la coda non è un endpoint SIP: si chiama il numero
    // della coda nel dialplan interno tramite canale Local, che entra in Queue.
    params.set('endpoint', `Local/${destinazione.numero}@from-internal/n`);
    params.set('extension', destinazione.numero);
    params.set('context', 'from-internal');
    params.set('priority', '1');
  } else {
    // Interno diretto: si chiama l'endpoint PJSIP. La gamba ARI viene passata
    // a un'app Stasis solo dopo la risposta e serve unicamente a far squillare.
    params.set('endpoint', `PJSIP/${destinazione.numero}`);
    params.set('app', 'mcp-intervento-umano');
    params.set('appArgs', motivo ?? '');
    params.set('timeout', '30');
  }

  const callerId = callerIdDaTelefono(telefonoCliente);
  if (callerId) params.set('callerId', callerId);

  const url = `${baseUrl}/channels?${params.toString()}`;
  const basicAuth = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;

  console.log(
    `[richiediInterventoUmano] POST ARI reparto=${reparto} ` +
      `${destinazione.tipo}=${destinazione.numero} ` +
      `[motivo=${motivo ?? 'n/d'} telefono=${telefonoCliente ?? 'n/d'}]`
  );

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: basicAuth,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(config.ASTERISK_ARI_TIMEOUT_MS),
    });

    const body = await response.text().catch(() => '');

    if (!response.ok) {
      console.error(
        `[richiediInterventoUmano] ARI ha risposto con HTTP ${response.status}: ${body.slice(0, 500)}`
      );
      throw new MCPError(MESSAGGIO_ERRORE, 'ARI_REQUEST_FAILED', 502, {
        status: response.status,
        body: body.slice(0, 500),
      });
    }

    const result: RichiediInterventoUmanoOutput = {
      messaggio: `Segnale di chiamata inviato correttamente al reparto ${reparto}`,
      reparto,
    };
    if (motivo) result.motivo = motivo;
    if (telefonoCliente) result.telefono_cliente = telefonoCliente;

    return result;
  } catch (error) {
    if (error instanceof MCPError) throw error;

    console.error('[richiediInterventoUmano] Errore di rete verso ARI:', error);
    throw new MCPError(MESSAGGIO_ERRORE, 'ARI_REQUEST_FAILED', 502);
  }
}
