import { z } from 'zod';

// ============================================
// Database Types
// ============================================

// Allineato allo schema reale del DB Turso dell'applicazione ticket-web-app-pmi
export interface Ticket {
  id: string;
  numero: string;
  cliente: string;
  contatto: string;
  telefono: string | null;
  telefono_chiamante?: string | null;
  email: string | null;
  modulo_software: string;
  sommario_problema: string;
  descrizione_dettagliata: string;
  priorita: TicketPriority;
  stato: TicketStatus;
  canale?: string;
  note: string | null;
  operatore: string | null;
  data_creazione: string; // formato app: 'DD/MM/YYYY, HH:MM'
  data_aggiornamento: string;
  data_chiusura: string | null;
}

export type TicketPriority = 'ALTA' | 'MEDIA' | 'BASSA';
export type TicketStatus = 'NUOVO' | 'IN_LAVORAZIONE' | 'CHIUSO';

export interface KnowledgeDoc {
  id: string;
  nome_file: string;
  dimensione: number;
  pagine: number | null;
  testo: string;
  data_creazione: string;
}

// ============================================
// Tool Input/Output Schemas (Zod)
// ============================================

export const RicercaKnowledgeBaseInputSchema = z.object({
  query: z.string().min(1, 'Query non può essere vuota').max(1000, 'Query troppo lunga'),
});

export const CreaTicketAssistenzaInputSchema = z.object({
  cliente: z.string().min(1, 'Nome cliente obbligatorio').max(255),
  contatto: z.string().min(1, 'Contatto obbligatorio').max(255),
  modulo_software: z.string().min(1, 'Modulo software obbligatorio').max(100),
  sommario_problema: z.string().min(1, 'Sommario problema obbligatorio').max(500),
  descrizione_dettagliata: z.string().min(1, 'Descrizione dettagliata obbligatoria').max(5000),
  priorita: z.enum(['ALTA', 'MEDIA', 'BASSA'], {
    errorMap: () => ({ message: 'Priorità deve essere ALTA, MEDIA o BASSA' }),
  }),
  // Contatti del cliente: opzionali perche' possono arrivare gia' nascosti
  // dentro `contatto` (testo libero), ma se il cliente li ha detti vanno qui.
  // La validazione vera non e' qui: un recapito dettato male non deve
  // bloccare la creazione del ticket, viene scartato o estratto dal testo.
  email: z.string().trim().max(255, 'Email troppo lunga').optional(),
  telefono: z.string().trim().max(50, 'Telefono troppo lungo').optional(),
});

export const VerificaStatoTicketInputSchema = z.object({
  ticket_id: z.string().min(1, 'ID ticket obbligatorio'),
});

export const IdentificaClienteDaTelefonoInputSchema = z.object({
  telefono: z.string().min(1, 'Numero telefono obbligatorio').max(50),
});

export const RicercaDocumentazioneLiveInputSchema = z.object({
  query: z.string().min(1, 'Query non può essere vuota').max(1000, 'Query troppo lunga'),
});

export const RichiediInterventoUmanoInputSchema = z.object({
  reparto: z
    .enum(['assistenza', 'amministrazione', 'commerciale'], {
      errorMap: () => ({ message: 'Reparto deve essere assistenza, amministrazione o commerciale' }),
    })
    .optional(),
  motivo: z.string().trim().max(500, 'Motivo troppo lungo').optional(),
  telefono_cliente: z.string().trim().max(50, 'Telefono troppo lungo').optional(),
});

// ============================================
// Tool Output Types
// ============================================

export interface RicercaKnowledgeBaseOutput {
  risultati: Array<{
    id: string;
    nome_file: string;
    contenuto: string; // snippet estratto dal documento o ticket
    similarita?: number;
    fonte: 'knowledge_base' | 'ticket'; // indica la fonte del risultato
  }>;
  totale_trovati: number;
}

