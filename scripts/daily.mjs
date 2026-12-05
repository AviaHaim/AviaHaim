// Daily job: find new publications on PubMed for each field, summarize them in Hebrew
// with Claude (when ANTHROPIC_API_KEY is set), write docs/data/<field>.json, and send a
// web-push notification to every subscribed phone.
import fs from "node:fs";
import webpush from "web-push";
import Anthropic from "@anthropic-ai/sdk";

const cfg = JSON.parse(fs.readFileSync("scripts/config.json", "utf8"));
const EUTILS = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils";
const EXCLUDE = /Erratum|Comment|Letter|Retraction|Published Erratum|Editorial/i;
const PRIORITY = ["Practice Guideline", "Guideline", "Consensus Development Conference", "Meta-Analysis", "Systematic Review", "Randomized Controlled Trial", "Multicenter Study", "Clinical Trial"];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function get(url) {
  for (let i = 0; i < 3; i++) {
    const r = await fetch(url);
    if (r.ok) return r.text();
    await sleep(1500 * (i + 1));
  }
  throw new Error("PubMed request failed: " + url);
}
const decode = (s) => s.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, "&").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
const pick = (xml, re) => { const m = xml.match(re); return m ? decode(m[1]) : ""; };

async function search(field) {
  const term = encodeURIComponent(`${field.query} AND hasabstract`);
  const j = JSON.parse(await get(`${EUTILS}/esearch.fcgi?db=pubmed&retmode=json&retmax=60&sort=relevance&datetype=edat&reldate=3&term=${term}`));
  const ids = j.esearchresult?.idlist || [];
  if (!ids.length) return [];
  await sleep(400);
  const xml = await get(`${EUTILS}/efetch.fcgi?db=pubmed&retmode=xml&id=${ids.join(",")}`);
  const arts = xml.split("<PubmedArticle>").slice(1).map((a) => {
    const types = [...a.matchAll(/<PublicationType[^>]*>([^<]+)<\/PublicationType>/g)].map((m) => m[1]);
    const abs = [...a.matchAll(/<AbstractText([^>]*)>([\s\S]*?)<\/AbstractText>/g)].map((m) => { const l = m[1].match(/Label="([^"]+)"/); return (l ? l[1] + ": " : "") + decode(m[2]); }).join("\n");
    const doi = pick(a, /<ArticleId IdType="doi">([^<]+)<\/ArticleId>/);
    const pmid = pick(a, /<PMID[^>]*>(\d+)<\/PMID>/);
    const y = pick(a, /<PubDate>[\s\S]*?<Year>(\d{4})<\/Year>/), mo = pick(a, /<PubDate>[\s\S]*?<Month>([^<]+)<\/Month>/);
    return { pmid, doi, title: pick(a, /<ArticleTitle>([\s\S]*?)<\/ArticleTitle>/), journal: pick(a, /<Journal>[\s\S]*?<Title>([\s\S]*?)<\/Title>/), date: [mo, y].filter(Boolean).join(" "), types, abstract: abs };
  });
  const score = (a) => { const i = PRIORITY.findIndex((p) => a.types.includes(p)); return i < 0 ? 99 : i; };
  return arts.filter((a) => a.pmid && a.abstract && !a.types.some((t) => EXCLUDE.test(t))).sort((a, b) => score(a) - score(b)).slice(0, 12);
}

const TYPE_HE = { "Practice Guideline": "הנחיה קלינית", Guideline: "הנחיה קלינית", "Consensus Development Conference": "קונצנזוס", "Meta-Analysis": "מטא־אנליזה", "Systematic Review": "סקירה שיטתית", "Randomized Controlled Trial": "ניסוי מבוקר", Review: "סקירה" };
const typeHe = (types) => TYPE_HE[PRIORITY.concat(["Review"]).find((p) => types.includes(p))] || "מחקר מקורי";

async function summarize(field, arts) {
  const base = arts.map((a) => ({ type: typeHe(a.types), journal: a.journal, date: a.date, title_en: a.title, title_he: a.title, summary_he: "", bottom_line_he: "", url: `https://pubmed.ncbi.nlm.nih.gov/${a.pmid}/`, video: [] }));
  if (!process.env.ANTHROPIC_API_KEY || !arts.length) return base.slice(0, 8);
  const client = new Anthropic();
  const prompt = `You prepare a daily digest for a Hebrew-speaking physician in the field "${field.he}".
Below are new PubMed records with abstracts. Choose the 6-8 most clinically important (guidelines, meta-analyses and randomized trials first) and order them by importance.
Use only facts in the abstracts. Never invent numbers.
Return ONLY a JSON array; each element: {"i": <index>, "title_he": "...", "summary_he": "3-4 Hebrew sentences: question, design, main result with numbers", "bottom_line_he": "one Hebrew sentence on clinical relevance", "video": ["4-5 short Hebrew lines, max 8 words each, telling the story"]}

${arts.map((a, i) => `[${i}] ${a.title}\nJournal: ${a.journal} (${a.date}); Types: ${a.types.join(", ")}\n${a.abstract.slice(0, 3000)}`).join("\n\n")}`;
  try {
    const res = await client.beta.messages.create({
      model: "claude-opus-5-5",
      max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "medium" },
      messages: [{ role: "user", content: prompt }],
    });
    if (res.stop_reason === "refusal") return base.slice(0, 8);
    const text = res.content.filter((b) => b.type === "text").map((b) => b.text).join("");
    const arr = JSON.parse(text.slice(text.indexOf("["), text.lastIndexOf("]") + 1));
    return arr.filter((x) => base[x.i]).map((x) => ({ ...base[x.i], title_he: x.title_he, summary_he: x.summary_he, bottom_line_he: x.bottom_line_he, video: x.video || [] }));
  } catch (e) {
    console.error("Claude summary failed, using titles only:", e.message);
    return base.slice(0, 8);
  }
}

