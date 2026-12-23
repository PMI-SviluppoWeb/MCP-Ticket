# MCP Ticket Server

Model Context Protocol (MCP) Server per la gestione ticket di assistenza tecnica, con supporto per ricerca vettoriale (pgvector) e integrazione Retell AI via SSE.

## 🚀 Caratteristiche

- **Transport SSE** - Server-Sent Events per integrazione cloud (Retell AI, ecc.)
- **Autenticazione Bearer Token** - Sicurezza per endpoint MCP
- **PostgreSQL/Supabase** - Database relazionale con pgvector per embedding
- **4 Tools MCP** - Knowledge base, ticket management, client lookup
- **TypeScript Strict** - Type safety completa
- **Connection Pooling** - Gestione efficiente connessioni DB

## 📋 Tools Esposi

| Tool | Descrizione |
|------|-------------|
| `ricerca_knowledge_base` | Cerca soluzioni tecniche (vector + full-text fallback) |
| `crea_ticket_assistenza` | Crea nuovo ticket con priorità ALTA/MEDIA/BASSA, email e telefono del cliente |
| `verifica_stato_ticket` | Controlla stato e soluzione ticket esistente |
| `identifica_cliente_da_telefono` | Riconosce cliente da numero telefonico |
| `richiedi_intervento_umano` | Fa squillare il reparto richiesto via Asterisk ARI: assistenza (102), amministrazione (101), commerciale (interno 201) |

## 🛠 Installazione

```bash
# Clona e installa dipendenze
npm install

# Copia e configura variabili d'ambiente
cp .env.example .env
# Modifica .env con le tue credenziali

# Compila TypeScript
npm run build

# Inizializza database (crea tabelle, indici, dati esempio)
npm run db:init

# Avvia server
npm start

# Development con hot reload
npm run dev
```

## ⚙️ Configurazione (.env)

```env
# Server
PORT=3000
NODE_ENV=development

# MCP Auth (genera con: openssl rand -hex 32)
MCP_BEARER_TOKEN=your_secure_token_here

# Database - Opzione 1: PostgreSQL diretto
DATABASE_URL=postgresql://user:pass@host:5432/dbname

# Database - Opzione 2: Supabase
# SUPABASE_URL=https://xxx.supabase.co
# SUPABASE_SERVICE_ROLE_KEY=xxx

# OpenAI (per embedding knowledge base)
OPENAI_API_KEY=sk-xxx
OPENAI_EMBEDDING_MODEL=text-embedding-3-small

# Vector Search
VECTOR_SIMILARITY_THRESHOLD=0.7
VECTOR_MAX_RESULTS=5

# Asterisk ARI (centralino Nethesis) - tool richiedi_intervento_umano
ASTERISK_ARI_URL=http://192.168.1.100:8088/ari
ASTERISK_ARI_USER=your_ari_username
ASTERISK_ARI_PASS=your_ari_password
ASTERISK_ARI_TIMEOUT_MS=10000
```

## 🗄 Schema Database

Le tabelle vengono create automaticamente con `npm run db:init`:

```sql
-- Clienti
CREATE TABLE clienti (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  nome VARCHAR(255) NOT NULL,
  azienda VARCHAR(255),
  telefono VARCHAR(50) NOT NULL UNIQUE,
  email VARCHAR(255),
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Tickets
CREATE TABLE tickets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  cliente VARCHAR(255) NOT NULL,
  contatto VARCHAR(255) NOT NULL,
  modulo_software VARCHAR(100) NOT NULL,
  sommario_problema VARCHAR(500) NOT NULL,
  descrizione_dettagliata TEXT NOT NULL,
  priorita VARCHAR(10) CHECK (priorita IN ('ALTA','MEDIA','BASSA')),
  stato VARCHAR(20) DEFAULT 'APERTO' CHECK (stato IN ('APERTO','IN_LAVORAZIONE','CHIUSO','ANNULLATO')),
  data_creazione TIMESTAMPTZ DEFAULT NOW(),
  soluzione TEXT
);

-- Knowledge Base (con pgvector)
CREATE TABLE knowledge_base (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  contenuto TEXT NOT NULL,
  embedding vector(1536),
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Indice vettoriale HNSW per cosine similarity
CREATE INDEX idx_knowledge_base_embedding 
ON knowledge_base USING hnsw (embedding vector_cosine_ops);
```

## 🔌 Integrazione Retell AI

Configura Retell AI per chiamare il tuo MCP server:

> [!important] Numero chiamante nella URL MCP
> La URL del server MCP in Retell deve includere la query string con il numero
> del chiamante e l'id chiamata: `?caller={{user_number}}&call={{call_id}}`.
> Il server accetta anche gli alias `user_number` e `user_phone_number`, ma il
> valore deve essere una variabile Retell risolta (mai un placeholder letterale
> come `{{user_phone_number}}`). Nei log del server deve comparire
> `[MCP] Numero chiamante ricevuto: +39...`; se non compare, il numero non sta
> arrivando e il ticket non avra' `telefono_chiamante`.