export interface CreaTicketAssistenzaOutput {
  ticket_id: string;
  messaggio: string;
  data_creazione: string;
}

export interface VerificaStatoTicketOutput {
  ticket_id: string;
  numero: string;
  stato: TicketStatus;
  note: string | null;
  operatore: string | null;
  data_creazione: string;
  data_aggiornamento: string;
  data_chiusura: string | null;
  cliente: string;
  modulo_software: string;
  priorita: TicketPriority;
  sommario_problema: string;
}

export interface IdentificaClienteDaTelefonoOutput {
  trovato: boolean;
  cliente?: {
    nome: string;
    telefono: string;
    email: string;
    azienda?: string;
  };
  ticket_recenti?: Array<{
    numero: string;
    stato: string;
    sommario_problema: string;
  }>;
  messaggio?: string;
}

export interface RicercaDocumentazioneLiveOutput {
  trovato: boolean;
  messaggio: string;
  query: string;
  risultati: Array<{
    titolo: string;
    url?: string;
    testo_estratto: string;
  }>;
}

export interface RichiediInterventoUmanoOutput {
  messaggio: string;
  reparto: string;
  motivo?: string;
  telefono_cliente?: string;
}

// ============================================
// MCP Tool Definitions
// ============================================

export const MCP_TOOLS = {
  ricerca_knowledge_base: {
    name: 'ricerca_knowledge_base',
    description: 'Cerca nei manuali e documenti tecnici del software (PDF indicizzati) soluzioni a problemi noti; restituisce estratti pertinenti con il nome del documento',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'La domanda dell\'utente o parole chiave per la ricerca',
        },
      },
      required: ['query'],
    },
  },
  crea_ticket_assistenza: {
    name: 'crea_ticket_assistenza',
    description: 'Registra un nuovo ticket di supporto nel database del CRM',
    inputSchema: {
      type: 'object',
      properties: {
        cliente: { type: 'string', description: 'Nome del cliente' },
        contatto: { type: 'string', description: 'Nome del referente/contatto del cliente (senza email ne telefono: quelli vanno nei campi dedicati)' },
        email: { type: 'string', description: 'Indirizzo email del cliente. OBBLIGATORIO se il cliente lo ha detto o scritto: usare il campo dedicato, NON metterlo in contatto.' },
        telefono: { type: 'string', description: 'Numero di telefono del cliente (con spazi o prefisso +39). OBBLIGATORIO: se il cliente non ne detta uno, passare il numero da cui sta chiamando. NON metterlo in contatto.' },
        modulo_software: { type: 'string', description: 'Modulo software interessato' },
        sommario_problema: { type: 'string', description: 'Breve sommario del problema' },
        descrizione_dettagliata: { type: 'string', description: 'Descrizione dettagliata del problema' },
        priorita: { type: 'string', enum: ['ALTA', 'MEDIA', 'BASSA'], description: 'Priorità del ticket' },
      },
      required: ['cliente', 'contatto', 'modulo_software', 'sommario_problema', 'descrizione_dettagliata', 'priorita'],
    },
  },
  verifica_stato_ticket: {
    name: 'verifica_stato_ticket',
    description: 'Verifica lo stato di un ticket esistente per informare il cliente (stati: NUOVO, IN_LAVORAZIONE, CHIUSO)',
    inputSchema: {
      type: 'object',
      properties: {
        ticket_id: { type: 'string', description: 'Numero del ticket (es. TICK-0003) oppure ID interno' },
      },
      required: ['ticket_id'],
    },
  },
  identifica_cliente_da_telefono: {
    name: 'identifica_cliente_da_telefono',
    description: 'Identifica un cliente dal suo numero di telefono cercando nella tabella anagrafica clienti del database',
    inputSchema: {
      type: 'object',
      properties: {
        telefono: { type: 'string', description: 'Numero di telefono del cliente (anche con spazi o prefisso +39)' },
      },
      required: ['telefono'],
    },
  },
  ricerca_documentazione_live: {
    name: 'ricerca_documentazione_live',
    description: 'Effettua una ricerca in tempo reale sul portale di supporto di Wolters Kluwer per trovare le guide ufficiali di Arca Evolution su procedure contabili, magazzino o risoluzione di errori.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'La procedura o l\'errore specifico da cercare (es. \'creare esercizio contabile\' o \'errore invio fattura elettronica\')',
        },
      },
      required: ['query'],
    },
  },
  richiedi_intervento_umano: {
    name: 'richiedi_intervento_umano',
    description: 'Invia un comando immediato al centralino telefonico aziendale tramite ARI per far squillare il reparto umano richiesto dal cliente: assistenza (coda 102), amministrazione (coda 101) o commerciale (interno 201).',
    inputSchema: {
      type: 'object',
      properties: {
        reparto: {
          type: 'string',
          enum: ['assistenza', 'amministrazione', 'commerciale'],
          description: 'Reparto da contattare in base alla richiesta del cliente. Se non specificato usa assistenza.',
        },
        motivo: { type: 'string', description: 'Il motivo per cui il cliente richiede l\'operatore' },
        telefono_cliente: { type: 'string', description: 'Il numero di telefono del cliente che sta chiamando (se disponibile)' },
      },
      required: [],
    },
  },
} as const;

