# MEGA MCP — tutto il tuo MEGA dentro Claude

Connettore MCP remoto che porta l'intero account MEGA (mega.nz) dentro Claude,
come **connettore personalizzato** di claude.ai. Da qualsiasi chat (anche dal
telefono) Claude può leggere, scrivere, organizzare, caricare e condividere i
file, senza Mac, senza MEGAcmd e senza passaggi manuali.

## Strumenti

| Strumento | Cosa fa |
| --- | --- |
| `mega_list` | Elenca una cartella (`/` = Cloud Drive, `cestino:/` = Cestino). |
| `mega_find` | Cerca per nome in tutto l'account o in una cartella, con filtro file/cartelle. |
| `mega_info` | Dettagli di un elemento; per le cartelle totale ricorsivo di file e spazio. |
| `mega_quota` | Spazio usato, libero, totale e traffico. |
| `mega_read_text` | Legge un file di testo (md, txt, csv, json, codice…). |
| `mega_write_text` | Crea o sostituisce un file di testo (la versione vecchia va nel Cestino). |
| `mega_append_text` | Aggiunge righe in fondo a un file di testo (es. il *Diario progetti*). |
| `mega_mkdir` | Crea cartelle, comprese quelle intermedie. |
| `mega_rename` | Rinomina file e cartelle. |
| `mega_move` | Sposta file e cartelle; dal Cestino serve anche a ripristinare. |
| `mega_copy` | Copia file o cartelle intere dentro MEGA, senza scaricare nulla. |
| `mega_delete` | Sposta nel Cestino; con `permanent=true` elimina per sempre. |
| `mega_empty_trash` | Svuota il Cestino (richiede `confirm=true`). |
| `mega_export_link` | Link pubblico mega.nz di un file o di una cartella. |
| `mega_unexport` | Revoca il link pubblico. |
| `mega_direct_link` | Link HTTPS temporaneo di download diretto (riproducibile, importabile da altri strumenti). |
| `mega_upload_from_url` | Salva su MEGA un file da un link (diretto, Google Drive, Dropbox, output di altri strumenti). |
| `mega_create_upload_link` | Pagina web temporanea per caricare file dal telefono in una cartella. |
| `mega_import_link` | Importa nel proprio account un link mega.nz ricevuto da altri. |
| `mega_job_status` | Stato dei caricamenti e delle importazioni in corso o recenti. |
| `mega_refresh` | Ricarica l'elenco dei file se sono stati cambiati da un'altra app. |

I caricamenti grandi continuano in background: Claude ne controlla lo stato con
`mega_job_status`. I link temporanei (download diretto e pagina di caricamento)
sono firmati con `AUTH_TOKEN` e scadono da soli.

Il server è un servizio Node (Express + `megajs` + SDK MCP ufficiale,
transport Streamable HTTP stateless). Le credenziali MEGA vivono **solo** nelle
variabili d'ambiente del servizio di hosting, mai nella chat.

## Deploy su Hugging Face Spaces (gratuito, consigliato)

Space Docker con i file di questa cartella (`Dockerfile`, `server.js`,
`package.json`, `package-lock.json`) e un README con `sdk: docker` e
`app_port: 7860`. Nel Dockerfile dello Space va l'impronta del token
(`ENV AUTH_TOKEN_SHA256=…`); nei segreti dello Space (Settings → Variables and
secrets) solo `MEGA_EMAIL` e `MEGA_PASSWORD`. L'indirizzo pubblico per i link
temporanei si ricava da `SPACE_HOST`. URL del connettore:
`https://<utente>-<space>.hf.space/mcp/<token>`.

Rispetto a Render: 16 GB di memoria invece di 512 MB, sospensione solo dopo 48
ore senza richieste (Render dopo 15 minuti), nessun limite di ore mensili.

## Deploy su Render (gratuito)

Il servizio è già descritto in `render.yaml` alla radice del repository: ogni
push su questo ramo viene ripubblicato da Render in automatico.

Prima installazione:

1. [render.com](https://render.com) → **New** → **Blueprint** → repository
   `doctorplastic79-cmd/claude-skills`, ramo di questo connettore.
2. Variabili d'ambiente: `MEGA_EMAIL`, `MEGA_PASSWORD`; `AUTH_TOKEN` lo genera
   Render. `RENDER_EXTERNAL_URL` la imposta Render da solo e serve per i link
   temporanei (altrove si può usare `PUBLIC_URL`).
3. Su claude.ai → **Impostazioni** → **Connettori** → **Aggiungi connettore
   personalizzato** → URL `https://<servizio>.onrender.com/mcp/<AUTH_TOKEN>`.

## Limiti e sicurezza

- **Piano gratuito Render**: il servizio si addormenta dopo ~15 minuti di
  inattività; la prima richiesta successiva può impiegare 30–60 secondi.
  Un caricamento lungo lasciato senza altre richieste può essere interrotto
  dallo spegnimento.
- **2FA**: `megajs` non supporta la verifica in due passaggi.
- **AUTH_TOKEN è parte dell'URL** e firma i link temporanei: non condividerlo.
  Rigenerarlo su Render revoca il connettore e tutti i link temporanei.
- **Link pubblici e temporanei**: chi li riceve può scaricare il contenuto
  (i link mega.nz finché non vengono revocati, quelli diretti fino alla scadenza).
- **Eliminazioni**: di default tutto va nel Cestino ed è recuperabile;
  l'eliminazione definitiva e lo svuotamento del Cestino sono irreversibili.
- `mega_append_text` sostituisce il file con la versione allungata ed elimina
  la precedente (MEGA non modifica i file sul posto).

## Sviluppo locale

```bash
cd mega-mcp
npm ci
AUTH_TOKEN=test MEGA_EMAIL=... MEGA_PASSWORD=... npm start
# endpoint: http://localhost:10000/mcp/test
```
