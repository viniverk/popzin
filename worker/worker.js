/* =====================================================================
   PopZin — servidor de pagamentos (Cloudflare Worker)
   ---------------------------------------------------------------------
   Rotas:
     POST /pix            cria o pedido + cobrança Pix no Mercado Pago
     POST /cartao         paga com cartão (token do formulário seguro do Mercado Pago)
     GET  /pedido/:id?t=  status do pedido para o cliente (link secreto)
     POST /pedido/:id/novo-pix  pedido com Pix expirado: gera um novo Pix com os mesmos itens
     POST /pedido/:id/pix-whats painel gera o Pix de um pedido feito pelo WhatsApp (confirma sozinho quando pagar)
     POST /buscar         "Acompanhe seu pedido": número + e-mail → devolve o link secreto
     POST /webhook        aviso do Mercado Pago (pagamento aprovado)
     POST /notificar      painel avisa mudança de status → e-mail ao cliente
     POST /telegram       botões do bot no grupo (Eu pego / Embalado / Entregue) — chamado pelo próprio Telegram
     POST /taxas          painel pede as taxas do Mercado Pago dos pedidos pagos que ainda não têm
     POST /pedido-whats   site avisa que entrou um pedido pelo WhatsApp → WhatsApp para a loja
     (cron)               a cada 5 min: expira pedidos não pagos (Pix em 30 min; pedido pelo WhatsApp sem confirmar em 2 h)

   Variáveis (Cloudflare → Worker → Settings → Variables and Secrets):
     MP_ACCESS_TOKEN   (secret) Access Token do Mercado Pago
     FIREBASE_SA       (secret) JSON inteiro da conta de serviço do Firebase
     FIREBASE_PROJECT  popzin
     ORIGENS           https://popzin.com.br,https://www.popzin.com.br,https://viniverk.github.io
     RESEND_API_KEY    (secret) chave do Resend para enviar e-mails (sem ela, nada é enviado)
     SITE_URL          https://popzin.com.br   ·   EMAIL_DE  PopZin <pedidos@popzin.com.br>
   Opcionais: MP_API (padrão https://api.mercadopago.com), MINUTOS_PIX (padrão 5)
   ===================================================================== */

const UF_NORTE_NORDESTE = ["AC","AP","AM","PA","RO","RR","TO","AL","BA","CE","MA","PB","PE","PI","RN","SE"];

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const cors = corsHeaders(req, env);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    try {
      if (req.method === "POST" && url.pathname === "/pix") { await limitar(env.LIMITE_PIX, req, "Muitas tentativas. Aguarde um minuto e tente de novo.");
        return json(await criarPix(req, env, url), 200, cors); }
      if (req.method === "POST" && url.pathname === "/cartao") { await limitar(env.LIMITE_CARTAO, req, "Muitas tentativas com cartão. Aguarde um minuto ou pague com Pix.");
        return json(await pagarCartao(req, env, url), 200, cors); }
      const mw = url.pathname.match(/^\/pedido\/([a-z0-9]{6,40})\/pix-whats$/);
      if (req.method === "POST" && mw) return json(await pixWhats(mw[1], req, env, url), 200, cors);
      const mn = url.pathname.match(/^\/pedido\/([a-z0-9]{6,40})\/novo-pix$/);
      if (req.method === "POST" && mn) { await limitar(env.LIMITE_PIX, req, "Muitas tentativas. Aguarde um minuto e tente de novo.");
        return json(await novoPix(mn[1], req, env, url), 200, cors); }
      const m = url.pathname.match(/^\/pedido\/([a-z0-9]{6,40})$/);
      if (req.method === "GET" && m) return json(await statusPedido(m[1], url.searchParams.get("t") || "", env), 200, cors);
      if (req.method === "POST" && url.pathname === "/cotacao") { await limitar(env.LIMITE_PIX, req, "Muitas tentativas. Aguarde um minuto e tente de novo.");
        return json(await cotacao(req, env), 200, cors); }
      if (req.method === "POST" && url.pathname === "/espera") { await limitar(env.LIMITE_BUSCA, req, "Muitas tentativas. Aguarde um minuto e tente de novo.");
        return json(await entrarEspera(req, env), 200, cors); }
      if (req.method === "POST" && url.pathname === "/buscar") { await limitar(env.LIMITE_BUSCA, req, "Muitas tentativas. Aguarde um minuto e tente de novo.");
        return json(await buscarPedido(req, env), 200, cors); }
      if (req.method === "POST" && url.pathname === "/pedido-whats") { await limitar(env.LIMITE_BUSCA, req, "Muitas tentativas. Aguarde um minuto e tente de novo.");
        return json(await pedidoWhats(req, env), 200, cors); }
      if (req.method === "GET" && url.pathname === "/catalogo") return await catalogo(req, env, ctx, cors);
      if (req.method === "POST" && url.pathname === "/telegram") return await telegramWebhook(req, env);
      if (req.method === "POST" && url.pathname === "/telegram/atualizar") return json(await atualizarTg(req, env), 200, cors);
      if (req.method === "POST" && url.pathname === "/telegram/abertos") return json(await mandarAbertosTg(req, env), 200, cors);
      if (req.method === "POST" && (url.pathname === "/teste-avisos" || url.pathname === "/teste-whats")) return json(await testeAvisos(req, env), 200, cors);
      if (req.method === "POST" && url.pathname === "/taxas") return json(await buscarTaxas(req, env), 200, cors);
      if (req.method === "POST" && url.pathname === "/notificar") return json(await notificar(req, env), 200, { ...cors, "Access-Control-Allow-Headers": "Content-Type, Authorization" });
      if (url.pathname === "/webhook") {
        if (!(await assinaturaValida(req, url, env))) return new Response("assinatura inválida", { status: 401 });
        ctx?.waitUntil ? ctx.waitUntil(webhook(req, url, env)) : await webhook(req, url, env); return new Response("ok"); }
      if (url.pathname === "/") return json({ ok: true, servico: "PopZin pagamentos" }, 200, cors);
      return json({ erro: "Rota não encontrada" }, 404, cors);
    } catch (e) {
      const status = e.status || 500;
      if (status >= 500) console.error(e.stack || e.message);
      return json({ erro: e.publico || "Não foi possível concluir agora. Tente de novo em instantes." }, status, cors);
    }
  },
  async scheduled(_evt, env, ctx) { ctx.waitUntil(expirarPendentes(env)); ctx.waitUntil(recuperarExpirados(env).catch(e => console.error("recuperar", e.message))); ctx.waitUntil(expirarWhats(env).catch(e => console.error("expirar whats", e.message))); ctx.waitUntil(avisarEspera(env).catch(e => console.error("espera", e.message))); },
};

/* ---------------------------------------------------------------- util */
function json(obj, status = 200, headers = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...headers } });
}
function corsHeaders(req, env) {
  const origem = req.headers.get("Origin") || "";
  const ok = (env.ORIGENS || "").split(",").map(s => s.trim()).filter(Boolean);
  return origem && ok.includes(origem)
    ? { "Access-Control-Allow-Origin": origem, "Access-Control-Allow-Methods": "GET,POST,OPTIONS", "Access-Control-Allow-Headers": "Content-Type, Authorization", "Vary": "Origin" }
    : {};
}
/* ---------------------------------------------------- proteção contra robôs */
const ipDe = req => req.headers.get("CF-Connecting-IP") || req.headers.get("X-Forwarded-For")?.split(",")[0].trim() || "sem-ip";
// limite de tentativas por IP (Rate Limiting do Cloudflare, configurado no wrangler.toml)
async function limitar(limitador, req, msg) {
  if (!limitador) return;
  const { success } = await limitador.limit({ key: ipDe(req) }).catch(() => ({ success: true }));
  if (!success) throw erroPublico(msg, 429);
}
// "não sou robô" (Cloudflare Turnstile) — só exige depois que TURNSTILE_SECRET for cadastrado
async function conferirHumano(env, req, tokenTs) {
  if (!env.TURNSTILE_SECRET) return;
  if (!tokenTs) throw erroPublico("Confirme a verificação de segurança e tente de novo.", 403);
  const form = new FormData();
  form.append("secret", env.TURNSTILE_SECRET); form.append("response", String(tokenTs).slice(0, 2048)); form.append("remoteip", ipDe(req));
  const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form }).then(x => x.json()).catch(() => null);
  if (!r?.success) throw erroPublico("A verificação de segurança expirou. Tente de novo.", 403);
}

// 3 cartões recusados em 1 minuto no mesmo IP → cartão bloqueado por 30 min para esse IP (o Pix continua)
const MIN_BLOQUEIO = 30;
const idIp = async req => "ip" + hexDe(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("popzin:" + ipDe(req)))).slice(0, 32);
const hexDe = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
async function conferirBloqueio(env, req) {
  const doc = await fs(env, `/bloqueios/${await idIp(req)}`).catch(() => null);
  const ate = doc?.fields?.ate?.stringValue;
  if (ate && Date.parse(ate) > Date.now()) throw erroPublico("Por segurança, o pagamento com cartão foi pausado por alguns minutos. Você pode pagar com Pix agora.", 429);
}
async function registrarRecusa(env, req) {
  if (!env.LIMITE_RECUSAS) return;
  const { success } = await env.LIMITE_RECUSAS.limit({ key: ipDe(req) }).catch(() => ({ success: true }));
  if (success) return;
  const ate = new Date(Date.now() + MIN_BLOQUEIO * 60000).toISOString();
  await fs(env, `/bloqueios/${await idIp(req)}`, { method: "PATCH", body: JSON.stringify({ fields: { ate: { stringValue: ate } } }) }).catch(e => console.error("bloqueio", e.message));
  console.warn("cartão bloqueado para um IP até", ate);
}

function erroPublico(msg, status = 400) { const e = new Error(msg); e.publico = msg; e.status = status; return e; }
const r2 = v => Math.round(v * 100) / 100;
const so = (s, n) => String(s ?? "").trim().slice(0, n);
const digitos = s => String(s ?? "").replace(/\D/g, "");
function cpfValido(c) {
  c = digitos(c); if (c.length !== 11 || /^(\d)\1+$/.test(c)) return false;
  for (const t of [9, 10]) { let s = 0; for (let i = 0; i < t; i++) s += +c[i] * (t + 1 - i); if (((s * 10) % 11) % 10 !== +c[t]) return false; }
  return true;
}
const hex = n => [...crypto.getRandomValues(new Uint8Array(n))].map(b => b.toString(16).padStart(2, "0")).join("");
function isoBrasilia(d) {           // 2026-11-14T10:30:00.000-03:00 (formato aceito pelo Mercado Pago)
  const t = new Date(d.getTime() - 3 * 3600e3).toISOString().replace("Z", "");
  return `${t}-03:00`;
}

/* ------------------------------------------------- Firestore (admin) */
let tokenCache = { valor: "", ate: 0 };
function b64url(bytes) { let s = ""; bytes.forEach(b => s += String.fromCharCode(b)); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); }
async function googleToken(env) {
  if (tokenCache.valor && Date.now() < tokenCache.ate - 60e3) return tokenCache.valor;
  const sa = JSON.parse(env.FIREBASE_SA);
  const agora = Math.floor(Date.now() / 1000);
  const enc = o => b64url(new TextEncoder().encode(JSON.stringify(o)));
  const corpo = `${enc({ alg: "RS256", typ: "JWT" })}.${enc({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/datastore", aud: sa.token_uri || "https://oauth2.googleapis.com/token", iat: agora, exp: agora + 3600 })}`;
  const pem = sa.private_key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const chave = await crypto.subtle.importKey("pkcs8", Uint8Array.from(atob(pem), c => c.charCodeAt(0)), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const assinatura = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", chave, new TextEncoder().encode(corpo)));
  const r = await fetch(sa.token_uri || "https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `grant_type=${encodeURIComponent("urn:ietf:params:oauth:grant-type:jwt-bearer")}&assertion=${corpo}.${b64url(assinatura)}`,
  });
  const j = await r.json();
  if (!r.ok) throw new Error("Google token: " + JSON.stringify(j));
  tokenCache = { valor: j.access_token, ate: Date.now() + (j.expires_in || 3600) * 1000 };
  return tokenCache.valor;
}
const fsBase = env => `https://firestore.googleapis.com/v1/projects/${env.FIREBASE_PROJECT}/databases/(default)/documents`;
async function fs(env, caminho, opts = {}) {
  const r = await fetch(`${fsBase(env)}${caminho}`, { ...opts, headers: { Authorization: `Bearer ${await googleToken(env)}`, "Content-Type": "application/json", ...(opts.headers || {}) } });
  if (r.status === 404 && (!opts.method || opts.method === "GET")) return null;
  const t = await r.text();
  if (!r.ok) { const e = new Error(`Firestore ${r.status}: ${t.slice(0, 300)}`); e.fsStatus = r.status; throw e; }
  return t ? JSON.parse(t) : {};
}
const lerJson = d => { try { return JSON.parse(d.fields.json.stringValue); } catch { return null; } };
async function listarProdutos(env) {
  let out = [], token = "";
  do {
    const j = await fs(env, `/produtos?pageSize=300${token ? `&pageToken=${encodeURIComponent(token)}` : ""}`);
    (j?.documents || []).forEach(d => { const o = lerJson(d); if (o) out.push({ ...o, _nome: d.name }); });
    token = j?.nextPageToken || "";
  } while (token);
  return out;
}
/* preço de custo (coleção "custos", só admin): gravado em cada item do pedido para o painel calcular o lucro.
   Se falhar, o pedido segue normalmente sem o custo. */
