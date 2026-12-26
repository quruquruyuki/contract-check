import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";

const CFG = window.CC_CONFIG;
const sb = createClient(CFG.url, CFG.key, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } });
const $ = id => document.getElementById(id);
const FN = "contract-check";

const TYPES = [
  ["", "おまかせ"], ["insurance", "保険"], ["house", "家・建築・不動産"], ["loan", "ローン"],
  ["rent", "賃貸"], ["telecom", "スマホ・サブスク"], ["job", "仕事"], ["other", "その他"],
];
const TYPE_NAME = Object.fromEntries(TYPES.filter(t => t[0]));
const LEVEL = { high: "要注意", mid: "確認", low: "参考" };
const MAX_PICS = 20;
const MAX_BYTES = 14_000_000; // 送る写真・PDFの合計（base64）の上限
const MAX_PDFS = 10;

let user = null;
let checks = [];
let current = null;
let pics = [];        // { blob, url, b64 }
let pdfs = [];        // { name, b64 }
let docType = "";

/* ---------- util ---------- */
function toast(msg, ms = 2400) { const t = $("toast"); t.textContent = msg; t.classList.add("on"); clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove("on"), ms); }
function esc(s) { return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function fmtDate(s) { const d = new Date(s); return `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, "0")}.${String(d.getDate()).padStart(2, "0")}`; }
function show(id) { for (const s of ["auth", "home", "new", "detail"]) $(s).classList.toggle("hidden", s !== id); window.scrollTo(0, 0); }

async function shrink(file, max = 1800, quality = 0.82) {
  const bmp = await createImageBitmap(file, { imageOrientation: "from-image" }).catch(() => null);
  let w, h, src;
  if (bmp) { w = bmp.width; h = bmp.height; src = bmp; }
  else {
    src = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = URL.createObjectURL(file); });
    w = src.naturalWidth; h = src.naturalHeight;
  }
  const s = Math.min(1, max / Math.max(w, h));
  const c = document.createElement("canvas"); c.width = Math.round(w * s); c.height = Math.round(h * s);
  c.getContext("2d").drawImage(src, 0, 0, c.width, c.height);
  return await new Promise(r => c.toBlob(r, "image/jpeg", quality));
}
function toB64(blob) { return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(",")[1]); r.onerror = rej; r.readAsDataURL(blob); }); }

async function callFn(body) {
  const { data, error } = await sb.functions.invoke(FN, { body });
  if (error) {
    let msg = error.message;
    try { const j = await error.context.json(); if (j?.error) msg = j.error; } catch {}
    throw new Error(msg);
  }
  if (data?.error) throw new Error(data.error);
  return data;
}

/* ---------- 一覧 ---------- */
async function loadList() {
  const { data, error } = await sb.from("cc_checks").select("id,title,doc_type,pages,created_at,result").order("created_at", { ascending: false }).limit(200);
  if (error) { toast("読み込めませんでした：" + error.message); return; }
  checks = data || [];
  renderList();
}
function counts(r) {
  const c = { high: 0, mid: 0, low: 0 };
  for (const x of r?.risks || []) c[x.level] = (c[x.level] || 0) + 1;
  return c;
}
function countPills(c) {
  return ["high", "mid", "low"].filter(k => c[k]).map(k => `<span class="pill ${k}">${LEVEL[k]} ${c[k]}</span>`).join("");
}
function renderList() {
  const el = $("list");
  if (!checks.length) { el.innerHTML = `<div class="empty">まだチェックした書類はありません。<br>保険の申込書や契約書を撮ってみましょう。</div>`; return; }
  el.innerHTML = checks.map(c => `
    <button class="item" data-id="${c.id}">
      <strong>${esc(c.title)}</strong>
      <div class="meta"><span>${fmtDate(c.created_at)}</span><span>${esc(TYPE_NAME[c.doc_type] || "")}</span>${countPills(counts(c.result))}</div>
    </button>`).join("");
  el.querySelectorAll(".item").forEach(b => b.onclick = () => openCheck(b.dataset.id));
}

