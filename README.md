# Train Tracker / Kde je vlak

[Česky](#česky) · [English](#english)

Web: https://mrsimonm.github.io/train-tracker/

## Česky

Jednoduchá stránka, která ukáže, kde je vlak v Česku: velký stav, zpoždění, poslední stanice, očekávaný příjezd s odpočtem, poloha na mapě a hotová zpráva ke zkopírování. Obnovuje se každých 60 sekund a upozorní na stará data.

**Soubory**

- `index.html`: celá stránka
- `worker.js`: proxy pro Cloudflare Workers
- `wrangler.toml`: nastavení proxy

**Proč proxy?** GRAPP (Správa železnic) nepovoluje čtení dat přímo z prohlížeče (CORS). Worker data načte na serveru a každý vlak drží 45 sekund v paměti.

**Zprovoznění živých dat (Cloudflare zdarma)**

1. Na [dash.cloudflare.com](https://dash.cloudflare.com) vytvoř nový Worker s názvem `train-tracker-proxy`.
2. Otevři editor kódu, vlož celý `worker.js` a dej Deploy. (Nebo v terminálu: `npx wrangler deploy`.)
3. Adresu `https://….workers.dev` vlož do `DEFAULT_PROXY` v `index.html`. Na zkoušku ji stačí vložit na stránce do Nastavení proxy.

**Omezení:** GRAPP zná jen vlaky, které právě jedou nebo brzy pojedou, takže datum funguje pro dnešek a noční vlaky. U mezinárodních vlaků má časy jen na českém území, takže příjezd platí pro hranice.

**Soukromí:** stránka nic nesbírá. Poslední číslo vlaku a adresa proxy zůstávají jen ve tvém prohlížeči.

## English

A single page that shows where a Czech train is: big status, delay, last station, expected arrival with a countdown, position on a map, and a ready-to-copy message in Czech. It refreshes every 60 seconds and warns when data is stale.

**Files**

- `index.html`: the whole page
- `worker.js`: the Cloudflare Workers proxy
- `wrangler.toml`: proxy configuration

**Why a proxy?** GRAPP (the Czech railway administration's train map) sends no CORS headers, so browsers can't read it directly. The worker reads it server-side and caches each train for 45 seconds.

**Turning on live data (Cloudflare free plan)**

1. On [dash.cloudflare.com](https://dash.cloudflare.com), create a Worker named `train-tracker-proxy`.
2. Open the code editor, paste all of `worker.js` and press Deploy. (Or in a terminal: `npx wrangler deploy`.)
3. Put its `https://….workers.dev` address into `DEFAULT_PROXY` in `index.html`. To try it first, paste it into "Nastavení proxy" on the page.

**Limits:** GRAPP only knows trains that are running or about to run, so the date works for today and for overnight trains. For international trains it only has times inside Czechia, so the arrival shown is at the border.

**Privacy:** the page collects nothing. The last train number and the proxy address stay in your browser.

**Tests:** `npm test` (Node 22, no packages to install)

## Data

© Správa železnic. GRAPP states that its data may not be used without the owner's consent. This is an unofficial personal project, not affiliated with Správa železnic. / GRAPP uvádí, že data nelze užívat bez souhlasu vlastníka. Toto je neoficiální osobní projekt.