```json
{
  "mcp_servers": [{
    "url": "https://your-domain.com/sse?caller={{user_number}}&call={{call_id}}",
    "headers": {
      "Authorization": "Bearer YOUR_MCP_BEARER_TOKEN"
    }
  }]
}
```

L'endpoint SSE è: `https://your-domain.com/sse`
L'endpoint messaggi: `https://your-domain.com/messages?sessionId=<session_id>`

### Webhook post-chiamata (`call_ended`)

Configura il post-call webhook di Retell su:

```
POST https://your-domain.com/webhook/retell
```

(alias: `/retell/webhook`)

Quando arriva l'evento `call_ended` con descrizione/sommario vuoto (chiamata
chiusa subito o cliente senza informazioni), il server registra comunque un
ticket di assistenza con il solo numero del chiamante e tutti gli altri campi
valorizzati a `Generico`. Se durante la chiamata il tool MCP ha già creato un
ticket per lo stesso numero negli ultimi 10 minuti, il webhook non duplica.
Imposta `RETELL_WEBHOOK_SECRET` per proteggere l'endpoint (header
`x-retell-webhook-secret` oppure query `?secret=...`).

## 📝 Esempi Uso Tools

### ricerca_knowledge_base
```json
{
  "name": "ricerca_knowledge_base",
  "arguments": { "query": "errore connessione database postgresql" }
}
```

### crea_ticket_assistenza
```json
{
  "name": "crea_ticket_assistenza",
  "arguments": {
    "cliente": "Mario Rossi",
    "contatto": "Mario Rossi",
    "email": "mario@rossi.it",
    "telefono": "+39 02 1234567",
    "modulo_software": "Fatturazione",
    "sommario_problema": "Errore calcolo IVA",
    "descrizione_dettagliata": "Il sistema applica IVA 22% invece di 10% per prodotti editoriali",
    "priorita": "ALTA"
  }
}
```

`telefono_chiamante` nel ticket è il numero da cui il cliente ha chiamato:
Retell lo passa al server nella query string della connessione MCP
(`caller={{user_number}}`), quindi viene salvato anche se l'LLM non lo compila
o se il cliente detta un recapito diverso. `telefono` resta il recapito
telefonico del cliente (se il cliente non ne fornisce uno, si usa il chiamante);
`canale` viene impostato a `telefono`. `email` è opzionale: va compilata
quando il cliente la comunica, altrimenti il server la estrae dal testo di
`contatto` (destinato al solo nome del referente).

### verifica_stato_ticket
```json
{
  "name": "verifica_stato_ticket",
  "arguments": { "ticket_id": "uuid-del-ticket" }
}
```

### identifica_cliente_da_telefono
```json
{
  "name": "identifica_cliente_da_telefono",
  "arguments": { "telefono": "+39 02 1234567" }
}
```

## 🐳 Docker

Build multi-stage (`Dockerfile`): `deps` → `builder` (tsc) → `runner` (alpine + tini),
avvia `node dist/server.js` sulla porta 3000. Le variabili d'ambiente arrivano da `.env`
(incluso nel `.gitignore`, mai nell'immagine grazie a `.dockerignore`).

### Avvio base (server esposto su localhost:3000)

```bash
docker compose up --build -d
curl http://localhost:3000/health
```

### Con ngrok (opzionale, per esporre il server pubblicamente)

Richiede `NGROK_AUTHTOKEN` nel `.env`:

```bash
docker compose --profile ngrok up --build -d
```

La dashboard di ngrok è disponibile su `http://localhost:4040`.

### Comandi utili

```bash
docker compose logs -f mcp-server   # log
docker compose ps                    # stato (Health: healthy/degraded)
docker compose down                  # stop e rimozione container
```

## 🧪 Testing

```bash
# Health check
curl http://localhost:3000/health

# Test SSE connection (richiede token)
curl -H "Authorization: Bearer YOUR_TOKEN" http://localhost:3000/sse

# Lista tools via MCP
curl -H "Authorization: Bearer YOUR_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","method":"tools/list","id":1}' \
  http://localhost:3000/messages?sessionId=xxx
```

## 📁 Struttura Progetto

```
src/
├── server.ts              # Entry point MCP + Express + SSE
├── types/index.ts         # TypeScript types & Zod schemas
├── db/
│   ├── pool.ts           # PostgreSQL connection pool
│   └── init.ts           # Database initialization & schema
├── auth/
│   └── middleware.ts     # Bearer token authentication
└── tools/
    ├── index.ts          # Tool registry & executor
    ├── ricercaKnowledgeBase.ts
    ├── creaTicketAssistenza.ts
    ├── verificaStatoTicket.ts
    └── identificaClienteDaTelefono.ts
```

## 🔒 Sicurezza

- **Bearer Token** obbligatorio per tutti gli endpoint MCP
- **Helmet.js** consigliato in produzione per headers sicurezza
- **Rate limiting** consigliato (express-rate-limit)
- **HTTPS** obbligatorio in produzione
- **Service Role Key** Supabase (non anon key) per accesso DB

## 📄 Licenza

MIT