/* ---------- 新しいチェック ---------- */
function resetNew() {
  pics.forEach(p => URL.revokeObjectURL(p.url));
  pics = []; pdfs = []; docType = ""; $("concern").value = "";
  renderNew();
}
function renderNew() {
  $("pics").innerHTML = pics.map((p, i) => `<div class="pic"><img src="${p.url}" alt=""><span class="n">${i + 1}</span><button class="x" data-i="${i}" aria-label="外す">×</button></div>`).join("");
  $("pics").querySelectorAll(".x").forEach(b => b.onclick = () => { const [p] = pics.splice(+b.dataset.i, 1); URL.revokeObjectURL(p.url); renderNew(); });
  $("pdfList").innerHTML = pdfs.map((p, i) => `<div class="pdfbox card"><span>📄 ${esc(p.name)}</span><button class="link danger" data-i="${i}">外す</button></div>`).join("");
  $("pdfList").querySelectorAll("button").forEach(b => b.onclick = () => { pdfs.splice(+b.dataset.i, 1); renderNew(); });
  $("types").innerHTML = TYPES.map(([k, n]) => `<button class="chip ${docType === k ? "on" : ""}" data-k="${k}">${n}</button>`).join("");
  $("types").querySelectorAll(".chip").forEach(b => b.onclick = () => { docType = b.dataset.k; renderNew(); });
  $("runBtn").disabled = !pics.length && !pdfs.length;
  const parts = [pdfs.length ? `PDF ${pdfs.length}個` : "", pics.length ? `写真${pics.length}枚` : ""].filter(Boolean);
  $("runBtn").textContent = parts.length ? `${parts.join("＋")}をチェックする` : "チェックする";
}
async function addFiles(files) {
  for (const f of files) {
    if (pics.length >= MAX_PICS) { toast(`写真は${MAX_PICS}枚までです`); break; }
    try {
      const blob = await shrink(f);
      pics.push({ blob, url: URL.createObjectURL(blob), b64: await toB64(blob) });
    } catch { toast("読み込めない写真がありました"); }
  }
  renderNew();
}
$("camBtn").onclick = () => $("camIn").click();
$("libBtn").onclick = () => $("libIn").click();
$("pdfBtn").onclick = () => $("pdfIn").click();
$("camIn").onchange = e => { addFiles([...e.target.files]); e.target.value = ""; };
$("libIn").onchange = e => { addFiles([...e.target.files]); e.target.value = ""; };
$("pdfIn").onchange = async e => {
  const files = [...e.target.files]; e.target.value = "";
  for (const f of files) {
    if (pdfs.length >= MAX_PDFS) { toast(`PDFは${MAX_PDFS}個までです`); break; }
    if (pdfs.some(p => p.name === f.name && p.size === f.size)) continue; // 同じファイルは1回だけ
    if (f.size > 10_000_000) { toast(`「${f.name}」は大きすぎます（10MBまで）`, 3500); continue; }
    pdfs.push({ name: f.name, size: f.size, b64: await toB64(f) });
  }
  renderNew();
};
$("newBtn").onclick = () => { resetNew(); show("new"); };
$("newBack").onclick = () => { show("home"); };

$("runBtn").onclick = async () => {
  const size = pdfs.reduce((n, p) => n + p.b64.length, 0) + pics.reduce((n, p) => n + p.b64.length, 0);
  if (size > MAX_BYTES) { toast("ファイルの合計が大きすぎます（約10MBまで）。PDFや写真を減らしてください", 4000); return; }
  const heavy = pics.length > 6 || pdfs.length > 1 || size > 4_000_000;
  overlay(true, "書類を読んでいます…", heavy ? "量が多いので2〜3分かかることがあります" : "1〜2分ほどかかります");
  const t0 = Date.now();
  const tick = setInterval(() => {
    const s = Math.round((Date.now() - t0) / 1000);
    $("ovMsg").textContent = s < 25 ? "書類を読んでいます…" : s < 60 ? "条件を一つずつ確かめています…" : "まとめています…";
  }, 1000);
  try {
    const r = await callFn({
      action: "analyze",
      images: pics.map(p => p.b64),
      pdfs: pdfs.map(p => ({ name: p.name, data: p.b64 })),
      doc_type: docType || undefined,
      concern: $("concern").value.trim() || undefined,
    });
    resetNew();
    await loadList();
    await openCheck(r.id);
  } catch (e) {
    toast(e.message || "チェックできませんでした", 5000);
  } finally { clearInterval(tick); overlay(false); }
};
function overlay(on, msg = "", sub = "") { $("overlay").classList.toggle("hidden", !on); $("ovMsg").textContent = msg; $("ovSub").textContent = sub; }

