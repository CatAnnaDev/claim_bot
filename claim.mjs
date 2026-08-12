import { chromium } from 'playwright-extra';
import stealth from 'puppeteer-extra-plugin-stealth';
import { promises as fsp } from 'fs';

chromium.use(stealth());

const token = process.env.ARGUS_TWITCH_OAUTH;
const channels = (process.argv.slice(2).join(',') || '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const FIXED = channels.length > 0;
const TARGETS_FILE = process.env.ARGUS_TARGETS_FILE || 'claimer/targets.txt';

if (!token) {
  console.error('argus[claim]: ARGUS_TWITCH_OAUTH manquant');
  process.exit(1);
}

const CLIENT_ID = '';
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const ts = () => new Date().toLocaleTimeString('fr-FR', { hour12: false });
const CHEST_SEL =
  ".claimable-bonus__icon, button[aria-label*='Réclamer'], button[aria-label*='Claim']";

const browser = await chromium.launch({
  channel: 'chrome',
  headless: true,
  args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio'],
});
const context = await browser.newContext({ userAgent: UA });
await context.addCookies([{ name: 'auth-token', value: token, domain: '.twitch.tv', path: '/' }]);

console.log(
  FIXED
    ? `argus[claim]: mode fixe sur ${channels.join(', ')}`
    : `argus[claim]: mode AUTO (suit les chaines live ecrites par argus)`
);

const pages = new Map();

async function dismissGates(page) {
  for (const sel of [
    'button[data-a-target="consent-banner-accept"]',
    'button[data-a-target="player-overlay-mature-accept"]',
    'button[data-a-target="content-classification-gate-overlay-start-watching-button"]',
  ]) {
    const el = await page.$(sel).catch(() => null);
    if (el) await el.click().catch(() => {});
  }
}

async function isLive(channel) {
  try {
    const res = await context.request.post('https://gql.twitch.tv/gql', {
      headers: { 'Client-Id': CLIENT_ID, 'Content-Type': 'text/plain;charset=UTF-8' },
      data: JSON.stringify({ query: `query{user(login:"${channel}"){stream{id}}}` }),
    });
    const j = await res.json();
    return !!j?.data?.user?.stream;
  } catch (_) {
    return false;
  }
}

async function desired() {
  if (FIXED) {
    const out = [];
    for (const ch of channels) {
      if (await isLive(ch)) out.push(ch);
    }
    return out;
  }
  try {
    const txt = await fsp.readFile(TARGETS_FILE, 'utf8');
    return txt.split('\n').map((s) => s.trim().toLowerCase()).filter(Boolean);
  } catch (_) {
    return [];
  }
}

async function openChannel(channel) {
  const page = await context.newPage();
  page.on('crash', () => console.error(`argus[claim]: page crash ${channel}`));
  let pinged = false;
  page.on('request', (r) => {
    if (r.url().includes('spade') && !pinged) {
      pinged = true;
      console.log(`argus[claim]: ${channel} compte comme regarde`);
    }
  });
  page.on('response', async (res) => {
    try {
      if (!res.url().includes('gql.twitch.tv/gql')) return;
      if (!(res.request().postData() || '').includes('ClaimCommunityPoints')) return;
      const txt = await res.text();
      if (txt.includes('currentPoints')) {
        console.log(`[${ts()}] argus[claim]: COFFRE reclame sur ${channel} (+points) !`);
      }
    } catch (_) {}
  });
  try {
    await page.goto(`https://www.twitch.tv/${channel}`, {
      waitUntil: 'domcontentloaded',
      timeout: 60000,
    });
  } catch (e) {
    console.error(`argus[claim]: chargement ${channel}: ${e.message}`);
  }
  let lastClaim = 0;
  const timer = setInterval(async () => {
    if (Date.now() - lastClaim < 12000) return;
    try {
      await dismissGates(page);
      const handle = await page.$(CHEST_SEL);
      if (!handle) return;
      lastClaim = Date.now();
      await handle.click({ timeout: 2000 }).catch(() => {});
      await handle.dispose().catch(() => {});
      await page.waitForTimeout(1500);
      const gone = await page
        .evaluate((sel) => !document.querySelector(sel), CHEST_SEL)
        .catch(() => true);
      // Kasada rejette le claim automatise (integrity) -> on ne logge que les vrais succes
      if (gone) console.log(`[${ts()}] argus[claim]: COFFRE reclame sur ${channel} (+points)`);
    } catch (_) {}
  }, 2000);
  pages.set(channel, { page, timer });
}

async function closeChannel(channel) {
  const e = pages.get(channel);
  if (!e) return;
  clearInterval(e.timer);
  await e.page.close().catch(() => {});
  pages.delete(channel);
}

let lastActive = '\0';

async function reconcile() {
  const want = new Set(await desired());
  for (const ch of [...pages.keys()]) {
    if (!want.has(ch)) await closeChannel(ch);
  }
  for (const ch of want) {
    if (!pages.has(ch)) await openChannel(ch);
  }
  // securite anti-conso : fermer tout onglet dont le stream est passe hors ligne
  for (const ch of [...pages.keys()]) {
    if (!(await isLive(ch))) {
      console.log(`argus[claim]: ${ch} hors ligne -> onglet ferme`);
      await closeChannel(ch);
    }
  }
  const active = [...pages.keys()].sort().join(', ');
  if (active !== lastActive) {
    lastActive = active;
    console.log(`argus[claim]: chaines minees actives (${pages.size}): ${active || 'aucune'}`);
  }
}

await reconcile();
setInterval(reconcile, 15000);