async function lerCustos(env) {
  try {
    const j = await fs(env, "/custos?pageSize=300"), m = {};
    (j?.documents || []).forEach(d => { const o = lerJson(d); if (o && +o.custo > 0) m[+o.id] = +o.custo; });
    return m;
  } catch { return {}; }
}
const comCusto = (itens, custos) => itens.map(i => {
  if (Array.isArray(i.componentes)) { const cs = i.componentes.map(c => custos[+c.id]); return cs.every(v => v > 0) ? { ...i, custoUn: r2(cs.reduce((s, v) => s + v, 0)) } : i; }
  return custos[+i.id] ? { ...i, custoUn: custos[+i.id] } : i;
});
async function lerConfig(env) { const d = await fs(env, "/config/loja"); return (d && lerJson(d)) || {}; }
async function lerPedido(env, id) { const d = await fs(env, `/pedidos/${id}`); return d ? { doc: d, dados: lerJson(d) || {}, status: d.fields.status?.stringValue } : null; }
function camposPedido(dados, status, extra = {}) {
  return { criado: { timestampValue: dados.criado }, status: { stringValue: status }, json: { stringValue: JSON.stringify(dados) }, ...extra };
}
/* grava o pedido só se ninguém mexeu nele desde a leitura (evita contar duas vezes) */
async function gravarPedidoSe(env, ped, dados, status) {
  const campos = camposPedido(dados, status, ped.doc.fields.expira ? { expira: ped.doc.fields.expira } : {});
  for (const k of ["mpId", "token", "criado"]) if (ped.doc.fields[k]) campos[k] = ped.doc.fields[k];
  const id = ped.doc.name.split("/").pop();
  try {
    await fs(env, `/pedidos/${id}?currentDocument.updateTime=${encodeURIComponent(ped.doc.updateTime)}`, { method: "PATCH", body: JSON.stringify({ fields: campos }) });
    return true;
  } catch (e) { if (e.fsStatus === 400 || e.fsStatus === 409 || e.fsStatus === 412) return false; throw e; }
}

/* ------------------------------------------------------ preço e frete */
function regiaoPorUF(fretes, uf) {
  const chaves = Object.keys(fretes || {});
  const nne = UF_NORTE_NORDESTE.includes(String(uf).toUpperCase());
  return chaves.find(k => nne ? /norte|nordeste/i.test(k) : /sul|sudeste|centro/i.test(k)) || chaves[0];
}
// estoque de uma cor: número cadastrado; cores antigas sem número seguem só o estoque do produto
const estoqueCor = c => c.esgotado ? 0 : (c.estoque === undefined || c.estoque === null || c.estoque === "" ? Infinity : Math.max(0, +c.estoque || 0));
/* Preço de lançamento: produto marcado como lançamento e com preço "de" maior que o preço → só 1 unidade por cliente (CPF)
   sai no preço promocional; as outras saem pelo preço cheio ("de"). Desliga na aba Loja (lancLimite = false). */
const lancLimitado = (p, cfg) => cfg.lancLimite !== false && !!p.novo && +p.de > +p.preco;
const idUsoLanc = async (cpf, pid) => "u" + hexDe(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`popzin-lanc:${String(cpf).replace(/\D/g, "")}:${+pid}`))).slice(0, 40);
async function lancUsados(env, cpf, itens, produtos, cfg) {
  const usados = new Set();
  const ids = [...new Set((itens || []).map(i => +i.id))].filter(id => { const p = produtos.find(x => +x.id === id); return p && lancLimitado(p, cfg); });
  await Promise.all(ids.map(async id => { if (await fs(env, `/usoLanc/${await idUsoLanc(cpf, id)}`).catch(() => null)) usados.add(id); }));
  return usados;
}
/* Link especial de lançamento (painel → Loja → Campanha): config.linksLanc = [{h, pid, limite, expira}],
   h = SHA-256 do código que vai no link (?lanc=…). Com o código válido, aquele produto sai no preço de lançamento
   até "limite" unidades por CPF (somando as compras feitas pelo link), em vez de 1. */
const hashLink = async cod => hexDe(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("popzin-link:" + String(cod || "").trim()))).slice(0, 32);
const idUsoLink = async (cpf, pid, h) => "k" + hexDe(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`popzin-linklanc:${String(cpf).replace(/\D/g, "")}:${+pid}:${h}`))).slice(0, 40);
async function infoLanc(env, cpf, itens, produtos, cfg, cod) {
  const usados = await lancUsados(env, cpf, itens, produtos, cfg), extra = {};
  let link = null;
  if (cod && /^[A-Za-z0-9]{6,32}$/.test(String(cod))) {
    const h = await hashLink(cod);
    const l = (Array.isArray(cfg.linksLanc) ? cfg.linksLanc : []).find(x => x && x.h === h && Date.parse(x.expira) > Date.now());
    const p = l && produtos.find(x => +x.id === +l.pid);
    if (p && lancLimitado(p, cfg) && (itens || []).some(i => +i.id === +l.pid)) {
      const uso = await fs(env, `/usoLancLink/${await idUsoLink(cpf, l.pid, h)}`).catch(() => null);
      const ja = +(uso?.fields?.q?.integerValue || 0);
      const limite = Math.min(50, Math.max(1, +l.limite || 5));
      extra[+l.pid] = Math.max(limite - ja, 0);
      link = { h, pid: +l.pid };
    }
  }
  return { usados, extra, link };
}
async function registrarUsoLanc(env, dados) {
  const cpf = dados.cliente?.cpf; if (!cpf) return;
  const lk = dados.lancLink;
  if (lk?.h) {
    const q = (dados.itens || []).filter(i => i.lanc && +i.id === +lk.pid).reduce((s, i) => s + (+i.q || 0), 0);
    if (q > 0) {
      const caminho = `/usoLancLink/${await idUsoLink(cpf, lk.pid, lk.h)}`;
      const uso = await fs(env, caminho).catch(() => null);
      await fs(env, caminho, { method: "PATCH", body: JSON.stringify({ fields: { q: { integerValue: String(+(uso?.fields?.q?.integerValue || 0) + q) }, pedido: { stringValue: dados.id }, em: { timestampValue: new Date().toISOString() } } }) })
        .catch(e => console.error("usoLancLink", dados.id, e.message));
    }
  }
  for (const id of new Set((dados.itens || []).filter(i => i.lanc).map(i => +i.id)))
    await fs(env, `/usoLanc/${await idUsoLanc(cpf, id)}`, { method: "PATCH", body: JSON.stringify({ fields: { pedido: { stringValue: dados.id }, em: { timestampValue: new Date().toISOString() } } }) })
      .catch(e => console.error("usoLanc", dados.id, e.message));
}

/* Combo Mini Pop (aba Loja → comboMini): o cliente escolhe N minis pagos + 1 de brinde, todos do tipo configurado,
   pode repetir. Paga os N mais caros dos escolhidos (o mais barato sai de brinde; com preços iguais, tanto faz). */
/* categoria (tipo) desligada na aba Loja → os produtos dela saem do site e não podem ser comprados */
const tipoDesligado = (cfg, p) => (Array.isArray(cfg.tipos) ? cfg.tipos : []).some(t => t && t.id === p.tipo && t.ativo === false);
const comboCfg = cfg => { const c = cfg.comboMini || {};
  return { ativo: !!c.ativo && !!c.tipo, tipo: String(c.tipo || ""), pagos: Math.min(10, Math.max(1, +c.pagos || 4)), gratis: Math.min(5, Math.max(1, +c.gratis || 1)), nome: so(c.nome, 40) || "Combo Mini Pop" }; };

/* retirada: o cliente escolhe um dos locais (config.pontosRetirada); o pedido guarda o local.
   Ninguém fica responsável automaticamente: quem vai cuidar assume no Telegram (🙋 Eu pego) ou no painel. */
function dadosRetirada(cfg, b) {
  const pontos = (Array.isArray(cfg.pontosRetirada) ? cfg.pontosRetirada : []).filter(p => p && p.id && p.nome && p.ativo !== false);
  if (!pontos.length) return { entrega: "retirada", retiradaLocal: so(cfg.retiradaLocal, 200) };
  const p = pontos.find(x => x.id === String(b.retiradaPonto || ""));
  if (!p) throw erroPublico("Escolha onde você vai retirar o pedido.");
  return { entrega: "retirada", retiradaPonto: so(p.id, 40), retiradaLocal: so(`em ${p.nome}${p.detalhe ? ` (${p.detalhe})` : ""}`, 200) };
}
function calcular(itensPedidosBrutos, produtos, cfg, uf, retirada, lanc = {}) {
  const lancJaUsado = lanc.usados || new Set(), lancExtra = lanc.extra || {};
  if (cfg.precosOcultos || cfg.modoPrecos === "borrar" || cfg.modoPrecos === "esconder") throw erroPublico("A loja ainda não está aberta para pedidos. Aguarde o lançamento! 💜", 403);
  if (!Array.isArray(itensPedidosBrutos) || !itensPedidosBrutos.length) throw erroPublico("Carrinho vazio.");
  const precoChav = +(cfg.precoChaveiro ?? 1) || 0;
  const itensPedidos = itensPedidosBrutos.filter(it => it && !it.combo), combosPedidos = itensPedidosBrutos.filter(it => it && it.combo);
  const cc = comboCfg(cfg);
  if (combosPedidos.length && !cc.ativo) throw erroPublico(`O ${cc.nome} não está disponível no momento. Atualize a página.`);
  if (combosPedidos.length > 10) throw erroPublico("Máximo de 10 combos por pedido.");
  const porProduto = {}, porCor = {};
  for (const cb of combosPedidos) {
    if (!Array.isArray(cb.itens) || cb.itens.length !== cc.pagos + cc.gratis) throw erroPublico(`Escolha ${cc.pagos + cc.gratis} minis para cada ${cc.nome}.`);
    for (const c of cb.itens) {
      porProduto[+c.id] = (porProduto[+c.id] || 0) + 1;
      if (c.cor) porCor[`${+c.id}@${c.cor}`] = (porCor[`${+c.id}@${c.cor}`] || 0) + 1;
    }
  }
  for (const it of itensPedidos) {
    const q = Math.max(0, Math.floor(+it.q || 0));
    porProduto[+it.id] = (porProduto[+it.id] || 0) + q;
    if (it.cor) porCor[`${+it.id}@${it.cor}`] = (porCor[`${+it.id}@${it.cor}`] || 0) + q;
  }
  const itens = [], cotaLanc = {};                              // unidades que ainda podem sair no preço de lançamento
  for (const it of itensPedidos) {
    const q = Math.floor(+it.q || 0);
    if (q < 1 || q > 50) throw erroPublico("Quantidade inválida.");
    const p = produtos.find(x => +x.id === +it.id);
    if (!p) throw erroPublico("Um produto do carrinho não existe mais. Atualize a página.");
    if (p.ativo === false || tipoDesligado(cfg, p)) throw erroPublico(`${p.nome} não está mais disponível. Atualize a página.`);
    const total = porProduto[+p.id];
    const enc = !!p.encomenda;                                   // sob encomenda: produzido depois do pedido, sem estoque
    if (!enc && total > (+p.estoque || 0)) throw erroPublico(`Estoque insuficiente de ${p.nome} (disponível: ${+p.estoque || 0}).`);
    const limitado = lancLimitado(p, cfg);
    const combo = !limitado && +p.promoQtd >= 2 && +p.promoPreco > 0 && +p.promoPreco < +p.preco && total >= +p.promoQtd;
    const chav = !!it.chaveiro && precoChav > 0 && !p.semChaveiro;
    const un = r2((combo ? +p.promoPreco : +p.preco) + (chav ? precoChav : 0));
    if (limitado && !(+p.id in cotaLanc)) cotaLanc[+p.id] = +p.id in lancExtra ? Math.max(lancExtra[+p.id], lancJaUsado.has(+p.id) ? 0 : 1) : lancJaUsado.has(+p.id) ? 0 : 1;
    const qLanc = limitado ? Math.min(q, cotaLanc[+p.id]) : q, qCheio = q - qLanc;
    if (limitado) cotaLanc[+p.id] -= qLanc;
    // variação de cor (opcional): precisa existir no produto e não estar esgotada
    const cores = Array.isArray(p.cores) ? p.cores : [];
    let cor = "", corId = "";
    if (cores.length) {
      const c = cores.find(x => x.id === String(it.cor || ""));
      if (!c) throw erroPublico(`Escolha a cor de ${p.nome}. Atualize a página.`);
      const disp = enc ? Infinity : estoqueCor(c);
      if (disp <= 0) throw erroPublico(`${p.nome} na cor ${c.nome} esgotou. Escolha outra cor.`);
      if (porCor[`${+p.id}@${c.id}`] > disp) throw erroPublico(`Estoque insuficiente de ${p.nome} na cor ${c.nome} (disponível: ${disp}).`);
      cor = String(c.nome).slice(0, 40);
      corId = c.id;
    }
    const base = { id: +p.id, chaveiro: chav, ...(cor ? { cor, corId } : {}), ...(enc ? { encomenda: true } : {}) };
    const nome = p.nome + (cor ? ` — ${cor}` : "");
    if (qLanc > 0) itens.push({ ...base, nome, q: qLanc, combo, un, ...(limitado ? { lanc: true } : {}) });
    if (qCheio > 0) itens.push({ ...base, nome: nome + " (preço cheio)", q: qCheio, combo: false, un: r2(+p.de + (chav ? precoChav : 0)), cheio: true,
                                 ...(lancJaUsado.has(+p.id) ? { jaComprou: true } : {}) });
  }
  // combos: confere cada mini (tipo do combo, ativo, cor e estoque somando tudo do pedido) e cobra os N mais caros
  for (const cb of combosPedidos) {
    const idsPagos = cb.itens.slice(0, cc.pagos).map(c => +c.id);
    if (new Set(idsPagos).size !== idsPagos.length) throw erroPublico(`No ${cc.nome} os ${cc.pagos} minis pagos têm que ser diferentes (só o brinde pode repetir). Atualize a página.`);
    const comps = cb.itens.map((c, k) => {
      const p = produtos.find(x => +x.id === +c.id);
      if (!p || p.ativo === false || tipoDesligado(cfg, p)) throw erroPublico("Um mini do combo não está mais disponível. Atualize a página.");
      if (String(p.tipo || "") !== cc.tipo) throw erroPublico(`${p.nome} não faz parte do ${cc.nome}.`);
      const enc = !!p.encomenda;
      if (!enc && porProduto[+p.id] > (+p.estoque || 0)) throw erroPublico(`Estoque insuficiente de ${p.nome} (disponível: ${+p.estoque || 0}).`);
      const cores = Array.isArray(p.cores) ? p.cores : [];
      let cor = "", corId = "";
      if (cores.length) {
        const co = cores.find(x => x.id === String(c.cor || ""));
        if (!co) throw erroPublico(`Escolha a cor de ${p.nome} no combo. Atualize a página.`);
        const disp = enc ? Infinity : estoqueCor(co);
        if (porCor[`${+p.id}@${co.id}`] > disp) throw erroPublico(`Estoque insuficiente de ${p.nome} na cor ${co.nome} (disponível: ${Math.max(0, disp)}).`);
        cor = String(co.nome).slice(0, 40); corId = co.id;
      }
      return { id: +p.id, nome: p.nome + (cor ? ` — ${cor}` : ""), preco: +p.preco || 0, ...(cor ? { cor, corId } : {}), ...(enc ? { encomenda: true } : {}), ...(k >= cc.pagos ? { brinde: true } : {}) };
    });
    const un = r2([...comps].map(c => c.preco).sort((a, b) => b - a).slice(0, cc.pagos).reduce((s, v) => s + v, 0));
    const pagos = comps.filter(c => !c.brinde).map(c => c.nome), brindes = comps.filter(c => c.brinde).map(c => c.nome);
    itens.push({ id: 0, combo: "mini", nome: `🎁 ${cc.nome}: ${pagos.join(", ")} + ${brindes.join(", ")} (brinde)`, q: 1, un, chaveiro: false,
                 componentes: comps.map(({ preco, ...c }) => c), ...(comps.some(c => c.encomenda) ? { encomenda: true } : {}) });
  }
  const sub = r2(itens.reduce((s, i) => s + i.un * i.q, 0));
  const regiao = retirada ? "Retirada pessoalmente" : regiaoPorUF(cfg.fretes, uf);
  const freteGratis = retirada || sub >= (+cfg.freteGratisAcima || Infinity);
  const frete = freteGratis ? 0 : r2(+(cfg.fretes || {})[regiao] || 0);
  const desconto = +cfg.descontoPix || 0;
  const total = r2(sub + frete);
  const totalPix = r2(sub * (1 - desconto) + frete);
  if (totalPix <= 0 || totalPix > 5000) throw erroPublico("Valor do pedido inválido.");
  const usouLink = lanc.link && itens.some(i => i.lanc && i.id === lanc.link.pid);
  return { itens, qtd: itens.reduce((s, i) => s + i.q, 0), sub, frete, freteGratis, regiao, total, totalPix, descontoPix: desconto, ...(usouLink ? { lancLink: lanc.link } : {}) };
}