const out = { at: new Date().toISOString(), fields: [] };
for (const f of cfg.fields) {
  const items = await summarize(f, await search(f));
  fs.writeFileSync(`docs/data/${f.id}.json`, JSON.stringify({ at: out.at, field: f.he, items }, null, 1));
  out.fields.push({ id: f.id, he: f.he, count: items.length, top: items[0] || null });
  console.log(`${f.he}: ${items.length} items`);
}
fs.writeFileSync("docs/data/index.json", JSON.stringify(out, null, 1));

// Push notifications
let push = { subscriptions: [] };
try { push = JSON.parse(process.env.PUSH_CONFIG || "{\"subscriptions\":[]}"); } catch (e) { console.error("PUSH_CONFIG is not valid JSON"); }
const subs = push.subscriptions || [];
const status = { at: out.at, hasConfig: !!process.env.PUSH_CONFIG, subscriptions: subs.length, hasKeys: !!(push.privateKey && push.publicKey), results: [] };
if (subs.length && push.privateKey) {
  webpush.setVapidDetails("https://github.com", push.publicKey, push.privateKey);
  const top = out.fields.find((f) => f.top)?.top;
  const total = out.fields.reduce((s, f) => s + f.count, 0);
  const payload = JSON.stringify(top
    ? { title: `העדכון היומי: ${total} פרסומים חדשים`, body: `${top.title_he}${top.bottom_line_he ? " · " + top.bottom_line_he : ""}`, url: "./" }
    : { title: "העדכון היומי", body: "אין פרסומים חדשים היום בתחומים שלך.", url: "./" });
  for (const s of subs) {
    const host = (() => { try { return new URL(s.endpoint).host; } catch { return "?"; } })();
    try { const r = await webpush.sendNotification(s, payload, { TTL: 6 * 3600, urgency: "high" }); status.results.push({ host, ok: true, status: r.statusCode }); console.log("push sent", host, r.statusCode); }
    catch (e) { status.results.push({ host, ok: false, status: e.statusCode || null, error: String(e.body || e.message).slice(0, 300) }); console.error("push failed:", host, e.statusCode, e.body || e.message); }
  }
}
fs.writeFileSync("docs/data/push-status.json", JSON.stringify(status, null, 1));
