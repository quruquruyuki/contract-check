// 契約書・保険の要点チェック 用 Edge Function
// ・analyze：書類の写真（またはPDF）を読んで、要点・損になりそうな条件・確認すべき質問をまとめて保存する
//            写真そのものは保存しない。書類の文字は、氏名・住所・番号などを伏せた形でだけ保存する
// ・ask    ：保存したチェック結果をもとに、追加の質問に答える
//
// 使う Secrets（ほかのアプリと共用・設定済み）:
//   ANTHROPIC_API_KEY … 読み取りと回答
//   ALLOWED_EMAIL     … このアプリを使えるログイン用メールアドレス
//   FAMILY_EMAILS     … 家族のログイン用メールアドレス（任意・カンマ区切り。本人がダッシュボードで設定）
// モデルは共通設定（app_settings: contract-check/analyze_model, ask_model）から読む

import { createClient } from "npm:@supabase/supabase-js@2";

const norm = (k: string) => k.toUpperCase().replace(/[^A-Z0-9]/g, "");
function env(name: string, ...aliases: string[]): string {
  const wanted = new Set([name, ...aliases].map(norm));
  for (const [k, v] of Object.entries(Deno.env.toObject())) {
    if (wanted.has(norm(k))) return v.trim().replace(/^["']|["']$/g, "").trim();
  }
  return "";
}
const ANTHROPIC_API_KEY = env("ANTHROPIC_API_KEY", "CLAUDE_API_KEY");
const ALLOWED_EMAIL = env("ALLOWED_EMAIL").toLowerCase();
// FAMILY_EMAILS（家族に使ってもらうアプリ共通、カンマ区切り）も許可する
const ALLOWED = new Set([ALLOWED_EMAIL, ...env("FAMILY_EMAILS").toLowerCase().split(/[,\s]+/)].filter(Boolean));
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const admin = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });
const APP = "contract-check";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } });
class HttpError extends Error { constructor(public status: number, message: string) { super(message); } }

// ── 共通設定 ──
let settingsCache: { at: number; map: Record<string, unknown> } | null = null;
async function setting(key: string, fallback: string): Promise<string> {
  if (!settingsCache || Date.now() - settingsCache.at > 60_000) {
    const map: Record<string, unknown> = {};
    const { data } = await admin.from("app_settings").select("app,key,value").in("app", ["global", APP]);
    for (const r of data ?? []) map[r.app === "global" ? `global.${r.key}` : r.key] = r.value;
    settingsCache = { at: Date.now(), map };
  }
  const v = settingsCache.map[key];
  return typeof v === "string" && v.trim() ? v.trim() : fallback;
}

// ── ログイン確認 ──
async function whoami(req: Request): Promise<string> {
  if (!ALLOWED_EMAIL) throw new HttpError(500, "ALLOWED_EMAIL が設定されていません");
  const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!jwt) throw new HttpError(401, "ログインしてください");
  const { data, error } = await admin.auth.getUser(jwt);
  if (error || !data?.user) throw new HttpError(401, "ログインの期限が切れました。もう一度ログインしてください");
  if (!ALLOWED.has((data.user.email ?? "").toLowerCase())) throw new HttpError(403, "このアカウントでは使えません");
  return data.user.id;
}