/* ------------------------------------------------------- Mercado Pago */
async function mp(env, caminho, opts = {}) {
  const r = await fetch(`${env.MP_API || "https://api.mercadopago.com"}${caminho}`, {
    ...opts, headers: { Authorization: `Bearer ${env.MP_ACCESS_TOKEN}`, "Content-Type": "application/json", ...(opts.headers || {}) },
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(`Mercado Pago ${r.status}: ${JSON.stringify(j).slice(0, 300)}`); e.mpStatus = r.status; e.mp = j; throw e; }
  return j;
}

/* ------------------------------------------------------------ rotas */
function lerCliente(b) {
  const c = b.cliente || {};
  const cliente = {
    nome: so(c.nome, 80), email: so(c.email, 120).toLowerCase(), cpf: digitos(c.cpf), telefone: (t => t.length > 11 && t.startsWith("55") ? t.slice(2) : t)(digitos(c.telefone)).slice(0, 11),
    cep: digitos(c.cep).slice(0, 8), rua: so(c.rua, 120), numero: so(c.numero, 15), complemento: so(c.complemento, 60),
    bairro: so(c.bairro, 60), cidade: so(c.cidade, 60), uf: so(c.uf, 2).toUpperCase(),
  };
  if (cliente.nome.split(/\s+/).length < 2) throw erroPublico("Informe nome e sobrenome.");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(cliente.email)) throw erroPublico("E-mail inválido.");
  if (!cpfValido(cliente.cpf)) throw erroPublico("CPF inválido.");
  if (cliente.telefone.length < 10) throw erroPublico("Telefone inválido.");
  // retirada pessoalmente: não precisa de endereço
  if (b.entrega !== "retirada" && (cliente.cep.length !== 8 || !cliente.rua || !cliente.numero || !cliente.cidade || cliente.uf.length !== 2)) throw erroPublico("Endereço incompleto.");
  return cliente;
}
/* dados extras que aumentam a aprovação no Mercado Pago (itens, comprador, entrega) */
function infoAdicional(calc, cliente) {
  const [nome1, ...resto] = cliente.nome.split(/\s+/);
  return {
    items: calc.itens.map(i => ({ id: String(i.id), title: i.nome + (i.chaveiro ? " + chaveiro" : ""), quantity: i.q, unit_price: i.un, category_id: "toys" })),
    payer: { first_name: nome1, last_name: resto.join(" "), phone: { area_code: cliente.telefone.slice(0, 2), number: cliente.telefone.slice(2) },
             ...(cliente.cep ? { address: { zip_code: cliente.cep, street_name: cliente.rua, street_number: cliente.numero } } : {}) },
    ...(cliente.cep ? { shipments: { receiver_address: { zip_code: cliente.cep, state_name: cliente.uf, city_name: cliente.cidade, street_name: cliente.rua, street_number: cliente.numero } } } : {}),
  };
}

/* Cotação antes de pagar: o mesmo cálculo do pagamento (com o limite do preço de lançamento por CPF),
   para o checkout mostrar o valor certo antes do cliente escolher Pix ou cartão. Não cria nada. */
async function cotacao(req, env) {
  const b = await req.json().catch(() => null);
  if (!b) throw erroPublico("Dados inválidos.");
  const cliente = lerCliente(b);
  const [produtos, cfg] = await Promise.all([listarProdutos(env), lerConfig(env)]);
  const retirada = b.entrega === "retirada";
  if (retirada && !cfg.retiradaAtiva) throw erroPublico("A retirada pessoalmente não está disponível no momento. Escolha a entrega.");
  const calc = calcular(b.itens, produtos, cfg, cliente.uf, retirada, await infoLanc(env, cliente.cpf, b.itens, produtos, cfg, b.lancCod));
  return { total: calc.total, totalPix: calc.totalPix, sub: calc.sub, frete: calc.frete,
           itens: calc.itens.map(i => ({ id: i.id, nome: i.nome, q: i.q, un: i.un, ...(i.cheio ? { cheio: true } : {}), ...(i.jaComprou ? { jaComprou: true } : {}) })) };
}

/* ------------------------------------------------ lista de espera do lançamento
   A página "Aguarde o lançamento" manda o e-mail (e, se quiser, nome e WhatsApp). Fica na coleção "espera"
   (só o administrador lê). Quando chega a data do lançamento E a loja está com "Mostrar preços",
   o cron manda um e-mail para cada inscrito, no máximo ESPERA_POR_DIA por dia (padrão 80, por causa do
   limite de 100 e-mails/dia do plano grátis do Resend). */
const LANCAMENTO = env => Date.parse(env.LANCAMENTO || "2026-12-19T00:00:00-03:00");
const idEspera = async email => "e" + hexDe(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("popzin-espera:" + email))).slice(0, 40);
const docJ = obj => JSON.stringify({ fields: { json: { stringValue: JSON.stringify(obj) } } });
async function entrarEspera(req, env) {
  const b = await req.json().catch(() => ({}));
  if (b.site) return { ok: true };                                             // armadilha para robôs (campo escondido)
  const email = String(b.email || "").trim().toLowerCase();
  if (!/^[^\s@]{1,64}@[^\s@]{1,190}\.[a-z]{2,}$/i.test(email)) throw erroPublico("Digite um e-mail válido.");
  const whats = String(b.whatsapp || "").replace(/\D/g, "").slice(0, 13);
  if (whats && whats.length < 10) throw erroPublico("Confira o WhatsApp com DDD (ou deixe em branco).");
  const id = await idEspera(email);
  if (await fs(env, `/espera/${id}`)) return { ok: true, ja: true };
  await fs(env, `/espera/${id}`, { method: "PATCH", body: docJ({ id, email, nome: so(b.nome, 60), whatsapp: whats, em: new Date().toISOString(), avisado: false }) });
  return { ok: true };
}
async function avisarEspera(env) {
  if (!env.RESEND_API_KEY || Date.now() < LANCAMENTO(env)) return;
  const cfg = await lerConfig(env);
  if (cfg.precosOcultos || ["borrar", "esconder"].includes(cfg.modoPrecos)) return;   // só avisa com a loja vendendo
  const hoje = new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10), limite = +env.ESPERA_POR_DIA || 80;
  const ctrl = lerJson(await fs(env, "/config/esperaEnvio") || {}) || {};
  let enviadosHoje = ctrl.dia === hoje ? +ctrl.enviados || 0 : 0;
  if (enviadosHoje >= limite) return;
  const docs = []; let pagina = "";
  do { const j = await fs(env, `/espera?pageSize=300${pagina ? "&pageToken=" + encodeURIComponent(pagina) : ""}`); (j?.documents || []).forEach(d => docs.push(d)); pagina = j?.nextPageToken || ""; } while (pagina);
  const site = (env.SITE_URL || "https://popzin.com.br").replace(/\/$/, "");
  for (const d of docs) {
    if (enviadosHoje >= limite) break;
    const e = lerJson(d); if (!e || e.avisado || !e.email) continue;
    const ola = e.nome ? `Oi, ${escE(String(e.nome).split(" ")[0])}!` : "Oi!";
    const html = `<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;color:#1d1640;text-align:center">
      <img src="${site}/img/marca/logo-mascote.webp" alt="PopZin" width="160" style="border-radius:16px">
      <h2 style="color:#7b2ff7;margin:14px 0 6px">${ola} A PopZin abriu! 🎉</h2>
      <p style="margin:0 0 18px">Você pediu para ser avisado do lançamento. Os bichinhos já estão na loja — os lançamentos têm preço especial, 1 por cliente.</p>
      <p><a href="${site}/" style="background:#7b2ff7;color:#fff;padding:12px 20px;border-radius:12px;text-decoration:none;font-weight:bold">Ver a loja</a></p>
      <p style="font-size:12px;color:#77729a;margin-top:22px">Você recebeu este e-mail porque se inscreveu na lista de espera em popzin.com.br. É um aviso único.</p></div>`;
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST", headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json", "Idempotency-Key": `espera-${e.id}` },
      body: JSON.stringify({ from: env.EMAIL_DE || "PopZin <pedidos@popzin.com.br>", to: [e.email], subject: "🎉 A PopZin abriu! Seus bichinhos estão te esperando",
        html, text: `${ola} A PopZin abriu! Você pediu para ser avisado do lançamento. Veja a loja: ${site}/\n\nVocê recebeu este e-mail porque se inscreveu na lista de espera em popzin.com.br. É um aviso único.` }),
    });
    if (!r.ok) { console.error("espera resend", r.status, (await r.text()).slice(0, 200)); if (r.status === 429) break; continue; }
    enviadosHoje++;
    await fs(env, `/espera/${e.id}`, { method: "PATCH", body: docJ({ ...e, avisado: true, avisadoEm: new Date().toISOString() }) });
    await fs(env, "/config/esperaEnvio", { method: "PATCH", body: docJ({ dia: hoje, enviados: enviadosHoje }) });
  }
}

