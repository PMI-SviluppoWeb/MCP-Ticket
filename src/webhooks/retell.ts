import { Request, Response } from 'express';
import { EnvConfig, ToolContext } from '../types';
import { query } from '../db/pool';
import { creaTicketAssistenza, normalizzaTelefono } from '../tools/creaTicketAssistenza';

type Dict = Record<string, unknown>;

const DATA_GENERICA = 'Generico';
const FINESTRA_DEDUP_MS = 10 * 60 * 1000;
const processedCalls = new Set<string>();

const PLACEHOLDER_VUOTI = new Set([
  '',
  'n/a',
  'na',
  'none',
  'null',
  'undefined',
  '{}',
  '[]',
  '""',
]);

function isObject(value: unknown): value is Dict {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function getCall(payload: Dict): Dict {
  return isObject(payload.call) ? payload.call : payload;
}

function estraiEvento(payload: Dict): string {
  return (
    asString(payload.event) ||
    asString(payload.event_type) ||
    asString(payload.type) ||
    asString(getCall(payload).event)
  );
}

// La descrizione puo' arrivare in punti diversi del payload Retell (analisi
// standard oppure custom analysis data configurata sull'agente).
function estraiDescrizione(payload: Dict, call: Dict): string {
  const analisi: Dict[] = [
    payload.call_analysis,
    payload.analysis,
    call.call_analysis,
    call.analysis,
  ].filter(isObject);

  const custom: Dict[] = [];
  for (const a of analisi) {
    if (isObject(a.custom_analysis_data)) custom.push(a.custom_analysis_data);
    if (isObject(a.custom_data)) custom.push(a.custom_data);
  }

  const campi = [
    'descrizione_dettagliata',
    'descrizione',
    'sommario_problema',
    'sommario',
    'description',
    'summary',
    'problem',
  ];

  const candidati: string[] = [];
  for (const campo of campi) {
    candidati.push(asString(payload[campo]));
    candidati.push(asString(call[campo]));
    for (const c of custom) candidati.push(asString(c[campo]));
  }
  for (const a of analisi) {
    candidati.push(asString(a.call_summary));
    candidati.push(asString(a.summary));
  }

  return candidati.find((t) => t.length > 0 && !PLACEHOLDER_VUOTI.has(t.toLowerCase())) ?? '';
}

function estraiTelefono(payload: Dict, call: Dict): string | null {
  const campiInbound = [
    'from_number',
    'caller_number',
    'caller',
    'user_number',
    'user_phone_number',
    'customer_number',
    'phone_number',
    'to_number',
  ];
  const campiOutbound = [
    'to_number',
    'customer_number',
    'callee_number',
    'phone_number',
    'from_number',
  ];
  const direzione = asString(call.direction ?? payload.direction).toLowerCase();
  const campi = direzione === 'outbound' ? campiOutbound : campiInbound;

  for (const campo of campi) {
    const raw = asString(call[campo]) || asString(payload[campo]);
    if (!raw) continue;
    const normalizzato = normalizzaTelefono(raw);
    const cifre = normalizzato.replace(/\D/g, '');
    if (cifre.length >= 6 && cifre.length <= 15) return normalizzato;
  }
  return null;
}

// Offset di Europe/Rome nell'istante dato, in ms (cambia con l'ora legale).
function offsetRomaMs(data: Date): number {
  const nome =
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'Europe/Rome',
      timeZoneName: 'longOffset',
    })
      .formatToParts(data)
      .find((p) => p.type === 'timeZoneName')?.value ?? 'GMT';
  const m = /GMT([+-])(\d{1,2})(?::(\d{2}))?/.exec(nome);
  return m
    ? (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] ?? '0')) * 60_000
    : 0;
}

// Le date storiche 'DD/MM/YYYY, HH:MM' sono ora di parete di Roma, non del
// processo (UTC): convertile nell'istante UTC corretto per il confronto.
function romaWallMs(aaaa: number, mm: number, gg: number, hh: number, min: number): number {
  const fintoUtc = Date.UTC(aaaa, mm - 1, gg, hh, min);
  const primo = fintoUtc - offsetRomaMs(new Date(fintoUtc));
  return fintoUtc - offsetRomaMs(new Date(primo));
}