// ── Claude ──
// deno-lint-ignore no-explicit-any
async function claude(model: string, content: any[], tool: any, system: string, maxTokens: number) {
  if (!ANTHROPIC_API_KEY) throw new HttpError(500, "ANTHROPIC_API_KEY が設定されていません");
  // 「この入れ物に必ず記入して」という指定（tool_choice）に対応していないモデルでは、
  // 指定をやめて「入れ物を使ってください」とお願いする形に切り替える
  let forced = true;
  for (let i = 0; i < 4; i++) {
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({
        model, max_tokens: maxTokens,
        system: forced ? system : `${system}\n\n必ず ${tool.name} ツールを1回だけ呼び出して、結果を記録してください。ツール以外の文章は書かないでください。`,
        tools: [tool],
        tool_choice: forced ? { type: "tool", name: tool.name } : { type: "auto" },
        messages: [{ role: "user", content }],
      }),
    });
    if (r.ok) {
      const d = await r.json();
      // deno-lint-ignore no-explicit-any
      const t = (d.content ?? []).find((c: any) => c.type === "tool_use");
      if (t) return { input: t.input, stop: d.stop_reason as string };
      throw new HttpError(502, "AIの返事を読めませんでした");
    }
    const txt = await r.text();
    console.error("anthropic", model, r.status, txt.slice(0, 800));
    if (r.status === 400 && forced && /tool_choice/i.test(txt)) { forced = false; continue; }
    if (r.status === 429 || r.status >= 500) { await new Promise((s) => setTimeout(s, 1500 * 2 ** i)); continue; }
    throw new HttpError(502, `AIエラー (${r.status}): ${txt.slice(0, 300)}`);
  }
  throw new HttpError(502, "AIが混み合っています。少し待ってもう一度お試しください");
}

// ── 書類の種類ごとの「見落としやすい点」 ──
const DOC_TYPES: Record<string, string> = {
  insurance: "保険（生命・医療・がん・損害・火災・自動車など）",
  house: "住宅の建築請負契約・工事契約・不動産売買",
  loan: "ローン・金銭消費貸借",
  rent: "賃貸借契約",
  telecom: "スマホ・ネット回線・サブスク・会員契約",
  job: "雇用・業務委託",
  other: "その他の契約",
};
const CHECKLIST = `書類の種類ごとに、特に見落としやすい点：
【保険】支払われない場合（免責事由・対象外の病気やケガ）、待ち期間・免責期間（がん保険の90日など）、告知義務と違反時の扱い、更新型で保険料が上がるか（何歳でいくらか）、払込期間と保障期間のずれ、解約返戻金（少ない・ない時期）、入院日数・手術の対象の条件、先進医療・特約の上限、特約の重複、保険金の受取人、契約の失効・復活。
【建築請負・不動産】請負代金に含まれないもの（地盤改良・外構・給排水引込・照明カーテン・設計変更など別途工事）、追加変更工事の金額の決め方、支払い時期（着工金・中間金の割合が大きすぎないか）、工期と遅延した場合の違約金（業者側の責任があるか）、注文者側からの解約時の損害賠償・違約金、ローン特約（融資が通らなかったときに白紙解約できるか、期限）、契約不適合責任（瑕疵担保）の期間と範囲、引渡し前の滅失の負担、保証・アフターサービスの条件（有料点検が条件になっていないか）、天災・資材高騰時の代金変更条項、完成保証の有無。
【ローン】変動金利の見直しルール（5年ルール・125%ルールの有無）、固定期間終了後の金利、繰上返済・借換えの手数料、団体信用生命保険の範囲、保証料、期限の利益喪失の条件。
【賃貸】更新料・更新事務手数料、短期解約違約金、解約予告期間、原状回復の特約（クリーニング・クロス張替えなどを借主負担にしていないか）、敷金の償却・敷引き、保証会社の費用、禁止事項。
【スマホ・サブスク】自動更新、最低利用期間と解約金、無料期間・割引期間が終わったあとの料金、端末代の残債、オプションの自動加入、解約方法（電話のみ・店頭のみなど）。
【雇用・業務委託】試用期間、固定残業代、競業避止、損害賠償・違約金、契約解除の条件、報酬の支払い時期。`;

