import {
  EnvConfig,
  ToolContext,
  RichiediInterventoUmanoOutput,
  ValidationError,
  MCPError,
  RichiediInterventoUmanoInputSchema,
} from '../types';

const CODA_OPERATORI = '100';

const MESSAGGIO_ERRORE =
  'Impossibile contattare il centralino per il trasferimento, avvisa il cliente che verrà richiamato a breve';

function normalizzaBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

export async function richiediInterventoUmano(
  input: unknown,
  config: EnvConfig,
  ctx?: ToolContext
): Promise<RichiediInterventoUmanoOutput> {
  // Validazione input: entrambi i parametri sono opzionali
  const parseResult = RichiediInterventoUmanoInputSchema.safeParse(input ?? {});
  if (!parseResult.success) {
    throw new ValidationError(
      'Parametri non validi per la richiesta di intervento umano',
      parseResult.error.issues
    );
  }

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
  // Su questo centralino (FreePBX/Nethesis) la coda non è un endpoint SIP:
  // si chiama il numero della coda nel dialplan interno tramite canale Local,
  // che a sua volta entra in Queue(100). Con PJSIP/100 la creazione del
  // canale falliva con "Allocation failed".
  const params = new URLSearchParams({
    endpoint: `Local/${CODA_OPERATORI}@from-internal/n`,
    extension: CODA_OPERATORI,
    context: 'from-internal',
    priority: '1',
  });

  const url = `${baseUrl}/channels?${params.toString()}`;
  const basicAuth = `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;

  console.log(
    `[richiediInterventoUmano] POST ARI coda ${CODA_OPERATORI} ` +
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
      messaggio: 'Segnale di chiamata inviato correttamente alla coda operatori',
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
