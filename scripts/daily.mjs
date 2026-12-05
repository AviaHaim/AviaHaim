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
const decode = (s) => s.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d)).replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, "&").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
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


// Data for the pictures on each slide, pulled from the abstract text.
function level(types) {
  if (types.some((t) => /Guideline|Consensus/.test(t))) return 0;
  if (types.includes("Meta-Analysis") || types.includes("Systematic Review")) return 1;
  if (types.includes("Randomized Controlled Trial")) return 2;
  if (types.some((t) => /Clinical Trial|Observational|Cohort|Comparative/.test(t))) return 3;
  return 4;
}
const num = (x) => +String(x).replace(/,/g, "").replace("−", "-");
function extractViz(a, design, results, concl) {
  const txt = a.abstract.replace(/ | /g, " ");
  const studies = txt.match(/(\d[\d,]*)\s+(?:randomi[sz]ed controlled |randomi[sz]ed |clinical |eligible |observational )?(studies|trials|RCTs|articles)\b/i);
  const people = txt.match(/(?:n\s*=\s*(\d[\d,]*))|(\d[\d,]*)\s+(?:adult |pediatric |paediatric |older |elderly |surgical |consecutive |eligible )?(patients|participants|subjects|adults|children|women|men|parturients|infants|individuals)\b/i);
  const n = people ? num(people[1] || people[2]) : null;
  const methods = { studies: studies ? num(studies[1]) : null, n: n && n < 10_000_000 ? n : null, rct: a.types.includes("Randomized Controlled Trial") };
  const vs = a.title.match(/(.{3,60}?)\s+(?:versus|vs\.?|compared with|or)\s+(.{3,60}?)(?:\s+(?:for|in|on|during|after|among|:)|[:.]|$)/i);
  if (vs) methods.arms = [vs[1].replace(/^.*\b(of|effect of|efficacy of|comparison of)\s+/i, "").trim(), vs[2].trim()].map((x) => x.slice(0, 40));
  const res = {};
  const pair = (results || txt).match(/(\d+(?:\.\d+)?)\s?%\s*(?:\([^)]*\)\s*)?(?:vs\.?|versus|compared with|and)\s*(\d+(?:\.\d+)?)\s?%/i);
  if (pair) res.bars = [num(pair[1]), num(pair[2])];
  const eff = (results || txt).match(/\b(RR|OR|HR|MD|SMD|WMD|RD|aOR|aHR|IRR)\b\s*[=:,]?\s*(-?\d+(?:\.\d+)?)[\s\S]{0,40}?95\s?%\s*CI[:,]?\s*\[?\(?(-?\d+(?:\.\d+)?)\s*(?:to|–|—|,|-)\s*(-?\d+(?:\.\d+)?)/i);
  if (eff) res.effect = { kind: eff[1].toUpperCase(), est: num(eff[2]), lo: num(eff[3]), hi: num(eff[4]) };
  if (!res.bars && !res.effect) { const big = (results || "").replace(/95\s?%\s*(CI|confidence)/gi, "").match(/(\d+(?:\.\d+)?)\s?%/); if (big) res.big = big[1] + "%"; }
  const c = (concl || "").toLowerCase();
  const verdict = /cautious|uncertain|limited|insufficient|not establish|further (research|studies)|low[- ]certainty|warrant/.test(c) ? "caution" : /no (significant )?difference|did not (improve|reduce|differ)|not associated|no benefit|similar/.test(c) ? "neutral" : "positive";
  return { level: level(a.types), methods, res, verdict };
}

// English digest built straight from the abstract (no API key needed).
const TYPE_EN = { "Practice Guideline": "Clinical guideline", Guideline: "Clinical guideline", "Consensus Development Conference": "Consensus statement", "Meta-Analysis": "Meta-analysis", "Systematic Review": "Systematic review", "Randomized Controlled Trial": "Randomized trial", Review: "Review" };
const typeEn = (types) => TYPE_EN[PRIORITY.concat(["Review"]).find((p) => types.includes(p))] || "Original study";
const words = (t, n) => { const w = t.split(/\s+/); return w.length > n ? w.slice(0, n).join(" ") + "…" : t; };
const sentences = (t) => (t || "").replace(/https?:\/\/\S+/g, "").replace(/\s+/g, " ").split(/(?<=[.!?])\s+(?=[A-Z(\[])/).map((x) => x.trim()).filter(Boolean);
function englishDigest(a) {
  const sec = {};
  for (const line of a.abstract.split("\n")) {
    const m = line.match(/^([A-Z][A-Za-z ,&/]+?):\s*(.*)$/);
    const key = m ? m[1].toLowerCase() : "text";
    sec[key] = ((sec[key] || "") + " " + (m ? m[2] : line)).trim();
  }
  const find = (...ks) => { for (const k of Object.keys(sec)) if (ks.some((x) => k.includes(x))) return sec[k]; return ""; };
  const all = sentences(a.abstract.replace(/^[A-Z][A-Za-z ,&/]+?:\s*/gm, ""));
  let aim = find("objective", "aim", "purpose", "background", "introduction");
  let design = find("method", "design", "setting", "participant", "patient");
  let results = find("result", "finding", "measurement");
  let concl = find("conclusion", "interpretation", "implication");
  if (!design && !results && all.length > 2) {
    // Unstructured abstract: sort sentences by what they say.
    const M = /\b(randomi[sz]ed|enrolled|included|searched|identified|retrospective|prospective|cohort|we (analy[sz]ed|reviewed|conducted|performed)|databases?|participants|were assigned|were allocated)\b/i;
    const R = /(\d|significant|reduced|increased|improved|associated with|no difference|did not differ|higher|lower)/i;
    const C = /\b(in conclusion|we conclude|these (findings|results|data) (suggest|indicate|support)|suggests? that|should be|may be|support the use)\b/i;
    const last = all.length - 1;
    const cI = all.findIndex((x, i) => i > 0 && C.test(x));
    const cStart = cI > 0 ? cI : last;
    concl = all.slice(cStart).join(" ");
    const body = all.slice(0, cStart);
    const mI = body.findIndex((x) => M.test(x));
    aim = (mI > 0 ? body.slice(0, mI) : body.slice(0, 1)).join(" ");
    design = mI >= 0 ? body.slice(mI).filter((x) => M.test(x) && !/\d+(\.\d+)?\s?%/.test(x)).join(" ") : "";
    const META = /(reported as|expressed as|evaluated (with|using)|assessed (with|using)|risk of bias|RoB|heterogeneity was|Stata|PRISMA|RevMan|GRADE|were (conducted|performed|pooled|calculated)|registered|protocol|random-effects|fixed-effect)/i;
    results = body.slice(Math.max(mI, 1)).filter((x) => R.test(x) && !META.test(x) && !design.includes(x)).join(" ");
  }
  aim = aim || all[0] || "";
  concl = concl || all[all.length - 1] || "";
  const resultS = sentences(results || all.slice(1, -1).join(" "));
  const keyResult = resultS.find((x) => /\d/.test(x)) || resultS[0] || "";
  const summary = [sentences(aim)[0], sentences(design)[0], keyResult].filter(Boolean).map((x) => words(x, 45)).join(" ");
  const bottom = words(sentences(concl)[0] || "", 40);
  const video = [typeEn(a.types) + " · " + a.journal, words(sentences(aim).slice(-1)[0] || "", 18), design ? words(sentences(design)[0], 18) : "", words(keyResult, 22), bottom ? words(bottom, 22) : ""].filter(Boolean);
  const slides = [
    { label: typeEn(a.types), text: a.title },
    { label: "Aim", text: words(sentences(aim).slice(-1)[0] || "", 40) },
    { label: "Methods", text: words(sentences(design).slice(0, 2).join(" "), 45) },
    { label: "Results", text: words(resultS.slice(0, 2).join(" "), 50) },
    { label: "Conclusion", text: words(sentences(concl).slice(0, 2).join(" "), 45) },
    { label: "Source", text: `${a.journal} · ${a.date}\npubmed.ncbi.nlm.nih.gov/${a.pmid}` },
  ].filter((x) => x.text && x.text.trim());
  const viz = extractViz(a, design, results, concl);
  return { type: typeEn(a.types), journal: a.journal, date: a.date, title_en: "", title_he: a.title, summary_he: summary, bottom_line_he: bottom, url: `https://pubmed.ncbi.nlm.nih.gov/${a.pmid}/`, video, slides, viz };
}

async function summarize(field, arts) {
  const base = arts.map((a) => ({ type: typeHe(a.types), journal: a.journal, date: a.date, title_en: a.title, title_he: a.title, summary_he: "", bottom_line_he: "", url: `https://pubmed.ncbi.nlm.nih.gov/${a.pmid}/`, video: [] }));
  if (!process.env.ANTHROPIC_API_KEY || !arts.length) return arts.slice(0, 8).map(englishDigest);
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
if (process.env.SKIP_PUSH) console.log("Refresh only: no notification");
else if (subs.length && push.privateKey) {
  webpush.setVapidDetails("https://github.com", push.publicKey, push.privateKey);
  const top = out.fields.find((f) => f.top)?.top;
  const total = out.fields.reduce((s, f) => s + f.count, 0);
  const payload = JSON.stringify(top
    ? { title: `Daily update: ${total} new papers`, body: `${top.title_he}${top.bottom_line_he ? " · " + top.bottom_line_he : ""}`.slice(0, 300), url: "./" }
    : { title: "Daily update", body: "No new papers today in your fields.", url: "./" });
  for (const s of subs) {
    const host = (() => { try { return new URL(s.endpoint).host; } catch { return "?"; } })();
    try { const r = await webpush.sendNotification(s, payload, { TTL: 6 * 3600, urgency: "high" }); status.results.push({ host, ok: true, status: r.statusCode }); console.log("push sent", host, r.statusCode); }
    catch (e) { status.results.push({ host, ok: false, status: e.statusCode || null, error: String(e.body || e.message).slice(0, 300) }); console.error("push failed:", host, e.statusCode, e.body || e.message); }
  }
}
fs.writeFileSync("docs/data/push-status.json", JSON.stringify(status, null, 1));