// ============================================
// Error Types
// ============================================

export class MCPError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly statusCode: number = 500,
    public readonly details?: unknown
  ) {
    super(message);
    this.name = 'MCPError';
  }
}

export class AuthenticationError extends MCPError {
  constructor(message = 'Non autorizzato') {
    super(message, 'AUTHENTICATION_ERROR', 401);
    this.name = 'AuthenticationError';
  }
}

export class DatabaseError extends MCPError {
  constructor(message: string, public readonly originalError?: Error) {
    super(message, 'DATABASE_ERROR', 500, originalError?.message);
    this.name = 'DatabaseError';
  }
}

export class ValidationError extends MCPError {
  constructor(message: string, public readonly validationErrors?: z.ZodIssue[]) {
    super(message, 'VALIDATION_ERROR', 400, validationErrors);
    this.name = 'ValidationError';
  }
}

export class NotFoundError extends MCPError {
  constructor(resource: string, id: string) {
    super(`${resource} non trovato: ${id}`, 'NOT_FOUND', 404);
    this.name = 'NotFoundError';
  }
}

// ============================================
// Environment Configuration Type
// ============================================

// Contesto della richiesta MCP corrente, arrivato da Retell via query string.
// callerNumber e' il numero del chiamante ({{user_number}}): e' il recapito
// telefonico che finisce nel ticket ogni volta che e' disponibile.
export interface ToolContext {
  callerNumber?: string | null;
  callId?: string | null;
}

export interface EnvConfig {
  PORT: number;
  NODE_ENV: string;
  MCP_BEARER_TOKEN: string;
  DATABASE_URL?: string;
  SUPABASE_URL?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
  OPENAI_API_KEY?: string;
  OPENAI_EMBEDDING_MODEL: string;
  VECTOR_SIMILARITY_THRESHOLD: number;
  VECTOR_MAX_RESULTS: number;
  ASTERISK_ARI_URL?: string;
  ASTERISK_ARI_USER?: string;
  ASTERISK_ARI_PASS?: string;
  ASTERISK_ARI_TIMEOUT_MS: number;
}

// ============================================
// Utility Functions
// ============================================

/**
 * Converte timestamp Unix (secondi) in stringa ISO 8601
 */
export function unixToIso(unix: number | string): string {
  const ts = typeof unix === 'string' ? parseInt(unix, 10) : unix;
  return new Date(ts * 1000).toISOString();
}

/**
 * Converte stringa ISO 8601 in timestamp Unix (secondi)
 */
export function isoToUnix(iso: string): number {
  return Math.floor(new Date(iso).getTime() / 1000);
}