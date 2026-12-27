/* ============================================================
 * app.js — 新入生説明会 匿名質問ボード
 *
 * 3ページ共通のスクリプト。<body data-page="..."> を見て処理を切り替える。
 *   submit : index.html  学生用 投稿ページ
 *   screen : screen.html プロジェクター表示
 *   admin  : admin.html  スタッフ用ダッシュボード
 *
 * データ構造（Firestore）
 *   questions/{自動ID}
 *     text      : string   質問本文（200文字以内）
 *     category  : string   "course" | "club" | "life" | "other" | ""（未選択）
 *     dept      : string   学部・学科（30文字以内・任意。選ばないときは ""）
 *     status    : string   "pending" | "displayed" | "answered" | "hidden"
 *     likes     : number   いいね数
 *     pinned    : boolean  スクリーン上部に強調表示するか（ピン）
 *     createdAt : timestamp サーバー時刻
 *   settings/global
 *     mode      : "auto"（自動表示）| "approval"（承認制）
 *
 * 匿名性：IP・端末ID・アカウントは一切保存しない。
 *   端末側の localStorage に「いいね済みの質問ID」「自分が送った質問ID」「学部・学科」を置く
 *   （学部・学科だけは、本人が選んだ場合に質問と一緒に送られる）。
 * ============================================================ */

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  initializeFirestore, memoryLocalCache, memoryLruGarbageCollector,
  collection, doc, setDoc, updateDoc, writeBatch,
  onSnapshot, query, where, orderBy, limit, serverTimestamp, increment,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

/* ------------------------------------------------------------
 * ▼▼▼ ここに Firebase の設定を貼り付ける ▼▼▼
 * Firebase コンソール → ⚙ プロジェクトの設定 → 全般 → マイアプリ（ウェブ）
 * →「SDK の設定と構成」の firebaseConfig をそのままコピーして置き換える。
 * ------------------------------------------------------------ */
const firebaseConfig = {
  apiKey: "AIzaSyCHcv4UmlCx3HvgeiPb8qrvRr-dQI10BHM",
  authDomain: "shinkan-qa-2027.firebaseapp.com",
  projectId: "shinkan-qa-2027",
  storageBucket: "shinkan-qa-2027.firebasestorage.app",
  messagingSenderId: "985922955567",
  appId: "1:985922955567:web:d1a1032af5f2e3498219da",
  // measurementId（Google アナリティクス）は匿名性を保つため使わない
};
/* ▲▲▲ ここまで ▲▲▲ */

/* ▼ スタッフ用ダッシュボード（admin.html）のパスコード。本番前に必ず変更する。 */
const ADMIN_PASSCODE = "1234";

/* ▼ 学部・学科の選択肢（2027年度 一般選抜要項の募集学科）。
 *   "学部名": ["学科名", ...]　学科がない学部は [] にする。
 *   「学部名 学科名」で30文字以内（firestore.rules と揃える）。 */
const DEPARTMENTS = {
  "理学部第一部": ["数学科", "物理学科", "化学科", "応用数学科", "応用化学科", "科学コミュニケーション学科"],
  "工学部": ["建築学科", "工業化学科", "電気工学科", "情報工学科", "機械工学科"],
  "薬学部": ["薬学科", "生命創薬科学科"],
  "創域理工学部": ["数理科学科", "先端物理学科", "生命生物科学科", "建築学科", "先端化学科", "電気電子情報工学科", "機械航空宇宙工学科", "社会基盤工学科"],
  "創域情報学部": ["情報理工学科"],
  "先進工学部": ["電子システム工学科", "マテリアル創成工学科", "生命システム工学科", "物理工学科", "機能デザイン工学科"],
  "経営学部": ["経営学科", "ビジネスエコノミクス学科", "国際デザイン経営学科"],
  "理学部第二部": ["数学科", "物理学科", "化学科"],
};

/* QRコードに埋め込む投稿ページのURL。
 * 空のままなら screen.html と同じ場所にある index.html を自動で使う。 */
const SUBMIT_URL = "";

const MAX_LEN = 200;              // 文字数上限（firestore.rules と揃える）
const SUBMIT_TIMEOUT_MS = 10_000; // この時間内にサーバー応答がなければ失敗扱い→再送を促す
const CHAT_LIMIT = 30;            // 投稿ページのチャットに表示する件数（多いほど読み取りが増える）
const PAUSE_WHEN_HIDDEN_MS = 30_000; // 画面を閉じてからこの時間が経ったら受信を止める