async function criarPix(req, env, url) {
  const b = await req.json().catch(() => null);
  if (!b) throw erroPublico("Dados inválidos.");
  return criarPixDe(env, url, b);
}
async function criarPixDe(env, url, b) {
  const cliente = lerCliente(b);

  const [produtos, cfg, custos] = await Promise.all([listarProdutos(env), lerConfig(env), lerCustos(env)]);
  const retirada = b.entrega === "retirada";
  if (retirada && !cfg.retiradaAtiva) throw erroPublico("A retirada pessoalmente não está disponível no momento. Escolha a entrega.");
  const retDados = retirada ? dadosRetirada(cfg, b) : {};
  const calc = calcular(b.itens, produtos, cfg, cliente.uf, retirada, await infoLanc(env, cliente.cpf, b.itens, produtos, cfg, b.lancCod));

  const id = "pz" + Date.now().toString(36) + hex(2);
  const token = hex(12);
  const agora = new Date(), minutos = Math.min(Math.max(+env.MINUTOS_PIX || 30, 5), 60);
  const expira = new Date(agora.getTime() + minutos * 60e3);
  const [nome1, ...resto] = cliente.nome.split(/\s+/);

  const pg = await mp(env, "/v1/payments", {
    method: "POST", headers: { "X-Idempotency-Key": id },
    body: JSON.stringify({
      transaction_amount: calc.totalPix, payment_method_id: "pix",
      description: `PopZin — pedido ${id.toUpperCase()}`, external_reference: id,
      notification_url: `${url.origin}/webhook`,
      date_of_expiration: isoBrasilia(new Date(agora.getTime() + (Math.max(minutos, 30) + 1) * 60e3)),   // mínimo do MP é 30 min; a loja cancela no prazo dela
      payer: { email: cliente.email, first_name: nome1, last_name: resto.join(" "), identification: { type: "CPF", number: cliente.cpf } },
      additional_info: infoAdicional(calc, cliente), statement_descriptor: "POPZIN",
    }),
  });
  const td = pg.point_of_interaction?.transaction_data || {};
  const dados = { id, origem: "site", criado: agora.toISOString(), expiraEm: expira.toISOString(), pagamento: "pix", mpId: String(pg.id),
                  cliente, obs: so(b.obs, 300), ...retDados, ...calc, itens: comCusto(calc.itens, custos), total: calc.totalPix, totalSemPix: calc.total,
                  qr: td.qr_code || "", qrImg: td.qr_code_base64 || "", ticket: td.ticket_url || "", historico: [{ status: "aguardando", em: agora.toISOString() }],
                  pedidoReq: { itens: b.itens, ...(b.lancCod ? { lancCod: so(b.lancCod, 40) } : {}) }, emails: { aguardando: agora.toISOString() } };
  await fs(env, `/pedidos?documentId=${id}`, { method: "POST", body: JSON.stringify({ fields: camposPedido(dados, "aguardando", {
    expira: { timestampValue: expira.toISOString() }, mpId: { stringValue: String(pg.id) }, token: { stringValue: token } }) }) });
  await limparRecuperacao(env, cliente.email).catch(() => {});                       // tentou de novo: não manda o e-mail de recuperação do Pix anterior
  try { await enviarEmailStatus(env, dados, token, "aguardando"); } catch (e) { console.error("email aguardando", id, e.message); }

  return { id, token, total: calc.totalPix, itens: calc.itens, frete: calc.frete, regiao: calc.regiao, expiraEm: dados.expiraEm,
           qr: dados.qr, qrImg: dados.qrImg, ticket: dados.ticket };
}

const MOTIVOS_RECUSA = {
  cc_rejected_bad_filled_card_number: "Confira o número do cartão.",
  cc_rejected_bad_filled_date: "Confira a data de validade.",
  cc_rejected_bad_filled_security_code: "Confira o código de segurança (CVV).",
  cc_rejected_bad_filled_other: "Confira os dados do cartão.",
  cc_rejected_insufficient_amount: "O cartão não tem limite suficiente.",
  cc_rejected_call_for_authorize: "O banco pediu autorização: ligue para o banco e tente de novo.",
  cc_rejected_card_disabled: "Cartão desativado: ligue para o banco para ativá-lo.",
  cc_rejected_duplicated_payment: "Você já fez um pagamento com esse valor. Se precisar pagar de novo, use outro cartão ou o Pix.",
  cc_rejected_high_risk: "Pagamento recusado por segurança. Tente outro cartão ou pague com Pix.",
  cc_rejected_max_attempts: "Limite de tentativas atingido. Tente outro cartão ou pague com Pix.",
  cc_rejected_blacklist: "Não foi possível processar este cartão. Tente outro ou pague com Pix.",
  cc_rejected_other_reason: "O banco recusou o pagamento. Tente outro cartão ou pague com Pix.",
};
async function pagarCartao(req, env, url) {
  const b = await req.json().catch(() => null);
  if (!b || !b.cartao?.token) throw erroPublico("Dados do cartão incompletos.");
  await conferirHumano(env, req, b.turnstile);
  await conferirBloqueio(env, req);
  const cliente = lerCliente(b);
  const [produtos, cfg, custos] = await Promise.all([listarProdutos(env), lerConfig(env), lerCustos(env)]);
  const retirada = b.entrega === "retirada";
  if (retirada && !cfg.retiradaAtiva) throw erroPublico("A retirada pessoalmente não está disponível no momento. Escolha a entrega.");
  const retDados = retirada ? dadosRetirada(cfg, b) : {};
  const calc = calcular(b.itens, produtos, cfg, cliente.uf, retirada, await infoLanc(env, cliente.cpf, b.itens, produtos, cfg, b.lancCod));
  const total = calc.total;                                    // cartão: sem o desconto do Pix
  const maxParc = Math.max(1, Math.min(12, +cfg.maxParcelas || 6));
  const parcelas = Math.max(1, Math.min(maxParc, Math.floor(+b.cartao.installments || 1)));
  const id = "pz" + Date.now().toString(36) + hex(2);
  const token = hex(12);
  const agora = new Date();
  const doc = b.cartao.payer?.identification?.number ? b.cartao.payer.identification : { type: "CPF", number: cliente.cpf };
  const [nome1, ...resto] = cliente.nome.split(/\s+/);

  const pg = await mp(env, "/v1/payments", {
    method: "POST", headers: { "X-Idempotency-Key": id, ...(b.deviceId ? { "X-meli-session-id": so(b.deviceId, 100) } : {}) },
    body: JSON.stringify({
      transaction_amount: total, token: b.cartao.token, installments: parcelas,
      payment_method_id: so(b.cartao.payment_method_id, 30), ...(b.cartao.issuer_id ? { issuer_id: String(b.cartao.issuer_id) } : {}),
      description: `PopZin — pedido ${id.toUpperCase()}`, external_reference: id, statement_descriptor: "POPZIN",
      notification_url: `${url.origin}/webhook`,
      payer: { email: cliente.email, first_name: nome1, last_name: resto.join(" "), identification: { type: so(doc.type, 10) || "CPF", number: digitos(doc.number) } },
      additional_info: infoAdicional(calc, cliente),
    }),
  }).catch(e => { if (e.mpStatus && e.mpStatus < 500) throw erroPublico("Não foi possível processar o cartão. Confira os dados ou pague com Pix."); throw e; });

  if (pg.status === "rejected" || pg.status === "cancelled") {
    await registrarRecusa(env, req);
    throw erroPublico(MOTIVOS_RECUSA[pg.status_detail] || "Pagamento recusado. Tente outro cartão ou pague com Pix.", 402);
  }

  const cartaoInfo = { bandeira: pg.payment_method_id, tipo: pg.payment_type_id, parcelas: pg.installments || parcelas, final: pg.card?.last_four_digits || "" };
  const dados = { id, origem: "site", criado: agora.toISOString(), pagamento: "cartao", mpId: String(pg.id), cartao: cartaoInfo,
                  cliente, obs: so(b.obs, 300), ...retDados, ...calc, itens: comCusto(calc.itens, custos), total, totalSemPix: total, historico: [{ status: "aguardando", em: agora.toISOString() }] };
  await fs(env, `/pedidos?documentId=${id}`, { method: "POST", body: JSON.stringify({ fields: camposPedido(dados, "aguardando", {
    mpId: { stringValue: String(pg.id) }, token: { stringValue: token } }) }) });
  if (pg.status === "approved") { const ped = await lerPedido(env, id); if (ped) await aplicarPagamento(env, ped, pg); }
  return { id, token, total, status: pg.status === "approved" ? "pago" : "analise", parcelas: cartaoInfo.parcelas };
}

/* "Acompanhe seu pedido": o cliente informa o número (ex.: PZMIK3X9A1B2) e o e-mail da compra.
   Se os dois baterem, devolve o link secreto do pedido. Mesma resposta para "não existe" e "e-mail errado",
   e no máximo 5 tentativas por minuto por IP (LIMITE_BUSCA), para ninguém sair adivinhando pedidos. */