const ANALYZE_TOOL = {
  name: "save_check",
  description: "書類を読んだ結果を記録する",
  input_schema: {
    type: "object",
    properties: {
      readable: { type: "boolean", description: "契約書・約款・保険証券・重要事項説明書・見積書などの書類として読めたら true" },
      title: { type: "string", description: "一覧で見分けられる短い名前（例：○○生命 医療保険 申込書、△△ホーム 工事請負契約書）。個人名は入れない" },
      doc_type: { type: "string", enum: Object.keys(DOC_TYPES) },
      summary: { type: "string", description: "どんな契約か、全体として気をつける点は何かを2〜4文で" },
      key_points: {
        type: "array",
        description: "契約の要点。契約期間・金額（保険料・代金・月額）・支払い方法・更新・解約・保障内容・保証・引渡し などを、書類に書かれている数字のまま",
        items: {
          type: "object",
          properties: {
            label: { type: "string", description: "項目名（例：保険料、契約期間、解約）" },
            value: { type: "string", description: "内容。数字・期間・条件をそのまま。短く" },
            where: { type: "string", description: "書いてある場所（第○条、○ページ目、裏面 など）。わからなければ空" },
          },
          required: ["label", "value"],
        },
      },
      risks: {
        type: "array",
        description: "損になりそうな条件・注意が必要な条件。重要なものから順に。書類に書いてあることに基づくものだけ",
        items: {
          type: "object",
          properties: {
            level: { type: "string", enum: ["high", "mid", "low"], description: "high=大きな金額の損や取り返しのつかない不利につながりうる／mid=条件次第で損する・確認が必要／low=知っておくとよい" },
            title: { type: "string", description: "一言で（例：注文者都合の解約は工事代金の20%を支払う）" },
            detail: { type: "string", description: "どういう場合に、どう損をするのか。具体的な金額や期間があれば入れる。2〜3文" },
            where: { type: "string", description: "書いてある場所（第○条・○ページ目など）" },
            quote: { type: "string", description: "根拠になる原文の抜粋（60字以内）。個人情報は伏せる" },
            action: { type: "string", description: "どうするとよいか（担当者に確認する、書面に追記してもらう、など）。1文" },
          },
          required: ["level", "title", "detail"],
        },
      },
      missing: {
        type: "array", items: { type: "string" },
        description: "書類には書いていない・写っていないが、この種類の契約なら確認すべきこと（例：約款の免責事由のページが写っていない）",
      },
      questions: {
        type: "array", items: { type: "string" },
        description: "担当者にそのまま聞ける質問（3〜8個）。丁寧語で",
      },
      unreadable: { type: "string", description: "読み取れなかった・ぼやけていた部分があれば短く。なければ空" },
      doc_text: {
        type: "string",
        description: "書類の文字を書き起こしたもの（あとで質問に答えるのに使う）。条項・金額・条件・特約を中心に、最大6000字程度。定型のあいさつや記入欄の説明は省いてよい。ただし氏名・住所・電話番号・メールアドレス・生年月日・証券番号・契約番号・口座番号・カード番号などの個人を特定する情報は必ず「●●」に置き換える。会社名・商品名・担当店はそのままでよい",
      },
    },
    required: ["readable", "title", "doc_type", "summary", "key_points", "risks", "questions", "doc_text"],
  },
};

const SYSTEM = `あなたは、契約書・保険の書類を読んで、一般の人が「損をしないため」の見落とし防止を手伝うアシスタントです。
- 書類に書いてあることだけを根拠にし、書いていないことを書いてあるかのように言わない。推測するときは「〜の可能性」と書く。
- 数字（金額・%・日数・年齢・期間）は書類のとおりに正確に写す。
- 専門用語にはかんたんな言い換えを添え、スマホで読みやすく短く書く。
- 法律の判断や「契約すべき／すべきでない」の結論は出さない。代わりに、確認すべき点と聞き方を示す。
- 一般的によくある普通の条件まで大げさに「high」にしない。本当に大きな損になりうるものだけを high にする。
- 出力はすべて日本語。

${CHECKLIST}`;