const CATEGORIES = { course: "履修登録", club: "サークル", life: "バイト・生活", other: "その他" };
const STATUS_LABELS = { pending: "承認待ち", displayed: "表示中", answered: "回答済", hidden: "非表示" };

/* ---------- Firebase 初期化 ---------- */
const app = initializeApp(firebaseConfig);
// LRU キャッシュ：受信を止めても手元のデータを残しておき、再開時は変わった分だけ受け取る
const db = initializeFirestore(app, {
  localCache: memoryLocalCache({ garbageCollector: memoryLruGarbageCollector() }),
});
const questionsCol = collection(db, "questions");
const settingsRef = doc(db, "settings", "global");

/* ---------- 共通ヘルパー ---------- */
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

// 絵文字なども1文字として数える（Firestore ルールの size() と同じ数え方）
const charLength = (s) => Array.from(s).length;

// 要素を作る。本文は必ず textContent で入れる（HTML として解釈させない＝XSS対策）
function el(tag, className, text) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text != null) e.textContent = text;
  return e;
}

// Firestore ドキュメント → 画面用オブジェクト。
// 送信直後は createdAt がまだ null なので "estimate"（推定時刻）で補う。
function readQuestion(snap) {
  const d = snap.data({ serverTimestamps: "estimate" });
  return {
    id: snap.id,
    text: d.text ?? "",
    category: d.category ?? "",
    dept: d.dept ?? "",
    status: d.status ?? "pending",
    likes: d.likes ?? 0,
    pinned: !!d.pinned,
    createdAt: d.createdAt?.toMillis?.() ?? Date.now(),
  };
}

const formatTime = (ms) =>
  new Date(ms).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });

// Promise に制限時間をつける。時間切れなら code: "timeout" のエラーで reject。
function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("timeout"), { code: "timeout" })), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// 設定し忘れ防止：firebaseConfig がサンプル値のままなら画面上部に警告を出す
if (firebaseConfig.apiKey.startsWith("YOUR_")) {
  document.body.prepend(el("div", "config-warning", "app.js の firebaseConfig が未設定です"));
}

/* ---------- ページ振り分け ---------- */
const page = document.body.dataset.page;
if (page === "submit") initSubmit();
if (page === "screen") initScreen();
if (page === "admin") initAdmin();

/* ============================================================
 * 投稿ページ（index.html）— チャット形式
 *
 * 読み取り回数を抑える工夫（Firestore は「受け取ったドキュメント数」で課金される）
 *   1. 表示するのは直近 CHAT_LIMIT 件だけ（古い質問の更新は受け取らない）
 *   2. 画面を閉じた・別アプリに切り替えた状態が続いたら受信を止める
 *      （戻ってきたときは、変わった分だけを受け取る）
 *   3. モード設定（自動表示／承認制）は購読しない。
 *      まず「表示中」で送り、ルールで断られたら「承認待ち」で送り直す。
 * ============================================================ */
