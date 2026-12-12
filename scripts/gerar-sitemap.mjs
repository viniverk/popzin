// Gera o sitemap.xml com a página inicial, termos, política e um link por produto ativo (popzin.com.br/?p=ID).
// Roda sozinho todo dia pelo GitHub Actions (.github/workflows/sitemap.yml) — não precisa mexer.
import { writeFileSync, readFileSync } from "node:fs";

const SITE = "https://popzin.com.br";
const cfg = readFileSync(new URL("../config.js", import.meta.url), "utf8");
const apiKey = cfg.match(/apiKey:\s*"([^"]+)"/)?.[1], projectId = cfg.match(/projectId:\s*"([^"]+)"/)?.[1];
if (!apiKey || !projectId) throw new Error("config.js sem apiKey/projectId");

const produtos = [];
let pagina = "";
do {
  const r = await fetch(`https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/produtos?pageSize=300&key=${apiKey}${pagina ? "&pageToken=" + pagina : ""}`);
  if (!r.ok) throw new Error(`Firestore ${r.status}`);
  const j = await r.json();
  for (const d of j.documents || []) {
    try { const p = JSON.parse(d.fields.json.stringValue); if (p && p.ativo !== false) produtos.push({ ...p, _upd: d.updateTime }); } catch {}
  }
  pagina = j.nextPageToken || "";
} while (pagina);

const dia = s => String(s || new Date().toISOString()).slice(0, 10);
const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const ultimo = produtos.map(p => p._upd).sort().pop();
const urls = [
  { loc: `${SITE}/`, lastmod: dia(ultimo), prioridade: "1.0", freq: "daily" },
  ...produtos.sort((a, b) => +a.id - +b.id).map(p => ({ loc: `${SITE}/?p=${+p.id}`, lastmod: dia(p._upd), prioridade: "0.8", freq: "weekly",
    img: String(p.foto || "").startsWith("http") ? p.foto : p.foto ? `${SITE}/${String(p.foto).replace(/^\/+/, "")}` : "", nome: p.nome })),
  { loc: `${SITE}/termos.html`, prioridade: "0.3", freq: "yearly" },
  { loc: `${SITE}/politica.html`, prioridade: "0.3", freq: "yearly" },
];
const xml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">
${urls.map(u => `  <url>
    <loc>${esc(u.loc)}</loc>${u.lastmod ? `\n    <lastmod>${u.lastmod}</lastmod>` : ""}
    <changefreq>${u.freq}</changefreq>
    <priority>${u.prioridade}</priority>${u.img ? `\n    <image:image><image:loc>${esc(u.img)}</image:loc><image:title>${esc(u.nome)}</image:title></image:image>` : ""}
  </url>`).join("\n")}
</urlset>
`;
writeFileSync(new URL("../sitemap.xml", import.meta.url), xml);
console.log(`sitemap.xml: ${urls.length} endereços (${produtos.length} produtos)`);
