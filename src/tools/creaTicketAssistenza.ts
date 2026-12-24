import { query, generateId, nowUnix } from '../db/pool';
import { EnvConfig, ToolContext, CreaTicketAssistenzaOutput, ValidationError, MCPError, CreaTicketAssistenzaInputSchema } from '../types';

const RE_EMAIL = /[\w.+-]+@[\w.-]+\.\w{2,}/;
const RE_TELEFONO = /(?:\+39|0039)\s*[\d\s\-]{8,15}|(?<!\d)[\d\s\-]{8,15}(?!\d)/;

// Il container MCP gira in UTC: l'ora va formattata esplicitamente nel fuso
// dell'app (Europe/Rome), altrimenti in inverno i ticket risultano 1 ora
// indietro (e 2 in estate). Formato coerente con la dashboard: 'DD/MM/YYYY, HH:MM'.
const FORMATTATORE_ROMA = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Rome',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export function formattaDataOraRoma(data: Date): string {
  const parti = FORMATTATORE_ROMA.formatToParts(data);
  const valore = (tipo: string) => parti.find((p) => p.type === tipo)?.value ?? '00';
  return `${valore('day')}/${valore('month')}/${valore('year')}, ${valore('hour')}:${valore('minute')}`;
}

function estraiEmail(testo: string): string | null {
  const m = testo.match(RE_EMAIL);
  return m ? m[0] : null;
}

function estraiTelefono(testo: string): string | null {
  const m = testo.match(RE_TELEFONO);
  return m ? m[0].trim() : null;
}

// Solo cifre, con '+' iniziale preservato: cosi' il numero resta cercabile
// nell'anagrafica e nella dashboard.
export function normalizzaTelefono(valore: string): string {
  const pulito = valore.replace(/[^\d+]/g, "");
  const corpo = pulito.replace(/\+/g, "");
  return pulito.startsWith("+") ? `+${corpo}` : corpo;
}

const PRIORITA_VALIDE = ['ALTA', 'MEDIA', 'BASSA'] as const;

function testoOGenerico(valore: unknown): string {
  return typeof valore === 'string' && valore.trim() ? valore.trim() : 'Generico';
}

// Retell a fine chiamata puo' invocare il tool con campi vuoti (cliente ha
// riagganciato subito o non ha detto nulla): il ticket va creato comunque con
// i dati generici invece di far fallire la validazione e perdere la chiamata.
function applicaDefaultGenerici(input: unknown): unknown {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return input;
  const src = input as Record<string, unknown>;
  const prioritaGrezza = typeof src.priorita === 'string' ? src.priorita.trim().toUpperCase() : '';
  const priorita = (PRIORITA_VALIDE as readonly string[]).includes(prioritaGrezza)
    ? prioritaGrezza
    : 'BASSA';

  return {
    ...src,
    cliente: testoOGenerico(src.cliente),
    contatto: testoOGenerico(src.contatto),
    modulo_software: testoOGenerico(src.modulo_software),
    sommario_problema: testoOGenerico(src.sommario_problema),
    descrizione_dettagliata: testoOGenerico(src.descrizione_dettagliata),
    priorita,
  };
}