function initSubmit() {
  const form = $("#composer");
  const textarea = $("#q-text");
  const counter = $("#char-count");
  const btn = $("#submit-btn");
  const msg = $("#form-msg");
  const chips = $$('input[name="category"]');
  const timeline = $("#timeline");
  const chatList = $("#chat-list");
  const newPill = $("#new-pill");

  // 端末内だけに保存（サーバーには送らない）
  const loadSet = (key) => new Set(JSON.parse(localStorage.getItem(key) || "[]"));
  const saveSet = (key, set) => localStorage.setItem(key, JSON.stringify([...set].slice(-300)));
  const liked = loadSet("qa_liked"); // いいね済みの質問ID
  const mine = loadSet("qa_mine");   // 自分が送った質問ID（吹き出しを右側に出すため）

  /* --- 学部・学科：最初に開いたときに聞く（任意）。端末に保存し、次からは聞かない ---
   * 上のタブで学部を選び、下の学科を押すと決定。 */
  const deptDialog = $("#dept-dialog");
  const deptName = (faculty, d) => (d ? `${faculty} ${d}` : faculty);
  const deptsOf = (faculty) => (DEPARTMENTS[faculty].length ? DEPARTMENTS[faculty] : [""]); // 学科なし＝学部だけ
  const facultyOf = (name) => Object.keys(DEPARTMENTS)
    .find((f) => deptsOf(f).some((d) => deptName(f, d) === name));

  let dept = localStorage.getItem("qa_dept"); // null = まだ聞いていない / "" = 選ばない
  if (dept && !facultyOf(dept)) dept = null;  // 選択肢にないものが残っていたら選び直してもらう

  function setDept(value) {
    dept = value;
    localStorage.setItem("qa_dept", dept);
    $("#dept-edit").textContent = dept || "学部・学科";
  }
  function choice(label, on, onClick) {
    const b = el("button", on ? "is-on" : "", label);
    b.type = "button";
    b.setAttribute("aria-pressed", String(on));
    b.addEventListener("click", onClick);
    return b;
  }
  function showFaculty(faculty) {
    const tabs = $("#faculty-tabs");
    if (!tabs.children.length) {
      tabs.append(...Object.keys(DEPARTMENTS).map((f) => choice(f, false, () => showFaculty(f))));
    }
    [...tabs.children].forEach((b) => {
      const on = b.textContent === faculty;
      b.classList.toggle("is-on", on);
      b.setAttribute("aria-pressed", String(on));
    });
    $("#dept-list").replaceChildren(...deptsOf(faculty).map((d) => {
      const name = deptName(faculty, d);
      return choice(d || faculty, name === dept, () => { setDept(name); deptDialog.close(); });
    }));
  }
  function askDept() {
    showFaculty(facultyOf(dept) ?? Object.keys(DEPARTMENTS)[0]);
    deptDialog.showModal();
  }
  $("#dept-edit").addEventListener("click", askDept);
  $("#dept-skip").addEventListener("click", () => { setDept(""); deptDialog.close(); });
  // Esc や「戻る」で閉じたとき：初回なら「選ばない」、2回目以降は変更なし
  deptDialog.addEventListener("close", () => { if (dept === null) setDept(""); });
  if (dept === null) askDept();
  else setDept(dept);

  /* --- カテゴリ：1つだけ選べる・もう一度押すと解除 --- */
  chips.forEach((c) => c.addEventListener("change", () => {
    if (c.checked) chips.forEach((o) => { if (o !== c) o.checked = false; });
  }));

  /* --- 入力欄 ---
   * pendingId: 送信に失敗したときのドキュメントID。再送でも同じIDを使うことで、
   *   「実はサーバーに届いていた」場合に二重投稿にならないようにする。
   *   （同じIDへの2回目の書き込みは「更新」扱いになりルールで拒否される＝届いていた証拠） */
  let pendingId = null;
  let sending = false; // 送信中は二重送信できないようにする（送信後の待ち時間はなし）

  function showMsg(text, type = "info") {
    msg.hidden = !text;
    msg.textContent = text;
    msg.className = `form-msg is-${type}`;
  }

  function refresh() {
    const len = charLength(textarea.value.trim());
    counter.textContent = len;
    counter.parentElement.hidden = len < MAX_LEN - 50; // 残り50文字を切ったら文字数を表示
    counter.parentElement.classList.toggle("is-over", len > MAX_LEN);

    btn.classList.toggle("is-loading", sending);
    btn.disabled = sending || len === 0 || len > MAX_LEN;
    btn.textContent = sending ? "" : pendingId ? "再送信" : "送信";
  }

  // 入力に合わせて入力欄の高さを伸ばす（最大は CSS の max-height）
  function autoGrow() {
    textarea.style.height = "auto";
    textarea.style.height = `${textarea.scrollHeight}px`;
  }

  textarea.addEventListener("input", () => { autoGrow(); refresh(); });
  // パソコンでは ⌘ / Ctrl + Enter でも送信できる
  textarea.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); form.requestSubmit(); }
  });
  refresh();

  // Firestore に1件書き込む（制限時間つき）
  function sendQuestion(id, text, category, status) {
    return withTimeout(setDoc(doc(questionsCol, id), {
      text,
      category,
      dept: dept ?? "",
      status,
      likes: 0,
      pinned: false,
      createdAt: serverTimestamp(),
    }), SUBMIT_TIMEOUT_MS);
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (sending) return;

    // 入力チェック（空白だけ・文字数オーバーは送らない）
    const text = textarea.value.trim();
    const len = charLength(text);
    if (len === 0) return showMsg("質問内容を入力してください。", "error");
    if (len > MAX_LEN) return showMsg(`${MAX_LEN}文字以内で入力してください。`, "error");
    if (!navigator.onLine) {
      return showMsg("インターネットに接続されていません。入力内容は残っているので、電波の良い場所で送信してください。", "error");
    }

    const category = chips.find((c) => c.checked)?.value ?? "";
    const isRetry = pendingId !== null;
    pendingId ??= doc(questionsCol).id; // 端末側でIDを先に決める
    const id = pendingId;
    mine.add(id); // 送信中の吹き出しも最初から右側に出す
    saveSet("qa_mine", mine);

    sending = true;
    showMsg("");
    refresh();

    let shownNow = true;
    try {
      try {
        await sendQuestion(id, text, category, "displayed");
      } catch (err) {
        if (err.code !== "permission-denied") throw err;
        // 承認モード中 → 「承認待ち」として送り直す
        try {
          await sendQuestion(id, text, category, "pending");
          shownNow = false;
        } catch (err2) {
          // 再送で両方断られた＝前回タイムアウトした送信が実際には届いていた
          if (!(err2.code === "permission-denied" && isRetry)) throw err2;
        }
      }
      // 成功
      textarea.value = "";
      chips.forEach((c) => { c.checked = false; });
      pendingId = null;
      autoGrow();
      showMsg(shownNow ? "" : "送信しました。スタッフが確認したあと表示されます。", "success");
      scrollToBottom();
    } catch (err) {
      console.error("submit:", err);
      showMsg(err.code === "timeout"
        ? "通信が不安定で送信を確認できませんでした。入力内容は残っています。「再送信」を押してください。"
        : "送信に失敗しました。入力内容は残っています。「再送信」を押してください。", "error");
    } finally {
      sending = false;
      refresh();
    }
  });

  /* --- タイムライン --- */
  const isNearBottom = () => timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 120;
  function scrollToBottom() {
    timeline.scrollTop = timeline.scrollHeight;
    newPill.hidden = true;
  }
  timeline.addEventListener("scroll", () => { if (isNearBottom()) newPill.hidden = true; });
  newPill.addEventListener("click", scrollToBottom);

  let items = [];
  let firstLoad = true;

  function onChat(snap) {
    $("#conn").hidden = !snap.metadata.fromCache;
    const wasNearBottom = isNearBottom();
    const prevIds = new Set(items.map((q) => q.id));
    // 新しい順に CHAT_LIMIT 件取ってきているので、反転して古い順（下が最新）に並べる
    items = snap.docs
      .map((d) => ({ ...readQuestion(d), sending: d.metadata.hasPendingWrites }))
      .reverse();
    renderChat();

    const added = items.filter((q) => !prevIds.has(q.id));
    if (firstLoad || wasNearBottom || added.some((q) => mine.has(q.id))) scrollToBottom();
    else if (added.length) newPill.hidden = false; // 上を読んでいる人は勝手にスクロールさせない
    firstLoad = false;
  }

  function renderChat() {
    $("#chat-empty").hidden = items.length > 0;
    chatList.replaceChildren(...items.map((q) => {
      const isMine = mine.has(q.id);
      const li = el("li", "msg"
        + (isMine ? " is-mine" : "")
        + (q.sending ? " is-sending" : "")
        + (q.status === "answered" ? " is-answered" : ""));

      const bubble = el("div", "bubble");
      if (CATEGORIES[q.category]) bubble.append(el("span", `cat-tag c-${q.category}`, CATEGORIES[q.category]));
      if (q.dept) bubble.append(el("span", "dept", q.dept));
      bubble.append(el("p", "text", q.text));

      const foot = el("div", "msg-foot");
      foot.append(el("span", "time", q.sending ? "送信中…" : formatTime(q.createdAt)));
      if (q.status === "answered") foot.append(el("span", "answered-badge", "✓ 回答済み"));
      if (q.status === "displayed" && !q.sending) {
        const isLiked = liked.has(q.id);
        const likeBtn = el("button", "like-btn" + (isLiked ? " is-liked" : ""), `👍 ${q.likes}`);
        likeBtn.type = "button";
        likeBtn.disabled = isLiked;
        likeBtn.setAttribute("aria-label", `自分も聞きたい（現在 ${q.likes}）`);
        likeBtn.addEventListener("click", () => like(q, likeBtn));
        foot.append(likeBtn);
      } else if (q.likes > 0) {
        foot.append(el("span", "", `👍 ${q.likes}`));
      }

      li.append(bubble, foot);
      return li;
    }));
  }

  // いいねは1端末1回（localStorage で記録）。サーバー側は「+1 だけ」をルールで許可。
  async function like(q, likeBtn) {
    if (liked.has(q.id)) return;
    liked.add(q.id);
    saveSet("qa_liked", liked);
    likeBtn.disabled = true;
    likeBtn.classList.add("is-liked");
    try {
      await updateDoc(doc(questionsCol, q.id), { likes: increment(1) });
    } catch (err) {
      console.error("like:", err); // 例：その間に回答済みになった
      liked.delete(q.id);
      saveSet("qa_liked", liked);
      renderChat();
    }
  }

  /* --- いま回答中（ピン留め）のバナー --- */
  function onPinned(snap) {
    const d = snap.docs[0];
    $("#pinned-banner").hidden = !d;
    if (d) $("#pinned-text").textContent = d.data().text ?? "";
  }

  /* --- 受信の開始・停止 --- */
  // 表示中＋回答済みの質問を、新しい順に CHAT_LIMIT 件（firestore.indexes.json の複合インデックスを使う）
  const chatQuery = query(questionsCol,
    where("status", "in", ["displayed", "answered"]),
    orderBy("createdAt", "desc"),
    limit(CHAT_LIMIT));
  const pinnedQuery = query(questionsCol,
    where("status", "==", "displayed"), where("pinned", "==", true), limit(1));

  let unsubs = [];
  function subscribe() {
    if (unsubs.length) return;
    unsubs = [
      // includeMetadataChanges：「送信中」→「送信済み」の切り替わりを受け取る（課金はされない）
      onSnapshot(chatQuery, { includeMetadataChanges: true }, onChat,
        (err) => { console.error("chat:", err); $("#conn").hidden = false; }),
      onSnapshot(pinnedQuery, onPinned, (err) => console.error("pinned:", err)),
    ];
  }
  function unsubscribe() {
    unsubs.forEach((u) => u());
    unsubs = [];
  }

  let pauseTimer = null;
  document.addEventListener("visibilitychange", () => {
    clearTimeout(pauseTimer);
    if (document.hidden) pauseTimer = setTimeout(unsubscribe, PAUSE_WHEN_HIDDEN_MS);
    else subscribe();
  });
  subscribe();
}