async function buscarPedido(req, env) {
  const b = await req.json().catch(() => ({}));
  const id = String(b.id || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const email = String(b.email || "").trim().toLowerCase();
  const naoAchou = erroPublico("Não encontramos um pedido com esse número e e-mail. Confira os dados (o número está no e-mail da compra).", 404);
  if (!/^pz[a-z0-9]{6,38}$/.test(id) || !email.includes("@") || email.length > 120) throw naoAchou;
  const ped = await lerPedido(env, id);
  const t = ped?.doc.fields.token?.stringValue;
  if (!ped || !t || String(ped.dados.cliente?.email || "").trim().toLowerCase() !== email) throw naoAchou;
  return { id, t };
}

async function statusPedido(id, t, env) {
  let ped = await lerPedido(env, id);
  if (!ped || !t || ped.doc.fields.token?.stringValue !== t) throw erroPublico("Pedido não encontrado.", 404);
  if (ped.status === "aguardando") { await sincronizar(env, ped); ped = await lerPedido(env, id); }
  const d = ped.dados;
  return {
    id, status: ped.status, criado: d.criado, expiraEm: d.expiraEm, total: d.total, frete: d.frete, regiao: d.regiao,
    itens: (d.itens || []).map(i => ({ nome: i.nome, q: i.q, chaveiro: i.chaveiro, un: i.un })),
    rastreio: d.rastreio || "", historico: (d.historico || []).filter(h => h && h.status).map(h => ({ status: h.status, em: h.em })), primeiroNome: (d.cliente?.nome || "").split(" ")[0],
    pagamento: d.pagamento || "pix", entrega: d.entrega || "", retiradaLocal: d.retiradaLocal || "", cartao: d.cartao ? { parcelas: d.cartao.parcelas, final: d.cartao.final, tipo: d.cartao.tipo } : null,
    ...(ped.status === "aguardando" ? { qr: d.qr, qrImg: d.qrImg } : {}),
  };
}

/* confere a assinatura x-signature do Mercado Pago (HMAC-SHA256 com o segredo MP_WEBHOOK_SECRET).
   Sem o segredo cadastrado, ou aviso sem assinatura: segue, porque o pagamento é sempre reconsultado no MP. */
async function assinaturaValida(req, url, env) {
  const segredo = env.MP_WEBHOOK_SECRET, xs = req.headers.get("x-signature");
  if (!segredo) return true;
  if (!xs) { console.warn("webhook sem assinatura"); return true; }
  let ts = "", v1 = "";
  for (const parte of xs.split(",")) { const i = parte.indexOf("="); if (i < 0) continue; const k = parte.slice(0, i).trim(), v = parte.slice(i + 1).trim(); if (k === "ts") ts = v; if (k === "v1") v1 = v; }
  if (!ts || !v1) return false;
  const dataId = (url.searchParams.get("data.id") || "").toLowerCase(), reqId = req.headers.get("x-request-id") || "";
  const manifest = (dataId ? `id:${dataId};` : "") + (reqId ? `request-id:${reqId};` : "") + `ts:${ts};`;
  const chave = await crypto.subtle.importKey("raw", new TextEncoder().encode(segredo), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const calc = hexDe(await crypto.subtle.sign("HMAC", chave, new TextEncoder().encode(manifest)));
  if (calc.length !== v1.length) return false;
  let dif = 0; for (let i = 0; i < calc.length; i++) dif |= calc.charCodeAt(i) ^ v1.toLowerCase().charCodeAt(i);
  if (dif) console.warn("webhook com assinatura inválida");
  return dif === 0;
}

async function webhook(req, url, env) {
  let id = url.searchParams.get("data.id") || url.searchParams.get("id");
  let tipo = url.searchParams.get("type") || url.searchParams.get("topic");
  if (req.method === "POST") {
    const b = await req.json().catch(() => ({}));
    id = b?.data?.id || id; tipo = b?.type || tipo;
  }
  if (!id || (tipo && tipo !== "payment")) return;
  const pg = await mp(env, `/v1/payments/${encodeURIComponent(id)}`);    // consulta direto no MP: aviso falso não aprova nada
  const ref = pg.external_reference;
  if (!ref || !/^pz[a-z0-9]+$/.test(ref)) return;
  const ped = await lerPedido(env, ref);
  if (!ped) return;
  if (pg.status === "approved") await aplicarPagamento(env, ped, pg);
  else if (ped.status === "aguardando") await sincronizar(env, ped);
}

/* --------------------------------------- confirmação e expiração */
async function sincronizar(env, ped) {
  const mpId = ped.doc.fields.mpId?.stringValue || ped.dados.mpId;
  if (!mpId) return;
  const pg = await mp(env, `/v1/payments/${mpId}`);
  if (pg.status === "approved") return aplicarPagamento(env, ped, pg);
  if (ped.dados.pagamento === "cartao") {                                    // cartão em análise: espera o Mercado Pago decidir
    if (["rejected", "cancelled", "refunded", "charged_back"].includes(pg.status)) {
      const dados = { ...ped.dados, historico: [...(ped.dados.historico || []), { status: "cancelado", em: new Date().toISOString() }] };
      await gravarPedidoSe(env, ped, dados, "cancelado");
    }
    return;
  }
  if (Date.now() > Date.parse(ped.dados.expiraEm)) {
    try { await mp(env, `/v1/payments/${mpId}`, { method: "PUT", body: JSON.stringify({ status: "cancelled" }) }); }
    catch (e) { const de = await mp(env, `/v1/payments/${mpId}`); if (de.status === "approved") return aplicarPagamento(env, ped, de); }
    const dados = { ...ped.dados, historico: [...(ped.dados.historico || []), { status: "expirado", em: new Date().toISOString() }], qr: "", qrImg: "" };
    if (!(await gravarPedidoSe(env, ped, dados, "expirado"))) return;
    const c = dados.cliente || {};
    if (c.email && ped.doc.fields.token?.stringValue && !dados.substituidoPor)        // e-mail de recuperação em 30 min (fila pequena, lida pela rotina)
      await fs(env, `/recuperar/${dados.id}`, { method: "PATCH", body: JSON.stringify({ fields: { quando: { timestampValue: new Date(Date.now() + 30 * 60e3).toISOString() },
        email: { stringValue: c.email } } }) }).catch(e => console.error("fila recuperar", e.message));
    await avisarLoja(env, `⏳ *Pix expirou sem pagamento*\nPedido ${String(dados.id).toUpperCase()} · ${brlE(dados.total)}\n${itensTexto(dados)}\n👤 ${c.nome || ""} · ${c.telefone ? `wa.me/55${String(c.telefone).replace(/^55/, "")}` : ""}`);
  }
}

/* ---------------------------------------------------- Pix expirado: novo Pix e e-mail de recuperação */
function itensDoPedido(d) {                                                    // pedidos antigos (sem pedidoReq): remonta o carrinho
  const m = new Map(), out = [];
  for (const i of d.itens || []) {
    if (Array.isArray(i.componentes)) { out.push({ combo: i.combo || "mini", itens: i.componentes.map(c => ({ id: +c.id, ...(c.corId ? { cor: c.corId } : {}) })) }); continue; }
    const k = `${+i.id}|${i.corId || ""}|${!!i.chaveiro}`;
    if (m.has(k)) m.get(k).q += +i.q || 0; else { const x = { id: +i.id, q: +i.q || 1, chaveiro: !!i.chaveiro, ...(i.corId ? { cor: i.corId } : {}) }; m.set(k, x); out.push(x); }
  }
  return out;
}
async function novoPix(id, req, env, url) {
  const { t } = await req.json().catch(() => ({}));
  const ped = await lerPedido(env, id);
  if (!ped || !t || ped.doc.fields.token?.stringValue !== t) throw erroPublico("Pedido não encontrado.", 404);
  const d = ped.dados;
  if (d.substituidoPor?.id) return d.substituidoPor;                              // já gerou: devolve o mesmo
  if (ped.status !== "expirado" || d.pagamento !== "pix") throw erroPublico("Este pedido não está com o Pix expirado.");
  const novo = await criarPixDe(env, url, { cliente: d.cliente, entrega: d.entrega === "retirada" ? "retirada" : "entrega", retiradaPonto: d.retiradaPonto,
    obs: d.obs, itens: d.pedidoReq?.itens || itensDoPedido(d), ...(d.pedidoReq?.lancCod ? { lancCod: d.pedidoReq.lancCod } : {}) });
  await gravarPedidoSe(env, ped, { ...d, substituidoPor: { id: novo.id, token: novo.token } }, "expirado").catch(() => {});
  await fs(env, `/recuperar/${id}`, { method: "DELETE" }).catch(() => {});
  return { id: novo.id, token: novo.token };
}
/* pedido pelo WhatsApp que ninguém confirmou: expira sozinho (padrão 2 h; segredo/variável HORAS_WHATS muda);
   se o mesmo telefone fez outro pedido depois, o anterior expira na hora (cliente clicou duas vezes) */
async function expirarWhats(env) {
  const horas = Math.max(+env.HORAS_WHATS || 2, 0.25);
  const r = await fs(env, ":runQuery", { method: "POST", body: JSON.stringify({ structuredQuery: { from: [{ collectionId: "pedidos" }],
    where: { fieldFilter: { field: { fieldPath: "status" }, op: "EQUAL", value: { stringValue: "novo" } } }, limit: 200 } }) });
  const peds = (r || []).filter(x => x.document).map(x => ({ doc: x.document, dados: lerJson(x.document) || {}, status: "novo" }))
    .map(p => ({ ...p, id: p.doc.name.split("/").pop(), criado: Date.parse(p.doc.fields.criado?.timestampValue || p.doc.createTime || 0), tel: String(p.dados.cliente?.telefone || "").replace(/\D/g, "") }));
  for (const p of peds) {
    if (p.dados.origem === "site") continue;
    const depois = p.tel && peds.find(o => o !== p && o.tel === p.tel && o.criado > p.criado);
    if (!depois && Date.now() - p.criado < horas * 3600e3) continue;
    const dados = { ...p.dados, historico: [...(p.dados.historico || []), { status: "expirado", em: new Date().toISOString(), por: depois ? `automático (substituído por ${depois.id.toUpperCase()})` : `automático (${horas} h sem confirmar)` }],
      ...(depois ? { substituidoPor: { id: depois.id } } : {}) };
    try { await gravarPedidoSe(env, p, dados, "expirado"); } catch (e) { console.error("expirar whats", p.id, e.message); }
  }
}
/* Pix para pedido feito pelo WhatsApp: o painel informa o valor; vale 24 h; o webhook confirma sozinho */
async function pixWhats(id, req, env, url) {
  const tokenAdmin = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const prova = tokenAdmin && await fetch(`${fsBase(env)}/pedidos/${id}`, { headers: { Authorization: `Bearer ${tokenAdmin}` } });
  if (!prova || !prova.ok) throw erroPublico("Sem permissão.", 403);
  const { valor } = await req.json().catch(() => ({}));
  const ped = await lerPedido(env, id);
  if (!ped) throw erroPublico("Pedido não encontrado.", 404);
  const d = ped.dados;
  if (d.origem === "site") throw erroPublico("Este pedido é do site: o cliente gera o Pix por lá.");
  if (!["novo", "expirado", "aguardando"].includes(ped.status)) throw erroPublico("Este pedido já foi pago ou cancelado.");
  const v = r2(+valor || +d.totalPix || +d.total);
  if (!(v >= 1) || v > 50000) throw erroPublico("Valor inválido.");
  const token = ped.doc.fields.token?.stringValue || hex(12);
  const agora = new Date(), expira = new Date(agora.getTime() + 24 * 3600e3);
  const c = d.cliente || {}, [nome1, ...resto] = String(c.nome || "Cliente PopZin").split(/\s+/);
  if (ped.status === "aguardando" && d.mpId) {                                  // já tinha Pix: cancela o anterior
    try { await mp(env, `/v1/payments/${d.mpId}`, { method: "PUT", body: JSON.stringify({ status: "cancelled" }) }); }
    catch (e) { const de = await mp(env, `/v1/payments/${d.mpId}`).catch(() => null); if (de?.status === "approved") { await aplicarPagamento(env, ped, de); throw erroPublico("Este pedido acabou de ser pago."); } }
  }
  const pg = await mp(env, "/v1/payments", {
    method: "POST", headers: { "X-Idempotency-Key": `${id}-${agora.getTime()}` },
    body: JSON.stringify({
      transaction_amount: v, payment_method_id: "pix", description: `PopZin — pedido ${id.toUpperCase()}`, external_reference: id,
      notification_url: `${url.origin}/webhook`, date_of_expiration: isoBrasilia(new Date(expira.getTime() + 60e3)),
      payer: { email: c.email || `cliente.${id}@popzin.com.br`, first_name: nome1, last_name: resto.join(" ") || "PopZin" }, statement_descriptor: "POPZIN",
    }),
  });
  const td = pg.point_of_interaction?.transaction_data || {};
  const produtos = await listarProdutos(env).catch(() => []);                    // liga a cor pelo nome, para o estoque da cor baixar certo
  const itens = (d.itens || []).map(i => { if (!i.cor || i.corId) return i;
    const co = (produtos.find(p => +p.id === +i.id)?.cores || []).find(x => x.nome === i.cor); return co ? { ...i, corId: co.id } : i; });
  const dados = { ...d, id, itens, pagamento: "pix", mpId: String(pg.id), qr: td.qr_code || "", qrImg: td.qr_code_base64 || "", expiraEm: expira.toISOString(),
    total: v, ...(d.totalOriginal === undefined ? { totalOriginal: d.total } : {}), criado: d.criado || ped.doc.fields.criado?.timestampValue,
    historico: [...(d.historico || []), { status: "aguardando", em: agora.toISOString(), por: "painel (Pix gerado)" }] };
  delete dados.substituidoPor;
  await fs(env, `/pedidos/${id}`, { method: "PATCH", body: JSON.stringify({ fields: { ...camposPedido(dados, "aguardando", { expira: { timestampValue: expira.toISOString() },
    mpId: { stringValue: String(pg.id) }, token: { stringValue: token } }), ...(ped.doc.fields.criado ? { criado: ped.doc.fields.criado } : {}) } }) });
  const site = (env.SITE_URL || "https://popzin.com.br").replace(/\/+$/, "");
  return { qr: dados.qr, valor: v, expiraEm: dados.expiraEm, link: `${site}/pedido.html?id=${encodeURIComponent(id)}&t=${encodeURIComponent(token)}` };
}
async function limparRecuperacao(env, email) {
  if (!email) return;
  const r = await fs(env, ":runQuery", { method: "POST", body: JSON.stringify({ structuredQuery: { from: [{ collectionId: "recuperar" }],
    where: { fieldFilter: { field: { fieldPath: "email" }, op: "EQUAL", value: { stringValue: email } } }, limit: 20 } }) });
  for (const x of r || []) if (x.document) await fs(env, `/recuperar/${x.document.name.split("/").pop()}`, { method: "DELETE" }).catch(() => {});
}
async function recuperarExpirados(env) {
  if (!env.RESEND_API_KEY) return;
  const lista = await fs(env, "/recuperar?pageSize=50").catch(() => null);
  for (const doc of lista?.documents || []) {
    const id = doc.name.split("/").pop(), quando = Date.parse(doc.fields?.quando?.timestampValue || 0);
    if (Date.now() < quando) continue;
    const apagar = () => fs(env, `/recuperar/${id}`, { method: "DELETE" }).catch(() => {});
    if (Date.now() - quando > 48 * 3600e3) { await apagar(); continue; }
    const ped = await lerPedido(env, id), token = ped?.doc.fields.token?.stringValue;
    if (!ped || ped.status !== "expirado" || ped.dados.substituidoPor || !token || (ped.dados.emails || {}).recuperacao) { await apagar(); continue; }
    const dados = { ...ped.dados, emails: { ...(ped.dados.emails || {}), recuperacao: new Date().toISOString() } };
    if (!(await gravarPedidoSe(env, ped, dados, "expirado"))) continue;
    try { await enviarEmailStatus(env, dados, token, "recuperacao"); } catch (e) { console.error("email recuperacao", id, e.message); }
    await apagar();
  }
}

/* taxa cobrada pelo Mercado Pago num pagamento aprovado (o que a loja paga), ou null se ainda não informada */
function taxaDe(pg) {
  const f = (pg.fee_details || []).filter(x => !x.fee_payer || x.fee_payer === "collector").reduce((s, x) => s + (+x.amount || 0), 0);
  if (f > 0) return r2(f);
  const net = +pg.transaction_details?.net_received_amount;
  return net > 0 && +pg.transaction_amount >= net ? r2(+pg.transaction_amount - net) : null;
}
async function buscarTaxas(req, env) {
  const tokenAdmin = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const { ids } = await req.json().catch(() => ({}));
  const lista = [...new Set((Array.isArray(ids) ? ids : []).map(String))].filter(id => /^pz[a-z0-9]+$/.test(id)).slice(0, 60);
  if (!tokenAdmin || !lista.length) throw erroPublico("Requisição inválida.");
  const prova = await fetch(`${fsBase(env)}/pedidos/${lista[0]}`, { headers: { Authorization: `Bearer ${tokenAdmin}` } });
  if (!prova.ok) throw erroPublico("Sem permissão.", 403);
  const taxas = {};
  for (const id of lista) {
    try {
      const ped = await lerPedido(env, id);
      if (!ped || !ped.dados.mpId || ped.dados.taxaMp !== undefined) { if (ped?.dados.taxaMp !== undefined) taxas[id] = ped.dados.taxaMp; continue; }
      const tx = taxaDe(await mp(env, `/v1/payments/${ped.dados.mpId}`));
      if (tx === null) continue;
      if (await gravarPedidoSe(env, ped, { ...ped.dados, taxaMp: tx }, ped.status)) taxas[id] = tx;
    } catch (e) { console.error("taxa", id, e.message); }
  }
  return { taxas };
}
async function aplicarPagamento(env, ped, pg) {
  if (pg.status !== "approved") return;
  if (!["aguardando", "expirado"].includes(ped.status)) return;              // já processado
  if (Math.abs(+pg.transaction_amount - +ped.dados.total) > 0.01) { console.error("valor divergente", ped.dados.id); return; }
  const agora = new Date().toISOString();
  const dados = { ...ped.dados, pagoEm: pg.date_approved || agora, qr: "", qrImg: "",
                  historico: [...(ped.dados.historico || []), { status: "pago", em: agora }] };
  const taxa = taxaDe(pg); if (taxa !== null) dados.taxaMp = taxa;
  const chaveEmail = chaveEmailDe("pago", dados);
  dados.emails = { ...(dados.emails || {}), [chaveEmail]: agora };
  if (!(await gravarPedidoSe(env, ped, dados, "pago"))) return;              // outro processo chegou antes
  try { await enviarEmailStatus(env, dados, ped.doc.fields.token?.stringValue, "pago"); } catch (e) { console.error("email pago", dados.id, e.message); }
  try { await avisarDono(env, dados); } catch (e) { console.error("aviso dono", dados.id, e.message); }
  await limparRecuperacao(env, dados.cliente?.email).catch(() => {});
  await avisarPedidoTg(env, dados.id, textoDonoPago(dados));
  await registrarUsoLanc(env, dados);                                          // preço de lançamento: este CPF já usou
  // baixa de estoque e soma de vendidos
  const produtos = await listarProdutos(env);
  const soma = {}, somaCor = {};
  const unidades = (ped.dados.itens || []).flatMap(it => Array.isArray(it.componentes) ? it.componentes.map(c => ({ ...c, q: (+it.q || 1) })) : [it]);   // combo = cada mini
  for (const it of unidades) {
    if (!+it.id) continue;
    soma[it.id] = (soma[it.id] || 0) + it.q;
    if (it.corId) { somaCor[it.id] = somaCor[it.id] || {}; somaCor[it.id][it.corId] = (somaCor[it.id][it.corId] || 0) + it.q; }
  }
  for (const [pid, q] of Object.entries(soma)) {
    const p = produtos.find(x => +x.id === +pid); if (!p) continue;
    const { _nome, ...limpo } = p;
    if (!p.encomenda) limpo.estoque = Math.max(0, (+p.estoque || 0) - q);
    limpo.vendidos = (+p.vendidos || 0) + q;
    if (!p.encomenda && Array.isArray(p.cores) && somaCor[pid]) limpo.cores = p.cores.map(c => somaCor[pid][c.id] && Number.isFinite(estoqueCor(c)) && !c.esgotado
      ? { ...c, estoque: Math.max(0, (+c.estoque || 0) - somaCor[pid][c.id]) } : c);
    await fs(env, `/produtos/${+pid}`, { method: "PATCH", body: JSON.stringify({ fields: { json: { stringValue: JSON.stringify(limpo) } } }) });
  }
  await limparCatalogo(env).catch(() => {});                                   // estoque mudou: catálogo novo no site
  await fs(env, "/config/versao?updateMask.fieldPaths=pago", { method: "PATCH", body: JSON.stringify({ fields: { pago: { timestampValue: new Date().toISOString() } } }) }).catch(() => {});   // painel aberto: avisa que entrou venda
}

/* ---------------------------------------------------- catálogo com cache
   O site lê os produtos e a configuração por aqui em vez de direto no Firestore (cota grátis: 50 mil leituras/dia;
   cada visita direta gastava ~65). O servidor guarda o catálogo na memória e, no máximo a cada 30 s, lê só o
   documento config/versao (1 leitura); recarrega tudo quando a versão mudou (o painel e a baixa de estoque mudam
   a versão) ou a cada 15 min. */
const MEM_CAT = { corpo: "", ver: null, checado: 0, carregado: 0 };
async function lerVersaoCat(env) { const d = await fs(env, "/config/versao").catch(() => null); return d?.fields?.v?.timestampValue || "0"; }
async function catalogo(req, env, ctx, cors) {
  const agora = Date.now();
  if (!MEM_CAT.corpo || agora - MEM_CAT.checado > 30e3) {
    const ver = await lerVersaoCat(env);
    MEM_CAT.checado = agora;
    if (!MEM_CAT.corpo || ver !== MEM_CAT.ver || agora - MEM_CAT.carregado > 15 * 60e3) {
      const [prods, d] = await Promise.all([listarProdutos(env), fs(env, "/config/loja")]);
      MEM_CAT.corpo = JSON.stringify({ prods: prods.map(({ _nome, ...p }) => p).sort((a, b) => a.id - b.id), loja: (d && lerJson(d)) || null, ver });
      MEM_CAT.ver = ver; MEM_CAT.carregado = agora;
    }
  }
  return new Response(MEM_CAT.corpo, { status: 200, headers: { ...(cors || {}), "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
}
async function limparCatalogo(env) {
  MEM_CAT.corpo = "";
  await fs(env, "/config/versao?updateMask.fieldPaths=v", { method: "PATCH", body: JSON.stringify({ fields: { v: { timestampValue: new Date().toISOString() } } }) });
}

async function expirarPendentes(env) {
  const r = await fs(env, ":runQuery", { method: "POST", body: JSON.stringify({ structuredQuery: {
    from: [{ collectionId: "pedidos" }], where: { fieldFilter: { field: { fieldPath: "status" }, op: "EQUAL", value: { stringValue: "aguardando" } } }, limit: 200 } }) });
  for (const x of r || []) {
    if (!x.document) continue;
    const ped = { doc: x.document, dados: lerJson(x.document) || {}, status: "aguardando" };
    try { await sincronizar(env, ped); } catch (e) { console.error("expirar", ped.dados.id, e.message); }
  }
}


/* ---------------------------------------------------- e-mails (Resend) */
const chaveEmailDe = (status, d) => status === "enviado" && d.rastreio ? `enviado:${d.rastreio}` : status;
const escE = t => String(t ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const brlE = v => "R$ " + (+v || 0).toFixed(2).replace(".", ",");
const TEXTOS = {
  pago:      ["✅ Pagamento confirmado", "Recebemos o seu pagamento! Agora é com a gente: vamos preparar seus bichinhos com carinho."],
  preparo:   ["🛠️ Seu pedido está em preparo", "Seus bichinhos já estão sendo impressos e embalados."],
  enviado:   ["📦 Seu pedido foi enviado", "Seu pedido saiu para entrega."],
  entregue:  ["🏠 Pedido entregue", "Seu pedido foi entregue. Esperamos que você ame seus bichinhos! 🐾"],
  cancelado: ["Pedido cancelado", "Seu pedido foi cancelado. Se tiver qualquer dúvida, é só responder este e-mail ou falar com a gente pelo WhatsApp."],
};
/* e-mails do Pix (não são mudanças de andamento feitas no painel) */
const TEXTOS_PIX = {
  aguardando: ["⏳ Falta só pagar o Pix", "Seu pedido está reservado. Pague com o código Pix abaixo (copia e cola) no app do seu banco antes do prazo."],
  recuperacao: ["🐾 Seu Pix expirou, mas seus bichinhos ainda estão aqui", "Não deu tempo de pagar? Sem problema, nada foi cobrado. É só gerar um novo Pix com os mesmos itens, em um clique."],
};
const textosDe = (status, d) => TEXTOS_PIX[status] || (d.entrega === "retirada" && status === "enviado"
  ? ["🏪 Seu pedido está pronto para retirada", `Seu pedido já pode ser retirado!${d.retiradaLocal ? ` ${d.retiradaLocal}` : ""} Fale com a gente pelo WhatsApp para combinar o horário.`]
  : d.entrega === "retirada" && status === "entregue" ? ["🏠 Pedido retirado", "Seu pedido foi retirado. Esperamos que você ame seus bichinhos! 🐾"] : TEXTOS[status]);
function htmlEmail(env, d, token, status) {
  const [titulo, texto] = textosDe(status, d);
  const site = (env.SITE_URL || "https://popzin.com.br").replace(/\/+$/, "");
  const link = `${site}/pedido.html?id=${encodeURIComponent(d.id)}&t=${encodeURIComponent(token)}${status === "recuperacao" ? "&novo=1" : ""}`;
  const nome = escE((d.cliente?.nome || "").split(" ")[0]);
  const prazo = d.expiraEm ? new Date(d.expiraEm).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit", timeZone: "America/Sao_Paulo" }) : "";
  const blocoPix = status === "aguardando" && d.qr ? `<div style="background:#fff6d6;border-radius:10px;padding:12px;margin:16px 0">⏰ Pague até <b>${prazo}</b> (horário de Brasília).<br>Pix copia e cola:<br><code style="display:block;word-break:break-all;font-size:12px;background:#fff;border-radius:8px;padding:8px;margin-top:6px">${escE(d.qr)}</code></div>` : "";
  const botao = status === "aguardando" ? "Ver o pedido e pagar" : status === "recuperacao" ? "🔄 Gerar novo Pix" : "Acompanhar meu pedido";
  const itens = (d.itens || []).map(i => `<tr><td style="padding:6px 0;border-bottom:1px solid #eee">${i.q}× ${escE(i.nome)}${i.chaveiro ? " 🔑" : ""}</td><td style="padding:6px 0;border-bottom:1px solid #eee;text-align:right">${brlE(i.un * i.q)}</td></tr>`).join("");
  const rastreio = status === "enviado" && d.rastreio
    ? `<div style="background:#e3f0ff;border-radius:10px;padding:12px;margin:16px 0">Código de rastreio: <b style="font-size:16px">${escE(d.rastreio)}</b><br><a href="https://rastreamento.correios.com.br/app/index.php?objetos=${encodeURIComponent(d.rastreio)}" style="color:#0784b0">Rastrear nos Correios</a></div>` : "";
  return { link, html: `<!DOCTYPE html><html><body style="margin:0;background:#f6f3ff;font-family:Arial,Helvetica,sans-serif;color:#1d1838">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:16px;overflow:hidden">
<tr><td style="background:#0b1030;padding:18px 24px"><img src="${site}/img/marca/logo-texto.png" alt="PopZin" height="44" style="display:block;height:44px"></td></tr>
<tr><td style="padding:24px">
<h1 style="font-size:22px;margin:0 0 8px">${titulo}</h1>
<p style="margin:0 0 4px">${nome ? `Olá, ${nome}! ` : ""}${texto}</p>
<p style="margin:0 0 16px;color:#77729a;font-size:13px">Pedido <b>${escE(d.id.toUpperCase())}</b></p>
${rastreio}${blocoPix}
<a href="${link}" style="display:inline-block;background:#7b2ff7;color:#ffffff;text-decoration:none;font-weight:bold;padding:12px 20px;border-radius:10px">${botao}</a>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:20px;font-size:14px">${itens}
<tr><td style="padding:6px 0">${d.entrega === "retirada" ? "🏪 Retirada pessoalmente" : "Frete"}</td><td style="padding:6px 0;text-align:right">${d.frete ? brlE(d.frete) : "Grátis"}</td></tr>
<tr><td style="padding:6px 0"><b>Total</b></td><td style="padding:6px 0;text-align:right"><b>${brlE(d.total)}</b></td></tr></table>
<p style="color:#77729a;font-size:12px;margin-top:20px">Guarde este e-mail: pelo botão acima você acompanha o andamento a qualquer momento.</p>
</td></tr>
<tr><td style="background:#f6f3ff;padding:14px 24px;font-size:12px;color:#77729a;text-align:center">PopZin · Seu mundo em miniatura · <a href="${site}" style="color:#7b2ff7">popzin.com.br</a></td></tr>
</table></td></tr></table></body></html>` };
}
async function enviarEmailStatus(env, d, token, status) {
  if (!env.RESEND_API_KEY || !textosDe(status, d) || !d.cliente?.email || !token) return false;
  const { html, link } = htmlEmail(env, d, token, status);
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST", headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json", "Idempotency-Key": `${d.id}-${chaveEmailDe(status, d)}` },
    body: JSON.stringify({ from: env.EMAIL_DE || "PopZin <pedidos@popzin.com.br>", to: [d.cliente.email], subject: `${textosDe(status, d)[0]} — pedido ${d.id.toUpperCase()}`,
      html, text: `${textosDe(status, d)[0]}\n\n${textosDe(status, d)[1]}${status === "aguardando" && d.qr ? `\n\nPix copia e cola:\n${d.qr}` : ""}\n\n${status === "recuperacao" ? "Gerar novo Pix" : "Acompanhe seu pedido"}: ${link}${status === "enviado" && d.rastreio ? `\nRastreio: ${d.rastreio}` : ""}` }),
  });
  if (!r.ok) throw new Error(`Resend ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return true;
}

/* aviso para a loja quando entra um pedido pago.
   O(s) e-mail(s) ficam no segredo AVISO_EMAIL do Cloudflare (separe vários por vírgula). */
async function avisarDono(env, d) {
  const para = String(env.AVISO_EMAIL || "").split(",").map(x => x.trim()).filter(x => /@/.test(x));
  if (!env.RESEND_API_KEY || !para.length) return false;
  const c = d.cliente || {};
  const forma = d.pagamento === "cartao" ? `💳 Cartão${d.cartao?.tipo === "debit_card" ? " débito" : ` ${d.cartao?.parcelas || 1}x`}` : "⚡ Pix";
  const linhas = (d.itens || []).map(i => `<tr><td style="padding:4px 8px">${i.q}× ${escE(i.nome)}${i.chaveiro ? " + chaveiro" : ""}</td><td style="padding:4px 8px;text-align:right">${brlE(i.un * i.q)}</td></tr>`).join("");
  const painel = `${(env.SITE_URL || "https://popzin.com.br").replace(/\/$/, "")}/admin.html`;
  const html = `<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;color:#1d1640">
    <h2 style="color:#7b2ff7;margin:0 0 6px">🎉 Novo pedido pago!</h2>
    <p style="margin:0 0 14px">Pedido <b>${escE(d.id.toUpperCase())}</b> · ${forma} · <b>${brlE(d.total)}</b></p>
    <table style="width:100%;border-collapse:collapse;background:#faf7ff;border-radius:10px">${linhas}
      <tr><td style="padding:4px 8px">${d.entrega === "retirada" ? "🏪 RETIRADA PESSOALMENTE" : "Frete"}</td><td style="padding:4px 8px;text-align:right">${d.frete ? brlE(d.frete) : "Grátis"}</td></tr></table>
    <p style="margin:14px 0 4px"><b>${escE(c.nome)}</b> · ${escE(c.telefone)}<br>${escE(c.rua)}, ${escE(c.numero)}${c.complemento ? " - " + escE(c.complemento) : ""} · ${escE(c.bairro)}<br>${escE(c.cidade)}/${escE(c.uf)} · CEP ${escE(c.cep)}</p>
    ${d.obs ? `<p style="background:#fff6d6;padding:8px;border-radius:8px">📝 ${escE(d.obs)}</p>` : ""}
    <p><a href="${painel}" style="background:#7b2ff7;color:#fff;padding:10px 16px;border-radius:10px;text-decoration:none;font-weight:bold">Abrir o painel</a></p></div>`;
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST", headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json", "Idempotency-Key": `${d.id}-aviso-dono` },
    body: JSON.stringify({ from: env.EMAIL_DE || "PopZin <pedidos@popzin.com.br>", to: para, subject: `🎉 Novo pedido pago — ${d.id.toUpperCase()} — ${brlE(d.total)}`,
      html, text: `Novo pedido pago ${d.id.toUpperCase()} — ${brlE(d.total)} (${forma})\n${(d.itens || []).map(i => `${i.q}x ${i.nome}`).join("\n")}\n${c.nome} · ${c.cidade}/${c.uf}\nPainel: ${painel}` }),
  });
  if (!r.ok) throw new Error(`Resend ${r.status}`);
  return true;
}

/* o painel chama depois de mudar o status / salvar o rastreio.
   Quem chama prova que é o administrador lendo o pedido no Firestore com o próprio login
   (as regras só deixam o administrador ler pedidos). */
async function notificar(req, env) {
  const tokenAdmin = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const { id } = await req.json().catch(() => ({}));
  if (!tokenAdmin || !/^pz[a-z0-9]+$/.test(id || "")) throw erroPublico("Requisição inválida.");
  const prova = await fetch(`${fsBase(env)}/pedidos/${id}`, { headers: { Authorization: `Bearer ${tokenAdmin}` } });
  if (!prova.ok) throw erroPublico("Sem permissão.", 403);
  for (let tentativa = 0; tentativa < 2; tentativa++) {
    const ped = await lerPedido(env, id);
    if (!ped) throw erroPublico("Pedido não encontrado.", 404);
    const d = { id, ...ped.dados }, status = ped.status, chave = chaveEmailDe(status, d), token = ped.doc.fields.token?.stringValue;
    if (!TEXTOS[status]) return { enviado: false, motivo: "sem aviso para este status" };
    if (!d.cliente?.email || !token) return { enviado: false, motivo: "sem e-mail para este pedido" };
    if ((d.emails || {})[chave]) return { enviado: false, motivo: "já enviado" };
    if (!env.RESEND_API_KEY) return { enviado: false, motivo: "e-mail não configurado" };
    const novo = { ...d, emails: { ...(d.emails || {}), [chave]: new Date().toISOString() } };
    if (!(await gravarPedidoSe(env, ped, novo, status))) continue;            // mudou no meio: tenta de novo
    await enviarEmailStatus(env, novo, token, status);
    return { enviado: true, para: d.cliente.email.replace(/^(.).*(@.*)$/, "$1***$2") };
  }
  return { enviado: false, motivo: "tente de novo" };
}

/* ---------------------------------------------------- WhatsApp para a loja
   CallMeBot (grátis, só para o próprio número). Segredos CALLMEBOT_FONE e CALLMEBOT_KEY.
   O cliente não recebe WhatsApp automático. */
async function avisarDonoWhats(env, texto) {
  if (!env.CALLMEBOT_FONE || !env.CALLMEBOT_KEY) return false;
  const fone = "+" + String(env.CALLMEBOT_FONE).replace(/\D/g, "");
  const r = await fetch(`https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent(fone)}&text=${encodeURIComponent(texto.slice(0, 1500))}&apikey=${encodeURIComponent(env.CALLMEBOT_KEY)}`);
  const txt = (await r.text()).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  if (!r.ok || !/queued|sent|enviad/i.test(txt)) throw new Error(`CallMeBot ${r.status}: ${txt.slice(0, 300)}`);
  return txt;
}
/* ---------------------------------------------------- Telegram para a loja
   Segredo TELEGRAM_TOKEN (do @BotFather). O chat é descoberto no teste do painel: a pessoa manda /start
   para o bot e o servidor guarda o chat em privado/telegram (coleção que o site não lê). */
const telegramApi = (env, metodo, corpo) => fetch(`https://api.telegram.org/bot${env.TELEGRAM_TOKEN}/${metodo}`, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(corpo || {}) }).then(r => r.json());
async function chatTelegram(env) {
  if (env.TELEGRAM_CHAT_ID) return String(env.TELEGRAM_CHAT_ID);
  const d = await fs(env, "/privado/telegram").catch(() => null);
  return d?.fields?.chat?.stringValue || "";
}
const salvarChatTg = (env, chat, nome) => fs(env, "/privado/telegram", { method: "PATCH", body: JSON.stringify({ fields: {
  chat: { stringValue: chat }, nome: { stringValue: nome || "" }, em: { timestampValue: new Date().toISOString() } } }) });
const paraHtmlTg = t => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\*([^*\n]+)\*/g, "<b>$1</b>");
async function avisarTelegram(env, texto, teclado) {
  if (!env.TELEGRAM_TOKEN) return false;
  const chat = await chatTelegram(env);
  if (!chat) throw new Error("Telegram: falta mandar /start para o bot e testar no painel");
  const corpo = { text: paraHtmlTg(texto).slice(0, 4000), parse_mode: "HTML", disable_web_page_preview: true, ...(teclado ? { reply_markup: teclado } : {}) };
  let j = await telegramApi(env, "sendMessage", { chat_id: chat, ...corpo });
  const novoId = j.parameters?.migrate_to_chat_id;                       // o grupo virou "supergrupo" e mudou de id
  if (!j.ok && novoId) { await salvarChatTg(env, String(novoId), "grupo"); j = await telegramApi(env, "sendMessage", { chat_id: novoId, ...corpo }); }
  if (!j.ok) throw new Error(`Telegram: ${j.description || "erro"}`);
  return j.result?.message_id || true;
}
/* ---------------------------------------------------- pedidos no Telegram com botões
   Cada pedido chega no grupo com botões: 🙋 Eu pego (vira o responsável), 📦 Pronto p/ retirar / Embalado,
   🚚 Postado e ✅ Entregue. Tocar no botão muda o pedido no painel, manda o e-mail ao cliente e atualiza a mensagem
   com quem fez e quando. O servidor guarda em dados.tg o texto original e o número da mensagem. */
const segredoTg = async env => hexDe(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("popzin-tg:" + env.TELEGRAM_TOKEN))).slice(0, 40);
const quandoTg = iso => new Date(iso).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", timeZone: "America/Sao_Paulo" });
function situacaoTg(d, status) {
  const ret = d.entrega === "retirada";
  return { novo: "💬 Pedido pelo WhatsApp, falta confirmar", aguardando: "⏳ Aguardando o Pix", pago: "🟡 A embalar", preparo: d.embalado ? "📦 Embalado, falta postar" : "🟡 A embalar",
    enviado: ret ? "📦 Pronto, esperando o cliente retirar" : "🚚 Postado", entregue: "✅ Retirado/Entregue", expirado: "⌛ Expirado", cancelado: "✖️ Cancelado" }[status] || status;
}
function tecladoTg(d, status) {
  const id = d.id, ret = d.entrega === "retirada", b = [];
  if (!["entregue", "cancelado", "expirado"].includes(status)) b.push({ text: d.resp ? "🔄 Assumir" : "🙋 Eu pego", callback_data: `pg:${id}` });
  if (["pago", "preparo"].includes(status)) {
    if (ret) b.push({ text: "📦 Pronto p/ retirar", callback_data: `pr:${id}` });
    else if (!d.embalado) b.push({ text: "📦 Embalado", callback_data: `em:${id}` });
    else b.push({ text: "🚚 Postado", callback_data: `po:${id}` });
  }
  if (status === "enviado") b.push({ text: "✅ Retirado/Entregue", callback_data: `ok:${id}` });
  return b.length ? { inline_keyboard: [b] } : { inline_keyboard: [] };
}
function textoTg(d, status) {
  const log = (d.tg?.log || []).map(l => `• ${l.txt} — ${l.por} · ${quandoTg(l.em)}`).join("\n");
  const nota = String(d.notaInterna || "").trim();
  return `${d.tg?.texto || ""}${nota ? `\n\n🗒️ *NOTA DA EQUIPE:* ${nota}` : ""}\n\n📍 *${situacaoTg(d, status)}*${d.resp ? `\n🙋 Com: *${d.resp}*` : ""}${log ? `\n${log}` : ""}`;
}
function textoPedidoTg(d) {
  const c = d.cliente || {}, ret = d.entrega === "retirada";
  const onde = ret ? `🏪 Retirada${d.retiradaLocal ? ` ${String(d.retiradaLocal).replace(/^em\s+/i, "")}` : ""}` : `🚚 Envio ${c.cidade || ""}/${c.uf || ""}`;
  return `📦 *Pedido ${String(d.numero || d.id).toUpperCase()}* · ${brlE(d.total)}\n${onde}\n${itensTexto(d)}\n👤 ${c.nome || "sem nome"}${d.obs ? `\n📝 ${d.obs}` : ""}`;
}
/* painel: manda para o grupo os pedidos em andamento (pago, em preparo, pronto/postado), cada um com seus botões */
async function mandarAbertosTg(req, env) {
  const tokenAdmin = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const prova = tokenAdmin && await fetch(`${fsBase(env)}/pedidos?pageSize=1`, { headers: { Authorization: `Bearer ${tokenAdmin}` } });
  if (!prova || !prova.ok) throw erroPublico("Sem permissão.", 403);
  if (!env.TELEGRAM_TOKEN) throw erroPublico("Falta o TELEGRAM_TOKEN no Cloudflare.");
  const r = await fs(env, ":runQuery", { method: "POST", body: JSON.stringify({ structuredQuery: { from: [{ collectionId: "pedidos" }],
    where: { fieldFilter: { field: { fieldPath: "status" }, op: "IN", value: { arrayValue: { values: ["pago", "preparo", "enviado"].map(v => ({ stringValue: v })) } } } }, limit: 40 } }) });
  const peds = (r || []).filter(x => x.document).map(x => ({ id: x.document.name.split("/").pop(), d: lerJson(x.document) || {}, criado: x.document.fields.criado?.timestampValue || "" }))
    .sort((a, b) => a.criado.localeCompare(b.criado));
  await avisarTelegram(env, `📋 *Pedidos em andamento: ${peds.length}*\nCada um vem abaixo com os botões. Toque em 🙋 Eu pego para assumir.`);
  for (const p of peds) await avisarPedidoTg(env, p.id, textoPedidoTg({ ...p.d, id: p.id }));
  return { enviados: peds.length };
}
/* painel: depois de mudar nota, responsável ou andamento, atualiza a mensagem do pedido no grupo */
async function atualizarTg(req, env) {
  const tokenAdmin = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const prova = tokenAdmin && await fetch(`${fsBase(env)}/pedidos?pageSize=1`, { headers: { Authorization: `Bearer ${tokenAdmin}` } });
  if (!prova || !prova.ok) throw erroPublico("Sem permissão.", 403);
  const { id } = await req.json().catch(() => ({}));
  const ped = id && /^[a-z0-9]{6,40}$/i.test(id) && await lerPedido(env, id);
  if (!ped || !ped.dados.tg?.msg || !env.TELEGRAM_TOKEN) return { ok: false };
  const d = { ...ped.dados, id };
  const r = await telegramApi(env, "editMessageText", { chat_id: await chatTelegram(env), message_id: d.tg.msg, text: paraHtmlTg(textoTg(d, ped.status)).slice(0, 4000),
    parse_mode: "HTML", disable_web_page_preview: true, reply_markup: tecladoTg(d, ped.status) }).catch(e => ({ erro: e.message }));
  return { ok: !!r?.ok };
}
async function avisarPedidoTg(env, id, texto) {
  try { await avisarDonoWhats(env, texto); } catch (e) { console.error("aviso whats", e.message); }
  if (!env.TELEGRAM_TOKEN) return;
  try {
    const ped = await lerPedido(env, id); if (!ped) return;
    const d = { ...ped.dados, id, tg: { texto } };
    const msg = await avisarTelegram(env, textoTg(d, ped.status), tecladoTg(d, ped.status));
    if (typeof msg === "number") for (let i = 0; i < 2; i++) {                    // guarda o número da mensagem para editar depois
      const atual = await lerPedido(env, id); if (!atual) break;
      if (await gravarPedidoSe(env, atual, { ...atual.dados, tg: { texto, msg } }, atual.status)) break;
    }
  } catch (e) { console.error("aviso telegram pedido", id, e.message); }
}
const nomeEquipe = (cfg, quem) => {
  const n = s => String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
  const eq = (Array.isArray(cfg.equipe) ? cfg.equipe : []).find(e => e?.nome && (n(quem).startsWith(n(e.nome)) || n(e.nome).startsWith(n(quem).split(" ")[0])));
  return eq?.nome || String(quem || "alguém").split(" ")[0];
};
async function telegramWebhook(req, env) {
  if (!env.TELEGRAM_TOKEN || req.headers.get("X-Telegram-Bot-Api-Secret-Token") !== await segredoTg(env)) return new Response("não", { status: 403 });
  const up = await req.json().catch(() => ({}));
  const responder = (cq, texto) => telegramApi(env, "answerCallbackQuery", { callback_query_id: cq.id, text: texto, show_alert: false }).catch(() => {});
  const m = up.message;
  if (m?.text && /^\/start\b/.test(m.text) && m.chat && ["group", "supergroup", "private"].includes(m.chat.type)) {   // /start num grupo: os avisos passam a ir para ele
    if (!env.TELEGRAM_CHAT_ID) { await salvarChatTg(env, String(m.chat.id), m.chat.title || m.chat.first_name || "");
      await telegramApi(env, "sendMessage", { chat_id: m.chat.id, text: "✅ Pronto! Os pedidos da PopZin vão chegar aqui, com botões para pegar, embalar e entregar." }).catch(() => {}); }
    return new Response("ok");
  }
  const cq = up.callback_query; if (!cq?.data) return new Response("ok");
  const chat = await chatTelegram(env);
  if (String(cq.message?.chat?.id) !== chat) { await responder(cq, "Este grupo não está autorizado."); return new Response("ok"); }
  const [acao, id] = String(cq.data).split(":");
  const ped = id && await lerPedido(env, id);
  if (!ped) { await responder(cq, "Pedido não encontrado."); return new Response("ok"); }
  const cfg = await lerConfig(env).catch(() => ({}));
  const quem = nomeEquipe(cfg, [cq.from?.first_name, cq.from?.last_name].filter(Boolean).join(" ") || cq.from?.username);
  const agora = new Date().toISOString(), d = { ...ped.dados, id }, ret = d.entrega === "retirada";
  let status = ped.status, txt = "", aviso = "";
  const log = l => { d.tg = { ...(d.tg || {}), log: [...(d.tg?.log || []), { txt: l, por: quem, em: agora }] }; };
  if (acao === "pg") {
    if (d.resp === quem) { await responder(cq, "Este pedido já está com você 🙋"); return new Response("ok"); }
    const antes = d.resp;                                                          // pode assumir um pedido que estava com outra pessoa
    d.resp = quem; d.historico = [...(d.historico || []), { resp: quem, em: agora, por: `${quem} (Telegram)` }];
    log(antes ? `🔄 Assumiu (estava com ${antes})` : "🙋 Pegou o pedido"); aviso = antes ? `Agora o pedido é seu (estava com ${antes}) 🔄` : "Pedido é seu! 🙋";
    if (status === "pago") { status = "preparo"; }
  } else if (acao === "em" && ["pago", "preparo"].includes(status) && !ret) { d.embalado = { por: quem, em: agora }; status = "preparo"; log("📦 Embalado"); aviso = "Marcado como embalado 📦"; }
  else if (acao === "pr" && ["pago", "preparo"].includes(status) && ret) { status = "enviado"; d.embalado = { por: quem, em: agora }; log("📦 Pronto p/ retirar"); aviso = "Pronto para retirar 📦 (o cliente recebe o e-mail)"; }
  else if (acao === "po" && ["pago", "preparo"].includes(status) && !ret) { status = "enviado"; log("🚚 Postado"); aviso = "Marcado como postado 🚚"; }
  else if (acao === "ok" && status === "enviado") { status = "entregue"; log("✅ Retirado/Entregue"); aviso = "Entregue ✅"; }
  else { await responder(cq, "Este passo já foi feito ou o pedido mudou. Atualizei a mensagem."); }
  if (!d.resp && aviso && acao !== "pg") d.resp = quem;                            // quem embala/entrega sem pegar vira o responsável
  if (status !== ped.status) d.historico = [...(d.historico || []), { status, em: agora, por: `${quem} (Telegram)` }];
  const chave = chaveEmailDe(status, d), token = ped.doc.fields.token?.stringValue;
  const mandaEmail = status !== ped.status && TEXTOS[status] && d.cliente?.email && token && !(d.emails || {})[chave];
  if (mandaEmail) d.emails = { ...(d.emails || {}), [chave]: agora };
  if (aviso) {
    if (!(await gravarPedidoSe(env, ped, d, status))) { await responder(cq, "Alguém mexeu neste pedido agora. Tente de novo."); return new Response("ok"); }
    if (mandaEmail) try { await enviarEmailStatus(env, d, token, status); } catch (e) { console.error("email tg", id, e.message); }
    await responder(cq, aviso);
    if (status !== ped.status) await fs(env, "/config/versao?updateMask.fieldPaths=pago", { method: "PATCH", body: JSON.stringify({ fields: { pago: { timestampValue: agora } } }) }).catch(() => {});
  }
  if (!d.tg?.texto) d.tg = { ...(d.tg || {}), texto: String(cq.message?.text || "").split(/\n\n(?:🗒️|📍)/)[0] };
  await telegramApi(env, "editMessageText", { chat_id: cq.message.chat.id, message_id: cq.message.message_id, text: paraHtmlTg(textoTg(d, status)).slice(0, 4000),
    parse_mode: "HTML", disable_web_page_preview: true, reply_markup: tecladoTg(d, status) }).catch(() => {});
  return new Response("ok");
}
/* manda o aviso para a loja em todos os canais configurados; um canal com erro não atrapalha o outro */
async function avisarLoja(env, texto) {
  try { await avisarTelegram(env, texto); } catch (e) { console.error("aviso telegram", e.message); }
  try { await avisarDonoWhats(env, texto); } catch (e) { console.error("aviso whats", e.message); }
}
/* painel: testa os canais de aviso. No Telegram, descobre o chat de quem mandou /start para o bot */
async function testeAvisos(req, env) {
  const tokenAdmin = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const prova = tokenAdmin && await fetch(`${fsBase(env)}/pedidos?pageSize=1`, { headers: { Authorization: `Bearer ${tokenAdmin}` } });
  if (!prova || !prova.ok) throw erroPublico("Sem permissão.", 403);
  const msg = "✅ *Teste PopZin*\nOs avisos de pedidos estão funcionando 🐾";
  const out = {};
  if (!env.TELEGRAM_TOKEN) out.telegram = { ok: false, motivo: "falta o segredo TELEGRAM_TOKEN no Cloudflare" };
  else try {
    // procura o chat mais recente que falou com o bot; um grupo (bot adicionado ou /start no grupo) tem preferência
    let chat = await chatTelegram(env), onde = "";
    if (!env.TELEGRAM_CHAT_ID && !chat) {
      const up = await telegramApi(env, "getUpdates", { limit: 100 });
      if (!up.ok) throw new Error(up.description || "token inválido");
      const chats = (up.result || []).map(u => (u.message || u.edited_message || u.my_chat_member || {}).chat).filter(c => c && ["private", "group", "supergroup"].includes(c.type));
      const esc = chats.filter(c => c.type !== "private").pop() || chats.pop();
      if (esc && String(esc.id) !== chat) { chat = String(esc.id); await salvarChatTg(env, chat, esc.title || [esc.first_name, esc.last_name].filter(Boolean).join(" ")); }
      if (esc) onde = esc.type === "private" ? "conversa com você" : `grupo "${esc.title || ""}"`;
      if (!chat) throw new Error("mande /start para o bot (ou adicione o bot ao grupo e mande /start@nome_do_bot lá) e teste de novo");
    }
    await avisarTelegram(env, msg);
    const wh = await telegramApi(env, "setWebhook", { url: `${new URL(req.url).origin}/telegram`, secret_token: await segredoTg(env), allowed_updates: ["message", "callback_query"] });
    out.telegram = { ok: true, ...(onde ? { onde } : {}), botoes: !!wh.ok };
  } catch (e) { out.telegram = { ok: false, motivo: e.message }; }
  const paraEmail = String(env.AVISO_EMAIL || "").split(",").map(x => x.trim()).filter(x => /@/.test(x));
  if (!env.RESEND_API_KEY) out.email = { ok: false, motivo: "falta o segredo RESEND_API_KEY no Cloudflare (sem ele nenhum e-mail sai, nem para o cliente)" };
  else if (!paraEmail.length) out.email = { ok: false, motivo: "falta o segredo AVISO_EMAIL no Cloudflare (o e-mail que recebe o aviso de venda)" };
  else try {
    const r = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: env.EMAIL_DE || "PopZin <pedidos@popzin.com.br>", to: paraEmail, subject: "✅ Teste PopZin — aviso de venda por e-mail",
        text: "Os avisos de venda por e-mail estão funcionando 🐾", html: "<p>✅ Os avisos de venda por e-mail estão funcionando 🐾</p>" }) });
    if (!r.ok) throw new Error(`Resend ${r.status}: ${(await r.text()).slice(0, 200)}`);
    out.email = { ok: true, onde: paraEmail.map(x => x.replace(/^(.).*(@.*)$/, "$1***$2")).join(", ") };
  } catch (e) { out.email = { ok: false, motivo: e.message }; }
  if (env.CALLMEBOT_FONE && env.CALLMEBOT_KEY) try { out.whatsapp = { ok: true, resposta: await avisarDonoWhats(env, msg) }; } catch (e) { out.whatsapp = { ok: false, motivo: e.message }; }
  return out;
}
const itensTexto = d => (d.itens || []).map(i => `• ${i.q}x ${i.nome}${i.cor ? ` (${i.cor})` : ""}${i.chaveiro ? " + chaveiro" : ""}`).join("\n");
function textoDonoPago(d) {
  const c = d.cliente || {};
  const forma = d.pagamento === "cartao" ? "Cartão" : "Pix";
  const ent = d.entrega === "retirada" ? "🏪 RETIRADA" : `🚚 ${c.cidade || ""}/${c.uf || ""}`;
  return `🎉 *Novo pedido pago!*\nPedido ${String(d.id).toUpperCase()} · ${forma} · *${brlE(d.total)}*\n${itensTexto(d)}\n👤 ${c.nome || ""} · ${c.telefone || ""}\n${ent}${d.obs ? `\n📝 ${d.obs}` : ""}`;
}
/* o site avisa que um cliente clicou em "pedir pelo WhatsApp": manda o resumo para a loja (uma vez) */
async function pedidoWhats(req, env) {
  const { id } = await req.json().catch(() => ({}));
  if (!/^pzw[a-z0-9]{6,20}$/.test(id || "")) throw erroPublico("Requisição inválida.");
  if (!(env.CALLMEBOT_FONE && env.CALLMEBOT_KEY) && !env.TELEGRAM_TOKEN) return { ok: true };
  for (let tentativa = 0; tentativa < 4; tentativa++) {
    const ped = await lerPedido(env, id);
    if (!ped) { await new Promise(r => setTimeout(r, 1500)); continue; }         // o site ainda está gravando
    const d = ped.dados;
    if (d.avisoLoja || ped.status !== "novo") return { ok: true };
    if (Date.now() - Date.parse(ped.doc.fields.criado?.timestampValue || 0) > 15 * 60e3) return { ok: true };
    if (!(await gravarPedidoSe(env, ped, { ...d, avisoLoja: new Date().toISOString() }, "novo"))) continue;
    const c = d.cliente || {};
    await avisarPedidoTg(env, id, `💬 *Pedido pelo WhatsApp*\nPedido ${id.toUpperCase()} · *${brlE(d.total)}*\n${itensTexto(d)}\n👤 ${c.nome || "sem nome"} · ${c.telefone ? `wa.me/55${String(c.telefone).replace(/^55/, "")}` : ""}\n${d.regiao || ""}${d.obs ? `\n📝 ${d.obs}` : ""}\n(o cliente pode ainda não ter enviado a mensagem)`);
    return { ok: true };
  }
  return { ok: true };
}