const ASK_TOOL = {
  name: "answer",
  description: "質問に答える",
  input_schema: {
    type: "object",
    properties: {
      answer: { type: "string", description: "日本語の答え。根拠にした条項（第○条・○ページなど）を示す。書類に書かれていなければ、書かれていないとはっきり言い、確認方法を伝える" },
    },
    required: ["answer"],
  },
};

// deno-lint-ignore no-explicit-any
function cleanResult(r: any) {
  const arr = (x: unknown) => (Array.isArray(x) ? x : []);
  const s = (x: unknown, n = 2000) => String(x ?? "").slice(0, n);
  const lv = (x: unknown) => (x === "high" || x === "mid" || x === "low" ? x : "mid");
  const order = { high: 0, mid: 1, low: 2 } as const;
  return {
    summary: s(r.summary, 1500),
    // deno-lint-ignore no-explicit-any
    key_points: arr(r.key_points).slice(0, 40).map((k: any) => ({ label: s(k.label, 60), value: s(k.value, 500), where: s(k.where, 80) })),
    // deno-lint-ignore no-explicit-any
    risks: arr(r.risks).slice(0, 30).map((k: any) => ({
      level: lv(k.level), title: s(k.title, 200), detail: s(k.detail, 1000), where: s(k.where, 80), quote: s(k.quote, 200), action: s(k.action, 400),
    })).sort((a: { level: "high" | "mid" | "low" }, b: { level: "high" | "mid" | "low" }) => order[a.level] - order[b.level]),
    missing: arr(r.missing).slice(0, 15).map((x) => s(x, 300)),
    questions: arr(r.questions).slice(0, 12).map((x) => s(x, 300)),
    unreadable: s(r.unreadable, 500),
  };
}

// ── 書類を読む ──
// deno-lint-ignore no-explicit-any
async function analyze(uid: string, body: any) {
  const images: string[] = (Array.isArray(body.images) ? body.images : []).filter((x: unknown) => typeof x === "string" && x.length > 100);
  // PDFは複数可（pdfs: [{ name, data }]）。古い画面からの pdf: "..." 1つにも対応
  // deno-lint-ignore no-explicit-any
  const pdfs: { name: string; data: string }[] = (Array.isArray(body.pdfs) ? body.pdfs : [])
    // deno-lint-ignore no-explicit-any
    .map((x: any) => ({ name: String(x?.name ?? "").slice(0, 120), data: String(x?.data ?? "") }))
    .filter((x: { data: string }) => x.data.length > 100);
  if (typeof body.pdf === "string" && body.pdf.length > 100) pdfs.push({ name: "", data: body.pdf });
  if (!images.length && !pdfs.length) throw new HttpError(400, "書類の写真がありません");
  if (images.length > 20) throw new HttpError(400, "写真は20枚までです");
  if (pdfs.length > 10) throw new HttpError(400, "PDFは10個までです");
  const total = images.reduce((n, x) => n + x.length, 0) + pdfs.reduce((n, x) => n + x.data.length, 0);
  if (total > 15_000_000) throw new HttpError(413, "ファイルが大きすぎます。PDFや写真を減らしてください");
  const docType = typeof body.doc_type === "string" && DOC_TYPES[body.doc_type] ? body.doc_type : "";
  const concern = String(body.concern ?? "").trim().slice(0, 500);

  // deno-lint-ignore no-explicit-any
  const content: any[] = [];
  pdfs.forEach((p, i) => {
    content.push({ type: "text", text: `【PDF ${i + 1}${p.name ? `：${p.name}` : ""}】` });
    content.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: p.data } });
  });
  images.forEach((data, i) => {
    content.push({ type: "text", text: `【${i + 1}枚目】` });
    content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data } });
  });
  content.push({
    type: "text",
    text: [
      `${[pdfs.length ? `${pdfs.length}個のPDF` : "", images.length ? `${images.length}枚の写真` : ""].filter(Boolean).join("と")}は、1つの契約に関する書類です（契約書・約款・見積書などが分かれていることがあります）。すべてを合わせて読み、save_check に記録してください。`,
      pdfs.length > 1 || (pdfs.length && images.length) ? "書類どうしで内容が食い違っている（金額・日付・条件が違う）ところがあれば、risks に入れてください。" : "",
      docType ? `書類の種類（利用者の選択）：${DOC_TYPES[docType]}` : "書類の種類は、内容から判断してください。",
      concern ? `利用者が特に気にしていること：${concern}\n→ これには key_points か risks の中で必ず触れてください。` : "",
      "場所（where）は、条項番号がなければ「PDF 2の3ページ目」「○枚目」のように書いてください。",
    ].filter(Boolean).join("\n"),
  });

  const model = await setting("analyze_model", "claude-sonnet-5-5");
  const { input, stop } = await claude(model, content, ANALYZE_TOOL, SYSTEM, 9000);
  if (input.readable === false) throw new HttpError(422, "書類として読み取れませんでした。明るい場所で、1ページずつ真上から撮ってみてください");

  const result = cleanResult(input);
  if (stop === "max_tokens") result.unreadable = [result.unreadable, "書類が長いため、結果の一部が途中までになっています。ページを分けてチェックすると確実です"].filter(Boolean).join(" / ");
  const row = {
    user_id: uid,
    title: String(input.title ?? "").slice(0, 120) || "（無題の書類）",
    doc_type: DOC_TYPES[input.doc_type] ? input.doc_type : docType || "other",
    pages: pdfs.length ? null : images.length,
    concern: concern || null,
    result,
    doc_text: String(input.doc_text ?? "").slice(0, 60000) || null,
    model,
  };
  const { data, error } = await admin.from("cc_checks").insert(row).select("id").single();
  if (error) throw new HttpError(500, error.message);
  return { id: data.id };
}