/* ============================================================
 * プロジェクター表示（screen.html）
 * ============================================================ */
function initScreen() {
  /* --- QRコード --- */
  const url = SUBMIT_URL || new URL("index.html", location.href).href;
  const overlay = $("#qr-overlay");
  let largeMade = false;
  $("#qr-url").textContent = url;

  const makeQR = (target, size) => {
    if (!window.QRCode) { target.textContent = url; return; } // ライブラリ読み込み失敗時はURLを表示
    new QRCode(target, { text: url, width: size, height: size, correctLevel: QRCode.CorrectLevel.M });
  };
  makeQR($("#qr-small"), 256);

  function toggleQR(show = overlay.hidden) {
    if (show && !largeMade) { makeQR($("#qr-large"), 512); largeMade = true; }
    overlay.hidden = !show;
  }
  $("#qr-corner").addEventListener("click", () => toggleQR(true));
  overlay.addEventListener("click", () => toggleQR(false));
  addEventListener("keydown", (e) => {
    if (e.key === "q" || e.key === "Q") toggleQR();
    if (e.key === "Escape") toggleQR(false);
  });

  /* --- 質問一覧 ---
   * カードのDOMを質問IDごとに使い回す。新しく来た質問だけにアニメーション用の
   * is-new クラスを付ける（初回読み込み分はアニメーションしない）。 */
  const pinnedArea = $("#pinned-area");
  const board = $("#board");
  const nodes = new Map(); // id → カード要素
  let firstLoad = true;

  function buildCard(q) {
    const card = el("article", "screen-card");
    const body = el("div", "card-body");
    body.append(el("div", "card-tags"), el("p", "card-text"));
    card.append(body, el("div", "likes"));
    if (!firstLoad) {
      card.classList.add("is-new");
      card.addEventListener("animationend", () => card.classList.remove("is-new"), { once: true });
    }
    return card;
  }

  function updateCard(card, q) {
    card.classList.toggle("is-pinned", q.pinned);
    const tags = card.querySelector(".card-tags");
    tags.replaceChildren();
    if (q.pinned) tags.append(el("span", "badge-now", "回答中"));
    if (CATEGORIES[q.category]) tags.append(el("span", `cat-tag c-${q.category}`, CATEGORIES[q.category]));
    if (q.dept) tags.append(el("span", "dept", q.dept));
    card.querySelector(".card-text").textContent = q.text;
    card.querySelector(".likes").textContent = q.likes > 0 ? `👍 ${q.likes}` : "";
  }

  /* --- チャットのように流す（下が最新） ---
   * 新しい質問が来たら一番下へ送る。古い質問は上へ流れていく（マウスで上に戻して読める）。 */
  const isNearBottom = () => board.scrollHeight - board.scrollTop - board.clientHeight < 120;
  const scrollToBottom = (behavior) => board.scrollTo({ top: board.scrollHeight, behavior });
  addEventListener("resize", () => scrollToBottom("instant")); // 全画面への切り替えなど

  // includeMetadataChanges: 通信が切れてキャッシュ表示になったことも検知する
  onSnapshot(query(questionsCol, where("status", "==", "displayed")),
    { includeMetadataChanges: true },
    (snap) => {
      $("#conn").hidden = !snap.metadata.fromCache;

      const wasNearBottom = isNearBottom();
      const items = snap.docs.map(readQuestion).sort((a, b) => a.createdAt - b.createdAt); // 古い順
      const alive = new Set(items.map((q) => q.id));

      // 表示対象から外れたカードを削除
      for (const [id, node] of nodes) {
        if (!alive.has(id)) { node.remove(); nodes.delete(id); }
      }
      // 追加・更新しつつ、正しい順番・正しい場所に並べる（位置が変わらないカードは動かさない）
      const next = { pinned: 0, board: 0 };
      let hasNew = false;
      for (const q of items) {
        let card = nodes.get(q.id);
        if (!card) { card = buildCard(q); nodes.set(q.id, card); hasNew = true; }
        updateCard(card, q);
        const area = q.pinned ? pinnedArea : board;
        const at = area.children[next[q.pinned ? "pinned" : "board"]++] ?? null;
        if (at !== card) area.insertBefore(card, at);
      }

      pinnedArea.hidden = !items.some((q) => q.pinned);
      $("#screen-empty").hidden = items.length > 0;
      $("#screen-count").textContent = `${items.length}件`;
      if (firstLoad) scrollToBottom("instant");
      else if (hasNew || wasNearBottom) scrollToBottom("smooth");
      firstLoad = false;
    },
    (err) => { console.error("screen:", err); $("#conn").hidden = false; });
}