/* ---------- 結果 ---------- */
async function openCheck(id) {
  const { data, error } = await sb.from("cc_checks").select("id,title,doc_type,pages,concern,created_at,result,chat").eq("id", id).single();
  if (error) { toast("開けませんでした"); return; }
  current = data;
  renderDetail();
  setTab("risks");
  show("detail");
}
function renderDetail() {
  const c = current, r = c.result || {};
  $("dTitle").textContent = c.title;
  $("dMeta").innerHTML = `<span>${fmtDate(c.created_at)}</span><span>${esc(TYPE_NAME[c.doc_type] || "")}</span>${c.pages ? `<span>${c.pages}枚</span>` : ""}`;
  $("dSummary").innerHTML = `${esc(r.summary)}<div class="counts">${countPills(counts(r))}</div>`
    + (c.concern ? `<div class="note" style="margin-bottom:0">気になっていたこと：${esc(c.concern)}</div>` : "");

  const warn = r.unreadable ? `<div class="warnbox">読み取りの注意：${esc(r.unreadable)}</div>` : "";
  const risks = (r.risks || []).map(x => `
    <div class="risk ${x.level}">
      <span class="pill ${x.level}">${LEVEL[x.level]}</span>${x.where ? ` <span class="w">${esc(x.where)}</span>` : ""}
      <div class="t">${esc(x.title)}</div>
      <div class="d">${esc(x.detail)}</div>
      ${x.quote ? `<div class="q">「${esc(x.quote)}」</div>` : ""}
      ${x.action ? `<div class="a">👉 ${esc(x.action)}</div>` : ""}
    </div>`).join("");
  const missing = (r.missing || []).length ? `<h2>書類からは確認できなかったこと</h2><div class="card"><ul class="qs">${r.missing.map(m => `<li>${esc(m)}</li>`).join("")}</ul></div>` : "";
  $("tab-risks").innerHTML = warn + (risks || `<div class="empty">目立った注意点は見つかりませんでした。</div>`) + missing;

  $("tab-points").innerHTML = (r.key_points || []).length
    ? `<table class="kv">${r.key_points.map(k => `<tr><td>${esc(k.label)}</td><td>${esc(k.value)}${k.where ? `<span class="w">${esc(k.where)}</span>` : ""}</td></tr>`).join("")}</table>`
    : `<div class="empty">要点を取り出せませんでした。</div>`;

  const qs = r.questions || [];
  $("tab-questions").innerHTML = qs.length
    ? `<div class="card"><ul class="qs">${qs.map(q => `<li>${esc(q)}</li>`).join("")}</ul></div>
       <div class="row" style="margin-top:12px"><button class="btn ghost" id="copyQs">まとめてコピー</button></div>`
    : `<div class="empty">質問はありません。</div>`;
  if (qs.length) $("copyQs").onclick = async () => {
    try { await navigator.clipboard.writeText(`【${c.title}】確認したいこと\n` + qs.map((q, i) => `${i + 1}. ${q}`).join("\n")); toast("コピーしました"); }
    catch { toast("コピーできませんでした"); }
  };

  renderChat();
  const sugs = ["途中で解約したら、いくらかかる？", "お金が出ない（払われない）のはどんなとき？", "この中で一番大事な注意点は？", "あとから金額が上がることはある？"];
  $("sugs").innerHTML = sugs.map(s => `<button>${esc(s)}</button>`).join("");
  $("sugs").querySelectorAll("button").forEach(b => b.onclick = () => { $("askIn").value = b.textContent; $("askIn").focus(); });
}
function renderChat() {
  const chat = current.chat || [];
  $("chat").innerHTML = chat.map(m => `<div class="msg ${m.role === "user" ? "user" : "ai"}">${esc(m.text)}</div>`).join("")
    || `<p class="note">チェック結果と書類の文字をもとに、AIが答えます。</p>`;
}
function setTab(t) {
  $("tabs").querySelectorAll("button").forEach(b => b.classList.toggle("on", b.dataset.t === t));
  for (const k of ["risks", "points", "questions", "chat"]) $("tab-" + k).classList.toggle("hidden", k !== t);
}
$("tabs").querySelectorAll("button").forEach(b => b.onclick = () => setTab(b.dataset.t));
$("detBack").onclick = () => { show("home"); };