function parseDataCreazione(valore: unknown): number | null {
  if (typeof valore !== 'string') return null;
  const m = valore.trim().match(/^(\d{2})\/(\d{2})\/(\d{4}),\s*(\d{2}):(\d{2})$/);
  if (m) {
    const [, gg, mm, aaaa, hh, min] = m;
    return romaWallMs(Number(aaaa), Number(mm), Number(gg), Number(hh), Number(min));
  }
  const parsed = Date.parse(valore);
  return Number.isNaN(parsed) ? null : parsed;
}

// Se durante la chiamata il tool MCP ha gia' creato un ticket per lo stesso
// numero, il fallback del webhook non deve duplicarlo.
async function esisteTicketRecente(
  telefono: string,
  config: EnvConfig
): Promise<boolean> {
  const result = await query<{ data_creazione: unknown }>(
    `SELECT data_creazione FROM tickets
     WHERE telefono_chiamante = ? OR telefono = ?
     ORDER BY rowid DESC LIMIT 100`,
    [telefono, telefono],
    config
  );
  const soglia = Date.now() - FINESTRA_DEDUP_MS;
  return result.rows.some((r) => {
    const ts = parseDataCreazione(r.data_creazione);
    return ts !== null && ts >= soglia;
  });
}

export async function retellWebhookHandler(
  req: Request,
  res: Response,
  config: EnvConfig
): Promise<void> {
  try {
    const payload: Dict = isObject(req.body) ? req.body : {};
    const call = getCall(payload);
    const evento = estraiEvento(payload);
    const callId =
      asString(call.call_id) ||
      asString(call.id) ||
      asString(payload.call_id) ||
      asString(payload.id);

    console.log(
      `[Retell Webhook] evento=${evento || 'n/d'} call_id=${callId || 'n/d'}`
    );

    if (evento !== 'call_ended') {
      res.status(200).json({ ok: true, azione: 'ignorato', motivo: 'evento non gestito' });
      return;
    }

    if (callId && processedCalls.has(callId)) {
      res.status(200).json({ ok: true, azione: 'ignorato', motivo: 'chiamata gia elaborata' });
      return;
    }

    const descrizione = estraiDescrizione(payload, call);
    const telefono = estraiTelefono(payload, call);

    if (descrizione) {
      res.status(200).json({ ok: true, azione: 'ignorato', motivo: 'descrizione presente' });
      return;
    }

    if (telefono && (await esisteTicketRecente(telefono, config))) {
      if (callId) processedCalls.add(callId);
      res.status(200).json({
        ok: true,
        azione: 'ignorato',
        motivo: 'ticket recente gia presente per questo numero',
      });
      return;
    }

    const ctx: ToolContext = {
      callerNumber: telefono,
      callId: callId || null,
    };

    const risultato = await creaTicketAssistenza(
      {
        cliente: DATA_GENERICA,
        contatto: DATA_GENERICA,
        modulo_software: DATA_GENERICA,
        sommario_problema: DATA_GENERICA,
        descrizione_dettagliata: DATA_GENERICA,
        priorita: 'BASSA',
        telefono: telefono ?? undefined,
      },
      config,
      ctx
    );

    if (callId) {
      if (processedCalls.size > 1000) processedCalls.clear();
      processedCalls.add(callId);
    }

    console.log(
      `[Retell Webhook] Ticket generico creato: ${risultato.ticket_id} telefono=${telefono ?? 'n/d'}`
    );
    res.status(200).json({
      ok: true,
      azione: 'ticket_creato',
      ticket_id: risultato.ticket_id,
      telefono,
    });
  } catch (error) {
    console.error('[Retell Webhook] Errore gestione webhook:', error);
    res.status(500).json({ ok: false, errore: 'Errore interno' });
  }
}
