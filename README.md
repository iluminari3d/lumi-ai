# Lumi AI

Il piccolo server tra la chat di Lumi sul sito e Claude (Anthropic).

- `src/rules.js`: chi è Lumi, cosa può dire, cosa non deve fare mai.
- `src/index.js`: riceve le domande dal sito, aggiunge regole e catalogo, chiama Claude, applica i limiti.
- Ogni notte ricostruisce il catalogo da `iluminari3d.com/products.json`.
- Limiti: 40 messaggi al giorno per visitatore, 1500 al giorno per tutto il sito (modificabili in `wrangler.toml`).
- La chiave API è un secret di Cloudflare (`ANTHROPIC_API_KEY`), mai nel codice.
- Salute: `GET /health`.

## WhatsApp (in prova)

`src/whatsapp.js` risponde solo su `/whatsapp` (webhook di WhatsApp Cloud API). La chat del sito non cambia.

- `WA_MODE=draft` (predefinito): Lumi non scrive mai ai clienti. Ogni messaggio diventa una bozza che arriva a Francesco sul WhatsApp aziendale. Lui risponde con `ok 12`, `12 istruzioni`, `12= testo`, `no 12`, `bozze`. Quello che approva parte senza la presentazione di Lumi.
- `WA_MODE=auto`: le domande facili ricevono subito la risposta di Lumi (con "Ciao, sono Lumi, l'assistente AI di I Luminari 3D" al primo messaggio); il resto passa a Francesco.
- Se qualcuno risponde dall'app WhatsApp Business, Lumi resta zitto con quel cliente per `WA_SILENCE_HOURS` ore (predefinito 6).
- Segreti da mettere nella dashboard: `WA_TOKEN`, `WA_APP_SECRET`, `WA_VERIFY_TOKEN`. Variabili: `WA_PHONE_ID`, `OWNER_WA` (solo cifre), `WA_MODE`, `WA_DAILY` (predefinito 300).
- WhatsApp fa arrivare le bozze a Francesco solo se lui ha scritto al numero aziendale nelle ultime 24 ore: basta mandare `bozze` una volta al giorno.