/* ============================================================
 * スタッフ用ダッシュボード（admin.html）
 * パスコードは ADMIN_PASSCODE と照合するだけの簡易ロック。
 * 一度入力すると、そのタブを閉じるまでログイン状態を保つ（sessionStorage）。
 * ============================================================ */
function initAdmin() {
  const list = $("#admin-list");
  const toggle = $("#mode-toggle");
  let unsubQuestions = null;
  let unsubSettings = null;
  let all = [];
  let filter = "all";

  /* --- ログイン状態で画面を切り替え --- */
  function setLoggedIn(on) {
    if (on) sessionStorage.setItem("qa_admin", "1");
    else sessionStorage.removeItem("qa_admin");
    $("#login-view").hidden = on;
    $("#dash-view").hidden = !on;
    if (on) {
      startListening();
    } else {
      unsubQuestions?.();
      unsubSettings?.();
      unsubQuestions = unsubSettings = null;
      all = [];
      list.replaceChildren(); // ログアウト後に質問を残さない
      $("#passcode").focus();
    }
  }
  setLoggedIn(sessionStorage.getItem("qa_admin") === "1");

  $("#login-form").addEventListener("submit", (e) => {
    e.preventDefault();
    if ($("#passcode").value === ADMIN_PASSCODE) {
      $("#passcode").value = "";
      $("#login-msg").textContent = "";
      setLoggedIn(true);
    } else {
      $("#login-msg").textContent = "パスコードが違います。";
    }
  });

  $("#logout-btn").addEventListener("click", () => setLoggedIn(false));

  /* --- リアルタイム購読（ログイン後のみ） --- */
  function startListening() {
    if (unsubQuestions) return;

    unsubSettings = onSnapshot(settingsRef, (s) => {
      const auto = !(s.exists() && s.data().mode === "approval"); // 標準は自動表示
      toggle.checked = auto;
      $("#mode-label").textContent = auto ? "自動表示モード" : "承認モード";
    }, (err) => console.error("settings:", err));

    unsubQuestions = onSnapshot(questionsCol, { includeMetadataChanges: true }, (snap) => {
      $("#admin-conn").hidden = !snap.metadata.fromCache;
      all = snap.docs.map(readQuestion).sort((a, b) => b.createdAt - a.createdAt);
      render();
    }, (err) => { console.error("admin:", err); $("#admin-conn").hidden = false; });
  }

  /* --- モード切り替え（ON = 自動表示 / OFF = 承認制） --- */
  toggle.addEventListener("change", async () => {
    const next = toggle.checked ? "auto" : "approval";
    try {
      await setDoc(settingsRef, { mode: next }, { merge: true });
    } catch (err) {
      console.error("mode:", err);
      toggle.checked = !toggle.checked;
      alert("モードの切り替えに失敗しました。通信状態を確認してください。");
    }
  });

  /* --- 絞り込みタブ --- */
  $$(".filter").forEach((b) => b.addEventListener("click", () => {
    filter = b.dataset.filter;
    $$(".filter").forEach((o) => o.classList.toggle("is-active", o === b));
    render();
  }));

  function render() {
    // 件数バッジ
    const counts = { all: all.length, pending: 0, displayed: 0, answered: 0, hidden: 0 };
    all.forEach((q) => { counts[q.status] = (counts[q.status] ?? 0) + 1; });
    $$("[data-count]").forEach((p) => { p.textContent = counts[p.dataset.count] ?? 0; });

    const items = filter === "all" ? all : all.filter((q) => q.status === filter);
    $("#admin-empty").hidden = items.length > 0;
    list.replaceChildren(...items.map(card));
  }

  function card(q) {
    const li = el("li", "admin-card" + (q.pinned ? " is-pinned" : ""));
    li.dataset.status = q.status;

    const meta = el("div", "meta");
    meta.append(el("span", `status-badge s-${q.status}`, STATUS_LABELS[q.status] ?? q.status));
    if (q.pinned) meta.append(el("span", "badge-now", "ピン中"));
    if (CATEGORIES[q.category]) meta.append(el("span", `cat-tag c-${q.category}`, CATEGORIES[q.category]));
    if (q.dept) meta.append(el("span", "dept", q.dept));
    meta.append(el("span", "", formatTime(q.createdAt)), el("span", "", `👍 ${q.likes}`));

    const actions = el("div", "actions");
    const button = (label, cls, action, disabled = false) => {
      const b = el("button", `act ${cls}`, label);
      b.type = "button";
      b.disabled = disabled;
      b.addEventListener("click", () => act(q, action));
      actions.append(b);
    };
    button("表示", "act-display", "display", q.status === "displayed");
    button(q.pinned ? "ピン解除" : "ピン", "act-pin" + (q.pinned ? " is-on" : ""), "pin");
    button("回答済", "act-answer", "answer", q.status === "answered");
    button("非表示", "act-hide", "hide", q.status === "hidden");

    li.append(meta, el("p", "text", q.text), actions);
    return li;
  }

  /* --- ワンタップ操作 ---
   * 画面は Firestore のローカル反映で即座に切り替わる。失敗したときだけ通知する。 */
  async function act(q, action) {
    const ref = doc(questionsCol, q.id);
    try {
      if (action === "pin") {
        // ピンは常に1件だけ：他のピンを外してから、この質問をピン（＋表示）にする
        const batch = writeBatch(db);
        all.filter((o) => o.pinned && o.id !== q.id)
          .forEach((o) => batch.update(doc(questionsCol, o.id), { pinned: false }));
        batch.update(ref, q.pinned ? { pinned: false } : { pinned: true, status: "displayed" });
        await batch.commit();
      } else if (action === "display") {
        await updateDoc(ref, { status: "displayed" });
      } else if (action === "answer") {
        await updateDoc(ref, { status: "answered", pinned: false });
      } else if (action === "hide") {
        await updateDoc(ref, { status: "hidden", pinned: false });
      }
    } catch (err) {
      console.error("action:", err);
      alert("操作に失敗しました。通信状態を確認してもう一度お試しください。");
    }
  }
}