$("askBtn").onclick = async () => {
  const q = $("askIn").value.trim();
  if (!q || !current) return;
  $("askBtn").disabled = true;
  current.chat = [...(current.chat || []), { role: "user", text: q }, { role: "ai", text: "考えています…" }];
  renderChat(); $("askIn").value = "";
  try {
    const r = await callFn({ action: "ask", id: current.id, q });
    current.chat = r.chat;
  } catch (e) {
    current.chat = current.chat.slice(0, -2);
    $("askIn").value = q;
    toast(e.message || "答えられませんでした", 4000);
  } finally { $("askBtn").disabled = false; renderChat(); window.scrollTo(0, document.body.scrollHeight); }
};

$("renameBtn").onclick = async () => {
  const t = prompt("名前", current.title);
  if (!t || !t.trim()) return;
  const { error } = await sb.from("cc_checks").update({ title: t.trim().slice(0, 120), updated_at: new Date().toISOString() }).eq("id", current.id);
  if (error) { toast("変えられませんでした"); return; }
  current.title = t.trim(); renderDetail(); loadList();
};
$("delBtn").onclick = async () => {
  if (!confirm("このチェック結果を削除しますか？")) return;
  const { error } = await sb.from("cc_checks").delete().eq("id", current.id);
  if (error) { toast("削除できませんでした"); return; }
  current = null; await loadList(); show("home"); toast("削除しました");
};

/* ---------- ログイン ---------- */
let signUpMode = false;
$("authSwitch").onclick = () => {
  signUpMode = !signUpMode;
  $("authBtn").textContent = signUpMode ? "新規登録" : "ログイン";
  $("authSwitch").textContent = signUpMode ? "登録済みの方はログイン" : "はじめての方は新規登録";
  $("authMsg").textContent = "";
};
$("authForm").onsubmit = async e => {
  e.preventDefault();
  const email = $("email").value.trim(), password = $("password").value;
  $("authBtn").disabled = true; $("authMsg").textContent = "";
  try {
    if (signUpMode) {
      const { data, error } = await sb.auth.signUp({ email, password, options: { emailRedirectTo: location.href.split("#")[0] } });
      if (error) throw error;
      if (!data.session) $("authMsg").textContent = "確認メールを送りました。メール内のリンクを開いたあと、ここに戻ってログインしてください。";
    } else {
      const { error } = await sb.auth.signInWithPassword({ email, password });
      if (error) throw error;
    }
  } catch (err) {
    $("authMsg").textContent = err.message.includes("Invalid login") ? "メールアドレスかパスワードが違います。" : "エラー：" + err.message; window.Motion?.shake($("authMsg").closest("form")||$("authMsg").parentElement);
  } finally { $("authBtn").disabled = false; }
};
$("logout").onclick = async () => { await sb.auth.signOut(); };

sb.auth.onAuthStateChange((_ev, session) => {
  const u = session?.user || null;
  if (u?.id === user?.id && (u || !$("auth").classList.contains("hidden"))) return;
  user = u;
  if (user) { show("home"); setTimeout(loadList, 0); }
  else { checks = []; current = null; show("auth"); }
});