// Toglie email/numero dal testo libero del contatto: resta il nome del referente.
// La rimozione avviene via regex (e non sul valore normalizzato) per eliminare
// anche la forma grezza del numero, con spazi e prefisso.
function pulisciContatto(contatto: string): string {
  const nome = contatto
    .replace(RE_EMAIL, " ")
    .replace(RE_TELEFONO, " ")
    .replace(/[<>]/g, "")
    .replace(/[-–—,;|/\\+]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  return nome || "Non fornito";
}

export async function creaTicketAssistenza(
  input: unknown,
  config: EnvConfig,
  ctx?: ToolContext
): Promise<CreaTicketAssistenzaOutput> {
  // Validazione input
  const parseResult = CreaTicketAssistenzaInputSchema.safeParse(applicaDefaultGenerici(input));
  if (!parseResult.success) {
    throw new ValidationError('Parametri non validi per creazione ticket', parseResult.error.issues);
  }

  const {
    cliente, contatto, modulo_software, sommario_problema, descrizione_dettagliata, priorita,
    email: emailInput, telefono: telefonoInput,
  } = parseResult.data;

  // I contatti arrivano in piu' modi: campi dedicati, dentro `contatto`
  // (l'agente vocale spesso mette tutto nel testo libero) o, per l'email,
  // dentro la descrizione. Un recapito dettato male viene scartato e si
  // prova l'estrazione dal testo: la creazione non deve fallire per una mail.
  const emailEsplicita = (emailInput ?? '').trim();

  let email = emailEsplicita ? estraiEmail(emailEsplicita) : null;
  if (!email) email = estraiEmail(contatto) ?? estraiEmail(descrizione_dettagliata);

  // REGOLA: il numero del chiamante arriva da Retell nella query string
  // (?caller={{user_number}}): va nel campo dedicato `telefono_chiamante`,
  // distinto dal recapito telefonico del cliente (`telefono`).
  let telefonoChiamante: string | null = null;
  if (ctx?.callerNumber) {
    const chiamante = normalizzaTelefono(ctx.callerNumber);
    if (chiamante.replace(/\D/g, '').length >= 6) telefonoChiamante = chiamante;
  }

  let telefono: string | null = null;
  const telefonoEsplicito = (telefonoInput ?? '').trim();
  telefono = telefonoEsplicito ? estraiTelefono(telefonoEsplicito) : null;
  if (!telefono) telefono = estraiTelefono(contatto);
  if (telefono) telefono = normalizzaTelefono(telefono);
  if (telefono && telefono.replace(/\D/g, '').length < 6) telefono = null;
  // Se il cliente non detta/fornisce un recapito, si conserva il chiamante
  // anche come telefono di contatto per non perdere il numero.
  if (!telefono) telefono = telefonoChiamante;

  const contattoPulito = pulisciContatto(contatto);

  try {
    const ticketId = generateId();

    // Genera numero progressivo TICK-XXXX basato sul max esistente
    const maxRes = await query<{ maxn: number | null }>(
      `SELECT MAX(CAST(SUBSTR(numero, 6) AS INTEGER)) as maxn FROM tickets WHERE numero LIKE 'TICK-%'`,
      [],
      config
    );
    const nextNum = (maxRes.rows[0]?.maxn ?? 0) + 1;
    const numero = `TICK-${String(nextNum).padStart(4, '0')}`;

    // Formato data coerente con la dashboard (ora di Roma): 'DD/MM/YYYY, HH:MM'.
    // creato_il/aggiornato_il sono l'istante UTC autorevole per ordinamenti e
    // calcoli lato app.
    const now = new Date();
    const dataStr = formattaDataOraRoma(now);
    const iso = now.toISOString();

    const sql = `INSERT INTO tickets (id, numero, cliente, contatto, telefono, telefono_chiamante, email, modulo_software, sommario_problema, descrizione_dettagliata, priorita, stato, canale, data_creazione, data_aggiornamento, creato_il, aggiornato_il)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'NUOVO', 'telefono', ?, ?, ?, ?)`;
    const args: unknown[] = [ticketId, numero, cliente, contattoPulito, telefono, telefonoChiamante, email, modulo_software, sommario_problema, descrizione_dettagliata, priorita, dataStr, dataStr, iso, iso];

    try {
      await query(sql, args, config);
    } catch (error) {
      // Alcuni database hanno email NOT NULL: senza indirizzo si riprende lo
      // stesso placeholder della dashboard invece di fallire la creazione.
      const messaggio = String((error as { message?: string })?.message ?? error);
      if (!/NOT NULL/i.test(messaggio)) throw error;
      args[6] = 'sconosciuto@placeholder.it';
      await query(sql, args, config);
    }

    return {
      ticket_id: ticketId,
      messaggio: `Ticket ${numero} creato con successo.`,
      data_creazione: now.toISOString(),
    };
  } catch (error) {
    if (error instanceof MCPError) throw error;
    
    console.error('Errore creazione ticket:', error);
    throw new MCPError(
      'Errore durante la creazione del ticket nel database',
      'TICKET_CREATION_ERROR',
      500
    );
  }
}