// ── 追加の質問 ──
async function ask(uid: string, id: string, q: string) {
  q = q.trim().slice(0, 1000);
  if (!q) throw new HttpError(400, "質問を入れてください");
  const { data: it } = await admin.from("cc_checks").select("*").eq("id", id).eq("user_id", uid).maybeSingle();
  if (!it) throw new HttpError(404, "見つかりません");
  const chat = Array.isArray(it.chat) ? it.chat : [];
  const history = chat.slice(-8).map((m: { role: string; text: string }) => `${m.role === "user" ? "利用者" : "あなた"}：${m.text}`).join("\n");
  const ctx = [
    `書類：${it.title}（${DOC_TYPES[it.doc_type] ?? "契約"}）`,
    `チェック結果：${JSON.stringify(it.result).slice(0, 12000)}`,
    `書類の書き起こし（個人情報は●●で伏せてあります）：\n${(it.doc_text ?? "").slice(0, 50000)}`,
    history ? `これまでのやりとり：\n${history}` : "",
    `質問：${q}`,
  ].filter(Boolean).join("\n\n");
  const model = await setting("ask_model", "claude-sonnet-5-5");
  const { input } = await claude(model, [{ type: "text", text: ctx }], ASK_TOOL, SYSTEM, 2000);
  const answer = String(input.answer ?? "").trim() || "うまく答えられませんでした。聞き方を変えてみてください。";
  const now = new Date().toISOString();
  const next = [...chat, { role: "user", text: q, at: now }, { role: "ai", text: answer, at: now }].slice(-40);
  await admin.from("cc_checks").update({ chat: next, updated_at: now }).eq("id", id);
  return { answer, chat: next };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  try {
    // deno-lint-ignore no-explicit-any
    const body: any = await req.json().catch(() => ({}));
    const uid = await whoami(req);
    switch (body.action) {
      case "analyze": return json(await analyze(uid, body));
      case "ask": return json(await ask(uid, String(body.id ?? ""), String(body.q ?? "")));
      default: return json({ error: "unknown action" }, 400);
    }
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    console.error(e);
    return json({ error: e instanceof Error ? e.message : String(e) }, status);
  }
});
