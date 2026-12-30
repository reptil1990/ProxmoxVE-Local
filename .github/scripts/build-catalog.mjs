// Builds catalog.json from the data community-scripts.org embeds in its pages.
// Usage: node build-catalog.mjs <catalog.json> [--full]
import fs from "node:fs";

const SITE = "https://community-scripts.org";
const UA = "Mozilla/5.0 (compatible; ProxmoxVE-Local-catalog/1.0)";
const CONCURRENCY = 4;
const out = process.argv[2];
const full = process.argv.includes("--full");
if (!out) throw new Error("usage: build-catalog.mjs <catalog.json> [--full]");

async function fetchText(url) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": UA } });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      if (attempt >= 4) throw new Error(`${url}: ${err.message}`);
      await new Promise((r) => setTimeout(r, attempt * 3000));
    }
  }
}

// Next.js streams its data as escaped string chunks; long strings live in
// separate length-prefixed "T" rows and are referenced as "$<id>".
function flightPayload(html) {
  const re = /self\.__next_f\.push\(\[1,("(?:[^"\\]|\\.)*")\]\)/g;
  let payload = "";
  for (let m; (m = re.exec(html)); ) payload += JSON.parse(m[1]);
  const buf = Buffer.from(payload, "utf8");
  const texts = new Map();
  const rowRe = /(?<![0-9a-zA-Z])([0-9a-f]+):T([0-9a-f]+),/g;
  for (let m; (m = rowRe.exec(payload)); ) {
    const start = Buffer.byteLength(payload.slice(0, m.index + m[0].length));
    texts.set(m[1], buf.subarray(start, start + parseInt(m[2], 16)).toString("utf8"));
  }
  return { payload, texts };
}

function objectAt(payload, start) {
  let depth = 0;
  let inString = false;
  for (let i = start; i < payload.length; i++) {
    const c = payload[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return JSON.parse(payload.slice(start, i + 1));
  }
  throw new Error("unterminated object in page data");
}

function resolveRefs(value, texts) {
  if (typeof value === "string") {
    if (value.startsWith("$$")) return value.slice(1);
    const ref = /^\$([0-9a-f]+)$/.exec(value);
    return ref && texts.has(ref[1]) ? texts.get(ref[1]) : value;
  }
  if (Array.isArray(value)) return value.map((v) => resolveRefs(v, texts));
  if (value && typeof value === "object") {
    for (const k of Object.keys(value)) value[k] = resolveRefs(value[k], texts);
  }
  return value;
}

function listCards(html) {
  const { payload } = flightPayload(html);
  const cards = new Map();
  const re = /\{"id":"[^"]+","slug":"/g;
  for (let m; (m = re.exec(payload)); ) {
    const card = objectAt(payload, m.index);
    if (card.script_updated !== undefined) cards.set(card.slug, card);
  }
  return cards;
}

function detailRecord(html) {
  const { payload, texts } = flightPayload(html);
  const marker = '"scriptData":{"script":';
  const at = payload.indexOf(marker);
  if (at < 0) return null;
  const record = resolveRefs(objectAt(payload, at + marker.length), texts);
  if (record.repository_data) delete record.repository_data.changelog;
  return record;
}

const previous = new Map();
if (fs.existsSync(out)) {
  for (const s of JSON.parse(fs.readFileSync(out, "utf8")).scripts) previous.set(s.slug, s);
}

const home = await fetchText(`${SITE}/`);
const cards = listCards(home ?? "");
if (cards.size < 300) throw new Error(`only ${cards.size} scripts found on the start page, layout changed?`);

const scripts = [];
const todo = [];
for (const [slug, card] of cards) {
  const old = previous.get(slug);
  if (!full && old && old.script_updated === card.script_updated) scripts.push(old);
  else todo.push(slug);
}
console.log(`${cards.size} scripts listed, ${todo.length} to fetch, ${scripts.length} unchanged`);

const failed = [];
await Promise.all(
  Array.from({ length: CONCURRENCY }, async () => {
    for (let slug; (slug = todo.pop()); ) {
      const html = await fetchText(`${SITE}/scripts/${slug}`);
      const record = html && detailRecord(html);
      if (record?.slug === slug) scripts.push(record);
      else if (previous.has(slug)) scripts.push(previous.get(slug));
      else failed.push(slug);
      await new Promise((r) => setTimeout(r, 250));
    }
  }),
);
if (failed.length) console.warn(`no data for: ${failed.join(", ")}`);
if (failed.length > cards.size / 10) throw new Error("too many detail pages without data, layout changed?");

scripts.sort((a, b) => a.slug.localeCompare(b.slug));
const categories = new Map();
const types = new Map();
for (const s of scripts) {
  for (const c of s.expand?.categories ?? []) categories.set(c.id, c);
  if (s.expand?.type) types.set(s.expand.type.id, { id: s.expand.type.id, type: s.expand.type.type });
}

const lines = [
  `{"source":${JSON.stringify(SITE)},`,
  `"categories":${JSON.stringify([...categories.values()].sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0) || a.name.localeCompare(b.name)))},`,
  `"types":${JSON.stringify([...types.values()].sort((a, b) => a.type.localeCompare(b.type)))},`,
  `"scripts":[`,
  scripts.map((s) => JSON.stringify(s)).join(",\n"),
  `]}`,
];
fs.writeFileSync(out, lines.join("\n") + "\n");
console.log(`wrote ${scripts.length} scripts, ${categories.size} categories, ${types.size} types`);
