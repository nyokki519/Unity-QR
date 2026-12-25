import { createScanner } from "./scanner.js";

const root = document.querySelector("#app"),
  toast = document.querySelector("#toast"),
  modal = document.querySelector("#modal");
const state = {
  actor: null,
  events: [],
  archivedEvents: [],
  showPast: false,
  eventId: "",
  view: "dashboard",
  people: [],
  history: [],
  settings: null,
  search: "",
  status: "all",
  sort: "name",
};
const pending = new Map();
const hasPendingCheckin = () => [...pending.keys()].some(key=>key.startsWith('POSTcheckins'));
let scanner = null,
  toastTimer = null,
  refreshing = false,
  navigating = false,
  lastRefresh = 0,
  revision = 0;
const esc = (value) =>
  String(value ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const date = (value) =>
  value
    ? new Intl.DateTimeFormat("ja-JP", {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      }).format(new Date(value))
    : "—";
const visibleEvents = (events=state.events) => events.filter(e => state.showPast || !Number.isFinite(Date.parse(e.closesAt)) || Date.parse(e.closesAt) > Date.now());
const event = () => state.events.find((e) => e.id === state.eventId);
const admin = () => state.actor?.role === "Admin",
  write = () => state.actor?.role !== "Viewer";
const errors = {
  unauthorized: "ログインが必要です。",
  forbidden: "この操作の権限がありません。",
  too_many_attempts: "ログイン試行が多いため、15分後に再試行してください。",
  invalid_qr:
    "QRが正しくありません。このイベントの参加者QRを使用してください。",
  qr_expired: "QRの有効期限が切れています。再発行してください。",
  event_archived: "このイベントは中止・削除・統合済みです。",
  event_merged: "統合元は単独で復元できません。統合先を確認してください。",
  merge_date_mismatch: "同じ開催日のイベントを選んでください。",
  merge_has_attendance: "受付・取消履歴があるイベントは統合できません。履歴保護のため個別に管理してください。",
  merge_preview_changed: "確認後に申込や設定が変わりました。統合内容を再確認してください。",
  merge_registration_conflict: "同じ参加者の申込状態が異なります。参加取消を確認してください。",
  invalid_event_merge: "異なる統合先イベントを選んでください。",
  event_closed: "このイベントは受付時間外です。",
  capacity_reached: "定員に達しています。運営責任者に確認してください。",
  registration_cancelled: "参加登録がキャンセルされています。",
  participant_not_found: "このイベントに登録された参加者が見つかりません。",
  pass_disconnected:
    "Unity PASSは未接続です。通常の参加者受付を利用してください。",
  analytics_disconnected: "Analyticsは未接続です。設定済みの連携先が必要です。",
  analytics_operator_disconnected:
    "Analytics運営出席との接続設定がありません。",
  analytics_operator_failed:
    "Analytics運営出席に接続できません。設定を確認してください。",
  analytics_defaults_required: "取込イベントの会場・定員を入力してください。",
  invalid_line_event: "LINE申込期間を確認してください。",
  integration_failed: "連携先に接続できません。受付記録は保存されています。",
  invalid_snapshot: "取込ファイルの形式が正しくありません。",
  invalid_input: "入力内容を確認してください。",
  invalid_export_filter: "CSVの対象期間を確認してください。",
  invalid_export_type: "CSVの種類を確認してください.",
  invalid_event: "開催日時・受付時間・定員を確認してください。",
  reason_required: "変更理由を入力してください。",
  password_length: "パスワードは16〜128文字にしてください。",
  idempotency_conflict: "別の操作としてやり直してください。",
  undo_required: "先に受付を取り消してください。",
};
function notify(message, error = false) {
  clearTimeout(toastTimer);
  toast.textContent = message;
  toast.classList.toggle("error", error);
  toast.hidden = false;
  toastTimer = setTimeout(() => {
    toast.hidden = true;
  }, 10000);
}
async function api(path, body, method = body === undefined ? "GET" : "POST") {
  const identity = method + path + JSON.stringify(body);
  let id;
  if (method !== "GET") {
    id = pending.get(identity) || crypto.randomUUID();
    pending.set(identity, id);
  }
  let response;
  try {
    response = await fetch("/api/v2/" + path, {
      method,
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        ...(id ? { "Idempotency-Key": id } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
      cache: "no-store",
    });
  } catch {
    throw new Error(
      "通信できませんでした。記録は未確認です。同じ操作を再試行してください。",
    );
  }
  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error(
      "このURLには受付サーバーが接続されていません。運営用サーバーのURLを確認してください。",
    );
  }
  if (!response.ok) {
    // Definitive rejection did not commit this operation. Transport/5xx errors
    // keep the key because their outcome may still be unknown.
    if (response.status >= 400 && response.status < 500) pending.delete(identity);
    if (response.status === 401 && path !== "login") {
      loggedOut();
    }
    const e = new Error(
      errors[data.error] ||
        "操作を完了できませんでした。入力内容や接続を確認してください。",
    );
    e.code = data.error;
    throw e;
  }
  pending.delete(identity);
  return data;
}
function destroyScanner() {
  scanner?.destroy();
  scanner = null;
}
function loggedOut() {
  revision++;
  navigating = false;
  destroyScanner();
  Object.assign(state, {
    actor: null,
    showPast: false,
    archivedEvents: [],
    events: [],
    eventId: "",
    people: [],
    history: [],
    settings: null,
    view: "dashboard",
  });
  pending.clear();
  modal.close();
  document.querySelector("#modalContent").replaceChildren();
  renderLogin();
}
const brand =
  '<div class="brand"><img class="seal unityLogo" src="/assets/unity-logo.webp" alt="Unity" width="64" height="64"><div><strong>UNITY</strong><small>COMMUNITY OPERATIONS</small></div></div>';
function renderLogin() {
  root.innerHTML = `<main class="login"><section class="loginStory">${brand}<div><p class="eyebrow">UNITY QR / 2.0</p><h1>A quieter<br>welcome.</h1><p>出会いのはじまりを、心地よく。<br>Unityの時間をつなぐ、イベント受付。</p></div><footer>ONE COMMUNITY. MANY SHARED MOMENTS.</footer></section><section class="loginForm"><div><p class="eyebrow">OPERATIONS ACCESS</p><h2>運営ログイン</h2><form id="loginForm"><label>ユーザー名<input name="username" autocomplete="username" required maxlength="60"></label><label>パスワード<input name="password" type="password" autocomplete="current-password" required maxlength="128"></label><p class="errorNote" id="loginError" role="alert"></p><button class="primary full" type="submit">ログイン</button></form><p class="loginNote muted">許可されたイベントの受付・参加者管理にアクセスします。<br>参加者向けの会員証・受付は<a href="../">こちら</a>。</p></div></section></main>`;
}
const views = [
  ["dashboard", "ダッシュボード", "▦"],
  ["scanner", "スキャン", "⌗"],
  ["participants", "参加者", "♧"],
  ["events", "イベント", "◇"],
  ["history", "履歴", "≡"],
  ["exports", "分析・CSV", "⇩"],
  ["settings", "設定", "⚙"],
];
function renderShell() {
  root.innerHTML = `<div class="frame"><aside class="sidebar">${brand}<nav class="nav" aria-label="運営ナビゲーション">${views
    .filter(([v]) => v !== "settings" || admin())
    .filter(([v]) => v !== "scanner" || write())
    .map(
      ([v, label, symbol]) =>
        `<button data-view="${v}" aria-current="${state.view === v ? "page" : "false"}"><span class="navSymbol" aria-hidden="true">${symbol}</span><span>${label}</span></button>`,
    )
    .join(
      "",
    )}</nav><div class="sidebarFoot">Quietly connected.<br>UNITY COMMUNITY / QR 2.0</div></aside><div class="workspace"><header class="topbar"><p class="eyebrow">COMMUNITY OPERATIONS</p><label class="eventSelect" for="eventSelect">イベント<select id="eventSelect">${visibleEvents().length ? visibleEvents().map((e) => `<option value="${esc(e.id)}" ${e.id === state.eventId ? "selected" : ""}>${esc(e.title)}</option>`).join("") : '<option value="">イベントなし</option>'}</select></label><label class="pastEventsToggle"><input id="showPastEvents" type="checkbox" ${state.showPast ? "checked" : ""}>過去のイベントを表示</label><button class="textButton" data-action="logout">ログアウト</button></header><main class="main" id="main"></main></div></div>`;
  renderView();
}
function pageHead(title, description, action = "") {
  return `<div class="pageHead"><div><p class="eyebrow">UNITY QR / ${esc(state.view.toUpperCase())}</p><h1 tabindex="-1">${title}</h1><p>${description}</p></div>${action || `<span class="roleBadge">${esc(state.actor.role)}</span>`}</div>`;
}
function metrics(e) {
  return `<div class="metrics">${[
    ["参加予定", e.total, "キャンセルを含む"],
    ["受付済み", e.checkedIn, "サーバーで確定"],
    ["未受付", e.waiting, "来場をお待ちしています"],
    ["キャンセル", e.cancelled, "受付対象外"],
  ]
    .map(
      ([label, count, hint]) =>
        `<div class="metric"><span>${label}</span><strong data-count="${esc(label)}">${count}</strong><small>${hint}</small></div>`,
    )
    .join("")}</div>`;
}
function empty(message) {
  return `<div class="panel empty"><p>${message}</p>${admin() ? '<button class="primary" data-action="newEvent">イベントを作成</button>' : ""}</div>`;
}
function dashboard() {
  const e = event();
  return (
    pageHead("受付ダッシュボード", "今日の出会いを、気持ちよく迎えましょう。") +
    (e
      ? `<section class="heroCard"><div><p class="eyebrow">SELECTED EVENT</p><h2>${esc(e.title)}</h2><p>${date(e.startsAt)} · ${esc(e.venue)}</p></div>${write() ? '<button class="primary" data-view="scanner">QR受付をはじめる →</button>' : ""}</section>${metrics(e)}<div class="grid"><section class="panel"><div class="panelHead"><h2>受付の状況</h2><span class="eyebrow">LIVE</span></div><p class="muted">${e.checkedIn} / ${e.capacity} 名が来場</p><progress value="${e.checkedIn}" max="${e.capacity}" aria-label="定員に対する受付人数"></progress><p class="hint">受付時間：${date(e.opensAt)} — ${date(e.closesAt)}<br>画面は約8秒ごとに更新されます。</p><button class="secondary" data-view="participants">参加者を確認する</button></section><section class="panel"><div class="panelHead"><h2>最近の受付</h2><button class="textButton" data-view="history">すべて見る →</button></div>${recentHistory(5)}</section></div>`
      : empty(
          "閲覧できるイベントがありません。管理者にイベントの作成・割当を確認してください。",
        ))
  );
}
function recentHistory(limit = 500) {
  const names = {
    checkin: "受付確定",
    undo: "受付取消",
    register: "参加登録",
    rename: "名前変更",
    cancel: "参加取消",
    event_create: "イベント作成",
    event_update: "イベント変更",
    restore: "参加取消の解除",
  };
  return state.history.length
    ? `<ol class="timeline">${state.history
        .slice(0, limit)
        .map(
          (h) =>
            `<li><div>${date(h.created_at)}<small>${esc(names[h.action] || h.action)}</small></div><div><strong>${esc(h.name || "イベント操作")}</strong>${h.reason ? `<p>${esc(h.reason)}</p>` : ""}<small>操作ID ${h.id} · ${esc(h.actor_id.slice(0, 8))}</small></div></li>`,
        )
        .join("")}</ol>`
    : '<p class="empty">まだ受付・変更の記録はありません。</p>';
}
function peopleHTML() {
  let list = state.people.filter(
    (p) =>
      (!state.search ||
        p.name
          .toLocaleLowerCase()
          .includes(state.search.toLocaleLowerCase())) &&
      (state.status === "all" || p.status === state.status),
  );
  list.sort((a, b) =>
    state.sort === "arrival"
      ? (b.checkedInAt || "").localeCompare(a.checkedInAt || "")
      : a.name.localeCompare(b.name, "ja"),
  );
  return list.length
    ? list
        .map(
          (p) =>
            `<article class="person" data-event="${esc(state.eventId)}"><div class="personInfo"><span class="pill ${esc(p.status)}">${{ checkedIn: "受付済み", waiting: "未受付", cancelled: "キャンセル" }[p.status]}</span><h3>${esc(p.name)}</h3><small>ID ${esc(p.id.slice(0, 8))}${p.memberId ? ` · PASS ${esc(p.memberId)}` : ""}${p.lineLinked ? " · LINE連携" : ""}${Number.isInteger(p.visits) ? ` · 来場 ${p.visits}回` : ""}${p.status === "checkedIn" ? ` · ${date(p.checkedInAt)}` : ""}</small>${p.nameMatches > 1 ? '<span class="duplicate">同名の参加者がいます。IDで確認してください。</span>' : ""}</div><div class="actions">${write() && p.status === "waiting" ? `<button class="primary" data-action="checkin" data-person="${esc(p.id)}">受付する</button>` : ""}${write() && p.status !== "cancelled" ? `<button class="secondary" data-action="ticket" data-person="${esc(p.id)}">QRを表示</button><button class="secondary" data-action="ticketLink" data-person="${esc(p.id)}">QRリンクを発行</button>` : ""}${admin() ? `<button class="textButton" data-action="rename" data-person="${esc(p.id)}">編集</button>${p.status === "checkedIn" ? `<button class="danger" data-action="undo" data-person="${esc(p.id)}">受付取消</button>` : p.status === "waiting" ? `<button class="textButton" data-action="cancel" data-person="${esc(p.id)}">参加取消</button>` : `<button class="secondary" data-action="restore" data-person="${esc(p.id)}">取消を解除</button>`}` : ""}</div></article>`,
        )
        .join("")
    : '<div class="empty">条件に一致する参加者はいません。</div>';
}
function participants() {
  return (
    pageHead(
      "参加者",
      "同姓同名は参加者IDで区別してください。",
      write() && event()
        ? '<div class="actions"><button class="primary" data-action="walkin">当日参加を登録</button></div>'
        : "",
    ) +
    (event()
      ? `${metrics(event())}<div class="filters"><label>名前で検索<input id="search" type="search" placeholder="参加者名を入力" value="${esc(state.search)}"></label><label>受付状態<select id="status"><option value="all">すべて</option><option value="waiting">未受付</option><option value="checkedIn">受付済み</option><option value="cancelled">キャンセル</option></select></label><label>並び替え<select id="sort"><option value="name">名前順</option><option value="arrival">来場日時順</option></select></label></div><div class="people" id="people">${peopleHTML()}</div>`
      : empty("イベントを選択してください。"))
  );
}
function exportsHTML() {
  const choices = [...state.events, ...state.archivedEvents];
  return pageHead("参加者分析・CSV出力", "実際の受付確定履歴を基準に、参加回数・リピーター・イベント別実績を出力します。") +
    `<section class="panel"><div class="formGrid">
      <label>対象イベント<select id="exportEvent"><option value="">全イベント</option>${choices.map(e=>`<option value="${esc(e.id)}">${esc(e.title)} · ${date(e.startsAt)}</option>`).join("")}</select></label>
      <label>開始日<input id="exportFrom" type="date"></label>
      <label>終了日<input id="exportTo" type="date"></label>
    </div><p class="hint">期間はイベント開催日（日本時間）で対象者・イベント履歴を絞り込みます。参加者の申込回数・実参加回数・初回／最終参加日は閲覧可能な全イベントの累計です。参加者の同一性は参加者IDを基準にし、名前だけで統合しません。受付取消済みの記録は実参加回数に含めません。</p>
    <div class="actions"><button class="primary" data-action="exportParticipants">参加者・リピート集計 CSV</button><button class="secondary" data-action="exportAttendance">受付履歴 CSV</button><button class="secondary" data-action="exportEvents">イベント別集計 CSV</button></div><div id="exportResult" aria-live="polite" class="hint"></div></section>
    <section class="panel"><h2>出力内容</h2><ul><li>参加者：参加者ID、氏名、会員ID、申込回数、キャンセル回数、実参加回数、初回・最終参加日時、初回参加／リピーター区分</li><li>受付履歴：イベント、開催日、参加者、受付日時、受付方法</li><li>イベント別：イベント名、開催日、会場、申込数、キャンセル数、実参加数</li></ul><p class="hint">CSVはExcelで開きやすいUTF-8 BOM付きです。</p></section>`;
}
function csvCell(value) {
  let text = String(value ?? "");
  if (/^\s*[=+\-@]/.test(text)) text = "'" + text;
  return '"' + text.replace(/"/g, '""') + '"';
}
async function exportCSV(type) {
  const eventId = document.querySelector("#exportEvent")?.value || "";
  const from = document.querySelector("#exportFrom")?.value || "";
  const to = document.querySelector("#exportTo")?.value || "";
  if (from && to && from > to) throw new Error("開始日は終了日以前の日付にしてください。");
  const query = new URLSearchParams({ type, ...(eventId ? {event:eventId} : {}), ...(from ? {from} : {}), ...(to ? {to} : {}) });
  const result = await api("exports?" + query.toString());
  const columns = {
    participants: [["参加者ID","participantId"],["氏名","name"],["会員ID","memberId"],["申込回数","registrationCount"],["キャンセル回数","cancellationCount"],["実参加回数","attendanceCount"],["初回参加日時","firstVisitAt"],["最終参加日時","lastVisitAt"],["区分","repeatStatus"]],
    attendance: [["イベントID","eventId"],["イベント名","eventTitle"],["開催日時","eventDate"],["参加者ID","participantId"],["氏名","name"],["会員ID","memberId"],["受付日時","checkedInAt"],["受付方法","source"]],
    events: [["イベントID","eventId"],["イベント名","eventTitle"],["開催日時","eventDate"],["会場","venue"],["申込数","registrationCount"],["キャンセル数","cancellationCount"],["実参加数","attendanceCount"]],
  }[type];
  const lines = [columns.map(c=>csvCell(c[0])).join(","), ...result.rows.map(row=>columns.map(c=>csvCell(row[c[1]])).join(","))];
  const blob = new Blob(["\\uFEFF" + lines.join("\\r\\n")], {type:"text/csv;charset=utf-8"});
  const url = URL.createObjectURL(blob);
  const previousUrl = document.querySelector("#downloadExport")?.dataset.url;
  if (previousUrl) URL.revokeObjectURL(previousUrl);
  const filename = `unityqr-${type}-${new Date().toISOString().slice(0,10)}.csv`;
  const target = document.querySelector("#exportResult");
  if (!target) { URL.revokeObjectURL(url); throw new Error("CSVの保存欄を表示できません。画面を開き直してください。"); }
  target.innerHTML = `<p>${result.rows.length}件のCSVを準備しました。</p><a id="downloadExport" class="secondary" data-url="${url}" href="${url}" download="${filename}">CSVをダウンロード</a><p class="hint">iPhoneでは上のリンクをタップして保存・共有してください。</p>`;
  notify(`${result.rows.length}件のCSVを準備しました。ダウンロードリンクをタップしてください。`);
}
function scannerHTML() {
  return (
    pageHead(
      "QRスキャナー",
      "参加者QRを読み取り、サーバーで受付を確定します。",
    ) +
    (event()
      ? `<div class="grid"><section class="panel"><div class="cameraBox"><img class="cameraPlaceholder unityLogo" src="/assets/unity-logo.webp" alt="Unity" width="112" height="112"><video id="camera" autoplay muted playsinline></video><div class="scanFrame"></div></div><p class="cameraHint" id="cameraStatus" aria-live="polite">背面カメラを優先します。HTTPSとカメラの許可が必要です。</p><div class="scannerControls"><button class="primary" data-action="cameraStart">カメラを開始</button><button class="secondary" data-action="cameraStop">停止</button></div><label class="hint checkboxes"><span><input id="sound" type="checkbox">確認音を使う（対応端末のみ）</span></label></section><section class="panel"><div class="panelHead"><h2>読取結果</h2><span class="eyebrow">SERVER VERIFIED</span></div><div id="scanResult" class="scanResult"><strong>読取を待っています。</strong><span>受付確定後、ここに参加者名が表示されます。</span></div><form id="ticketForm" data-event="${esc(state.eventId)}"><label>QRの文字列<textarea name="ticket" maxlength="2048" required placeholder="カメラを使えない場合は文字列を貼り付け"></textarea></label><button class="primary full" type="submit">QRを確認して受付</button></form><p class="hint">通信できない場合、受付完了にはなりません。再試行するか、接続のあるスタッフ端末を使用してください。</p><button class="secondary full" data-view="participants">参加者検索へ</button></section></div>`
      : empty("受付するイベントを選択してください。"))
  );
}
function eventsHTML() {
  return (
    pageHead(
      "イベント管理",
      "受付終了後は通常一覧から非表示になります。参加者・受付履歴は保存されています。",
      admin()
        ? '<div class="actions"><button class="primary" data-action="newEvent">イベントを作成</button></div>'
        : "",
    ) +
    `<div class="eventList">${visibleEvents().map((e) => `<article class="eventCard"><p class="eyebrow">${Date.parse(e.closesAt) <= Date.now() ? "PAST EVENT" : "UPCOMING EVENT"}</p><h2>${esc(e.title)}</h2><span class="pill">${e.checkedIn}名 受付済み</span><div class="eventMeta"><span>開催<strong>${date(e.startsAt)}</strong></span><span>会場<strong>${esc(e.venue)}</strong></span><span>受付開始<strong>${date(e.opensAt)}</strong></span><span>受付終了<strong>${date(e.closesAt)}</strong></span><span>定員<strong>${e.capacity}名</strong></span>${e.externalId ? `<span>外部ID<strong>${esc(e.externalId)}</strong></span>` : ""}</div><div class="actions"><button class="primary" data-action="selectEvent" data-event="${esc(e.id)}">このイベントを選択</button>${admin() ? `<button class="secondary" data-action="editEvent" data-event="${esc(e.id)}">編集</button><button class="secondary" data-action="mergeEvent" data-event="${esc(e.id)}">イベントをまとめる</button><button class="danger" data-action="archiveEvent" data-event="${esc(e.id)}">削除・中止</button>` : ""}</div></article>`).join("") || empty("表示するイベントがありません。過去のイベントは上の切替から確認できます。")}</div>` + (admin()?`<details class="panel"><summary>削除・中止・統合済み（${state.archivedEvents.length}件）</summary>${state.archivedEvents.map(e=>`<div class="userRow"><div><strong>${esc(e.title)}</strong><small>${date(e.startsAt)} · ${e.mergedInto?'統合済み':'非表示'} · 履歴は保存されています</small></div>${e.mergedInto?'':`<button class="secondary" data-action="restoreEvent" data-event="${esc(e.id)}">復元</button>`}</div>`).join('')||'<p>対象はありません。</p>'}</details>`:'')
  );
}
function lineSettings(s) {
  const line = s.line;
  if (!line) return "";
  return `<section class="panel"><h2>公式LINE・自動受付</h2><p class="hint">${line.configured && line.channelIdConfigured ? "認証設定あり・LINEでの接続確認が必要です。" : "未接続です。必要な設定をサーバーへ安全に登録してください。"}<br>「参加希望」への返信で、個別QRリンクを案内します。Push配信は行いません。</p>${
    state.events
      .map((e) => {
        const config = line.events?.find((c) => c.eventId === e.id);
        return `<div class="userRow"><div><strong>${esc(e.title)}</strong><small>${config?.enabled ? "LINE申込受付 有効" : "LINE申込受付 無効"}${config?.enabled ? ` · ${date(config.opensAt)} — ${date(config.closesAt)}` : ""}</small></div><button class="secondary" data-action="lineEvent" data-event="${esc(e.id)}">申込設定</button></div>`;
      })
      .join("") || '<p class="hint">先にイベントを作成してください。</p>'
  }<h3>最近のLINE処理</h3><ul class="syncLog">${
    (line.deliveries || [])
      .slice(0, 20)
      .map(
        (d) =>
          `<li>${date(d.created_at)} · ${{ sent: "返信済み", failed: "失敗", unknown: "結果不明", pending: "処理待ち", processing: "処理中", ignored: "対象外" }[d.status] || esc(d.status)}${d.error_code ? ` · ${esc(d.error_code)}` : ""}</li>`,
      )
      .join("") || "<li>まだ処理の記録はありません。</li>"
  }</ul><p class="hint">返信が届かない場合は、参加者から「QR再発行」と送ってもらってください。秘密情報・LINEユーザーIDは表示しません。</p></section>`;
}
function formSettings(s) {
  const forms = s.forms;
  if (!forms) return "";
  return `<section class="panel"><h2>申込フォーム・QR受取</h2><p class="hint">${forms.configured ? (forms.enabled ? "Googleフォーム受理通知の設定あり。実申込での確認が必要です。" : "連携キー設定あり。Googleフォームの導入待ちです。") : "フォーム未接続。既存LINE受付は引き続き利用できます。"}</p><p class="hint">申込者へ「LINEで参加QRを受け取る」を案内します。名前でイベントを推測しません。</p>${forms.enabled ? '<button class="secondary" data-action="formDisable">フォームのQR受取導線を停止</button>' : ""}<h3>受付イベントの紐付け待ち</h3>${forms.pending.map((p, i) => `<div class="userRow"><div><strong>${esc(p.eventName)}</strong><small>${esc(p.eventDate)} · ${p.count}申込 · ID ${esc(p.externalEventId)}</small></div><button class="secondary" data-action="formMap" data-pending="${i}">受付イベントを紐付け</button></div>`).join("") || '<p class="hint">紐付け待ちの申込はありません。</p>'}</section>`;
}
function settingsHTML() {
  const s = state.settings;
  return (
    pageHead("設定・管理", "運営アクセスと連携状態を管理します。") +
    (s
      ? `<div class="settingsGrid">${lineSettings(s)}${formSettings(s)}<section class="panel"><h2>サービス連携</h2>${[
          ["Unity PASS", "会員証QRのサーバー検証", s.passConnected],
          [
            "Analytics 運営出席イベント",
            "イベント一覧の安全な取込",
            s.analyticsEventsConnected,
          ],
          [
            "Analytics 取込",
            "イベント・参加予定者の取込",
            s.analyticsImportConnected,
          ],
          [
            "Analytics 来場同期",
            "受付・取消を冪等に送信",
            s.analyticsDeliveryConnected,
          ],
        ]
          .map(
            ([name, hint, connected]) =>
              `<div class="connection"><div><strong>${name}</strong><small>${hint}</small></div><span>${connected ? "設定あり・要接続確認" : "未接続"}</span></div>`,
          )
          .join(
            "",
          )}<p class="hint">未接続でも通常のQR受付は利用できます。接続情報・秘密鍵はサーバー環境設定で管理します。</p><div class="actions"><button class="secondary" data-action="importFile">JSONを確認して取込</button>${s.analyticsImportConnected ? '<button class="secondary" data-action="importRemote">Analyticsから取込</button>' : ""}${s.analyticsEventsConnected ? '<button class="secondary" data-action="analyticsEvents">運営出席イベントを取込</button>' : ""}<button class="secondary" data-action="sync">同期を再試行</button></div><p class="hint">未送信 ${s.sync.pending}件 / 失敗 ${s.sync.failed}件。未接続の記録は保持されます。</p><ul class="syncLog">${s.sync.runs.map((r) => `<li>${date(r.created_at)} · ${esc(r.kind)} · ${esc(r.status)} · ${esc(r.detail)}</li>`).join("") || "<li>まだ同期の記録はありません。</li>"}</ul></section><section class="panel"><div class="panelHead"><h2>スタッフ・権限</h2><button class="secondary" data-action="newUser">ユーザーを追加</button></div>${s.users.map((u) => `<div class="userRow"><div><strong>${esc(u.username)}</strong><small>${esc(u.role)} · ${u.enabled ? "有効" : "無効"} · ${u.eventIds.length}イベント割当</small></div>${u.enabled ? `<button class="textButton" data-action="disableUser" data-user="${esc(u.id)}">無効化</button>` : ""}</div>`).join("")}<p class="hint">Admin：全機能。Staff：割当イベントの受付・参加者確認。Viewer：割当イベントの閲覧のみ。</p></section><section class="panel"><h2>データ保護</h2><p class="hint">受付は永続DBに保存します。バックアップと復元確認はサーバーの専用コマンドで実施してください。旧デモの履歴やAnalyticsの申込・PV集計は書き換えません。</p><a href="../" class="secondary">既存の会員デモを見る</a></section></div>`
      : '<p class="empty">設定を読み込んでいます。</p>')
  );
}
function renderView() {
  destroyScanner();
  const target = document.querySelector("#main");
  if (!target) return;
  const content = {
    dashboard,
    participants,
    scanner: scannerHTML,
    events: eventsHTML,
    exports: exportsHTML,
    history: () =>
      pageHead(
        "チェックイン履歴",
        "受付・取消・登録・変更を、操作IDと理由で追跡します。",
      ) +
      `<section class="panel">${event() ? recentHistory() : empty("イベントを選択してください。")}</section>`,
    settings: settingsHTML,
  }[state.view];
  target.innerHTML =
    content() +
    `<footer class="quietFooter"><span>UNITY / COMMUNITY OPERATIONS</span><span>SERVER VERIFIED · QR 2.0</span></footer>`;
  document
    .querySelectorAll("[data-view]")
    .forEach((b) =>
      b.setAttribute(
        "aria-current",
        b.dataset.view === state.view ? "page" : "false",
      ),
    );
  if (state.view === "participants") {
    document.querySelector("#status")?.setAttribute("value", state.status);
    if (document.querySelector("#status"))
      document.querySelector("#status").value = state.status;
    if (document.querySelector("#sort"))
      document.querySelector("#sort").value = state.sort;
  }
  if (state.view === "scanner" && event())
    scanner = createScanner(
      document.querySelector("#camera"),
      document.querySelector("#cameraStatus"),
      (ticket) => checkTicket(ticket),
    );
}
async function load() {
  const generation = revision, previousSelection=state.eventId;
  const { events: allEvents } = await api(admin()?"events?includeArchived=1":"events");
  const events=allEvents.filter(e=>!e.archived);
  if (generation !== revision) return;
  const choices=visibleEvents(events);
  const selected=choices.some(e=>e.id===previousSelection)?previousSelection:choices[0]?.id||'';
  let nextPeople=[],nextHistory=[];
  if (selected) {
    const [people, history] = await Promise.all([
      api("participants?event=" + selected),
      api("history?event=" + selected),
    ]);
    nextPeople=people.participants;nextHistory=history.history;
  }
  // Keep scanner selection and the visible event together until all reads
  // succeed; a late response must not switch an in-flight reception.
  if(generation!==revision||previousSelection!==state.eventId||hasPendingCheckin())return;
  if(selected!==state.eventId)destroyScanner();
  state.events=events;state.archivedEvents=allEvents.filter(e=>e.archived);
  state.eventId=selected;state.people=nextPeople;state.history=nextHistory;
  if (admin() && state.view === "settings")
    state.settings = await api("settings");
}
async function navigate(view, selected = state.eventId) {
  if (!state.actor) return;
  const previous = state.eventId,
    generation = ++revision;
  navigating = true;
  state.view = view;
  state.eventId = selected;
  state.people = [];
  state.history = [];
  destroyScanner();
  modal.close();
  document.querySelector("#modalContent").replaceChildren();
  const main = document.querySelector("#main"),
    select = document.querySelector("#eventSelect");
  if (main)
    main.innerHTML =
      '<section class="panel" aria-busy="true">イベントを読み込んでいます。</section>';
  if (select) select.disabled = true;
  try {
    await load();
    if (generation !== revision) return;
    renderShell();
    document.querySelector("h1")?.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  } catch (e) {
    if (generation === revision && state.actor) {
      state.eventId = previous;
      if (select) {
        select.disabled = false;
        select.value = previous;
      }
      if (main)
        main.innerHTML =
          '<section class="panel"><h1>読み込めませんでした。</h1><p>接続を確認して、イベントまたは画面を選び直してください。</p></section>';
    }
    notify(e.message, true);
  } finally {
    if (generation === revision) navigating = false;
  }
}
function dialog(title, html) {
  document.querySelector("#modalContent").innerHTML =
    `<h2 id="modalTitle">${esc(title)}</h2>${html}`;
  modal.showModal();
}
const localDate = (value) => {
  const d = new Date(value);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000)
    .toISOString()
    .slice(0, 16);
};
function eventForm(id) {
  const e = id ? state.events.find((e) => e.id === id) : null;
  dialog(
    e ? "イベントを編集" : "イベントを作成",
    `<form id="eventForm" data-event="${esc(id || "")}"><div class="formGrid"><label class="span2">イベント名<input name="title" required maxlength="80" value="${esc(e?.title || "")}"></label><label>開催日時<input name="startsAt" type="datetime-local" required value="${localDate(e?.startsAt || Date.now())}"></label><label>定員<input name="capacity" type="number" min="1" max="10000" required value="${e?.capacity || 50}"></label><label>受付開始<input name="opensAt" type="datetime-local" required value="${localDate(e?.opensAt || Date.now())}"></label><label>受付終了<input name="closesAt" type="datetime-local" required value="${localDate(e?.closesAt || Date.now() + 3 * 3600_000)}"></label><label class="span2">会場<input name="venue" required maxlength="80" value="${esc(e?.venue || "")}"></label></div><p class="hint">受付時間は最長7日です。端末のタイムゾーンで入力します。</p><button class="primary full">保存する</button></form>`,
  );
}
function changeForm(action, id) {
  const p = state.people.find((p) => p.id === id);
  dialog(
    {
      undo: "受付を取り消す",
      cancel: "参加登録を取り消す",
      rename: "参加者名を変更",
      restore: "参加取消を解除",
    }[action],
    `<p>${esc(p?.name)} · ID ${esc(id.slice(0, 8))}</p><form id="changeForm" data-event="${esc(state.eventId)}" data-action="${action}" data-person="${esc(id)}">${action === "rename" ? `<label>参加者名<input name="name" value="${esc(p?.name)}" required maxlength="60"></label>` : ""}<label>変更理由<textarea name="reason" required maxlength="240"></textarea></label><button class="danger full">変更を確定</button></form>`,
  );
}
async function checkTicket(ticket, selected = state.eventId) {
  const result = document.querySelector("#scanResult");
  if (result) result.textContent = "サーバーで確認しています。";
  try {
    const receipt = await api("checkins", { eventId: selected, ticket });
    if (selected !== state.eventId) return;
    if (result)
      result.innerHTML = `<strong>${esc(receipt.name)}</strong><span>${receipt.duplicate ? "このイベントは受付済みです。" : "受付を確定しました。"} ${date(receipt.checkedInAt)}</span>`;
    notify(
      receipt.duplicate
        ? "このイベントは受付済みです。"
        : "受付を確定しました。",
    );
    scanner?.feedback(document.querySelector("#sound")?.checked);
    await load();
    if(selected!==state.eventId)renderShell();
  } catch (e) {
    if (result) result.textContent = e.message;
    notify(e.message, true);
  }
}
async function afterMutation(message) {
  if (!state.actor) return;
  modal.close();
  document.querySelector("#modalContent").replaceChildren();
  await load();
  renderShell();
  notify(message);
}
document.addEventListener("submit", async (e) => {
  const form = e.target;
  if (!(form instanceof HTMLFormElement)) return;
  e.preventDefault();
  const button = form.querySelector('button[type="submit"],button:not([type])');
  if (button) button.disabled = true;
  const values = Object.fromEntries(new FormData(form));
  try {
    if (form.id === "loginForm") {
      await api("login", values);
      state.actor = await api("session");
      await load();
      renderShell();
    }
    if (form.id === "walkinForm") {
      await api("participants", { eventId: form.dataset.event, ...values });
      await afterMutation("参加者を登録しました。");
    }
    if (form.id === "analyticsEventsForm") {
      const defaults = {
        venue: values.venue,
        capacity: Number(values.capacity),
      };
      const result = await api("analytics-events", {
        ...defaults,
        preview: true,
      });
      dialog(
        "運営出席イベント取込の確認",
        `<p>イベント ${Number(result.preview.events)}件 / 対象外 ${Number(result.preview.skipped || 0)}件</p><p class="hint">会場：${esc(defaults.venue)} · 定員：${defaults.capacity}名<br>Analyticsに会場・定員がないため、この値を使用します。既存の受付・イベントは上書きしません。</p><button class="primary full" id="confirmAnalyticsEvents">この内容で取込</button>`,
      );
      document.querySelector("#confirmAnalyticsEvents").onclick =
        async function () {
          this.disabled = true;
          try {
            const imported = await api("analytics-events", {
              ...defaults,
              preview: false,
              events: result.snapshot,
            });
            await afterMutation(
              `運営出席イベント取込：${Number(imported.events || 0)}件確認 / 対象外 ${Number(imported.skipped || 0)}件`,
            );
          } catch (error) {
            notify(error.message, true);
            this.disabled = false;
          }
        };
    }
    if (form.id === "formMapForm") {
      const pending =
        state.settings?.forms?.pending?.[Number(form.dataset.pending)];
      if (!pending) throw new Error("申込情報を再読み込みしてください。");
      await api("form/map", {
        eventId: values.eventId,
        externalEventId: pending.externalEventId,
        eventDate: pending.eventDate,
      });
      await afterMutation(
        "受付イベントを紐付けました。参加者は同じ申込メッセージからQRを受け取れます。",
      );
    }
    if(form.id==='eventArchiveForm'){
      await api('events/'+form.dataset.action,{eventId:form.dataset.event,reason:values.reason});await afterMutation(form.dataset.action==='restore'?'イベントを復元しました。':'イベントを一覧から削除しました。履歴は保持しています。');
    }
    if(form.id==='eventMergeForm'){
      const p=await api('events/merge-preview',{sourceId:form.dataset.event,targetId:values.targetId});
      dialog('イベント統合を確認',`<p><strong>${esc(p.source.title)}</strong>（${p.sourceCount}名）を <strong>${esc(p.target.title)}</strong>（${p.targetCount}名）へまとめます。</p><p>統合後：${p.resultCount}名。統合先の受付時間・定員・会場を使います。</p><p>${date(p.target.opensAt)} — ${date(p.target.closesAt)} · ${esc(p.target.venue)} · 定員 ${p.target.capacity}名</p><p class="hint">統合は元に戻せません。元のイベントは非表示になり、発行済みQRリンクは統合先へ引き継ぎます。参加者を名前で同一人物と判定しません。${p.sameNameGroups?'同姓同名の候補があります。本人確認して個別に受付してください。':''}</p><form id="eventMergeConfirm"><input type="hidden" name="sourceId" value="${esc(p.source.id)}"><input type="hidden" name="targetId" value="${esc(p.target.id)}"><input type="hidden" name="fingerprint" value="${esc(p.fingerprint)}"><button class="danger full">確認してイベントを統合</button></form>`);
    }
    if(form.id==='eventMergeConfirm'){await api('events/merge',values);state.eventId=values.targetId;await afterMutation('イベントを統合しました。参加者は個別に保持しています。');}
    if (form.id === "lineEventForm") {
      await api("line/events", {
        eventId: form.dataset.event,
        enabled: new FormData(form).has("enabled"),
        opensAt: new Date(values.opensAt).toISOString(),
        closesAt: new Date(values.closesAt).toISOString(),
      });
      await afterMutation("LINE申込設定を保存しました。");
    }
    if (form.id === "eventForm") {
      const data = {
        ...values,
        capacity: Number(values.capacity),
        startsAt: new Date(values.startsAt).toISOString(),
        opensAt: new Date(values.opensAt).toISOString(),
        closesAt: new Date(values.closesAt).toISOString(),
      };
      const saved = await api(
        "events",
        {
          ...data,
          ...(form.dataset.event ? { eventId: form.dataset.event } : {}),
        },
        form.dataset.event ? "PATCH" : "POST",
      );
      state.eventId = saved.id;
      await afterMutation("イベントを保存しました。");
    }
    if (form.id === "changeForm") {
      const action = form.dataset.action,
        id = form.dataset.person;
      await api(
        action === "rename" ? "participants" : action,
        { eventId: form.dataset.event, participantId: id, ...values },
        action === "rename" ? "PATCH" : "POST",
      );
      await afterMutation("変更を保存しました。");
    }
    if (form.id === "ticketForm")
      await checkTicket(values.ticket.trim(), form.dataset.event);
    if (form.id === "userForm") {
      await api("users", {
        ...values,
        eventIds: new FormData(form).getAll("eventIds"),
      });
      await afterMutation("ユーザーを追加しました。");
    }
    if (form.id === "importForm") {
      const snapshot = JSON.parse(values.snapshot);
      const preview = await api("import", { snapshot, preview: true });
      dialog(
        "取込内容を確認",
        `<p>イベント ${preview.events}件 / 参加者 ${preview.participants}件 / 参加登録 ${preview.registrations}件</p><p class="hint">既存の受付状態・取消・参加者名は上書きしません。</p><button class="primary full" id="confirmImport">取込を確定</button>`,
      );
      document.querySelector("#confirmImport").onclick = async () => {
        try {
          await api("import", { snapshot });
          await afterMutation("取込を完了しました。");
        } catch (e) {
          notify(e.message, true);
        }
      };
    }
  } catch (error) {
    if (form.id === "loginForm") {
      document.querySelector("#loginError").textContent = error.message;
    } else notify(error.message, true);
  } finally {
    if (button) button.disabled = false;
  }
});
document.addEventListener("click", async (e) => {
  const button = e.target.closest("button");
  if (!button) return;
  if (button.id === "closeModal") {
    modal.close();
    document.querySelector("#modalContent").replaceChildren();
    return;
  }
  if (button.dataset.view) {
    await navigate(button.dataset.view);
    return;
  }
  const action = button.dataset.action,
    id = button.dataset.person,
    renderedEvent =
      button.closest("[data-event]")?.dataset.event || state.eventId,
    actionRevision = revision;
  if (!action) return;
  try {
    if (action === "exportParticipants" || action === "exportAttendance" || action === "exportEvents") {
      await exportCSV(({exportParticipants:"participants",exportAttendance:"attendance",exportEvents:"events"})[action]);
      return;
    }
    if(['archiveEvent','restoreEvent'].includes(action)&&admin()){
      const item=[...state.events,...state.archivedEvents].find(e=>e.id===button.dataset.event);if(!item)return;
      dialog(action==='restoreEvent'?'イベントを復元':'イベントを削除・中止',`<p>${esc(item.title)}</p><p class="hint">削除は一覧からの非表示です。参加者と受付履歴を保持し、後から復元できます。削除中はQR発行・受付を停止します。</p><form id="eventArchiveForm" data-event="${esc(item.id)}" data-action="${action==='restoreEvent'?'restore':'archive'}"><label>理由<input name="reason" required maxlength="240"></label><button class="danger full">${action==='restoreEvent'?'復元する':'確認して削除・中止'}</button></form>`);
    }
    if(action==='mergeEvent'&&admin()){
      const source=state.events.find(e=>e.id===button.dataset.event);if(!source)return;
      const day=value=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Tokyo'}).format(new Date(value));
      const targets=state.events.filter(e=>e.id!==source.id&&day(e.startsAt)===day(source.startsAt));
      dialog('登録イベントをまとめる',`<p>統合元：${esc(source.title)}</p><p class="hint">同じ開催日の統合先を選びます。受付・取消履歴がある場合は統合せず個別管理してください。</p>${targets.length?`<form id="eventMergeForm" data-event="${esc(source.id)}"><label>統合先<select name="targetId" aria-label="統合先" required><option value="">選択してください</option>${targets.map(e=>`<option value="${esc(e.id)}">${esc(e.title)} · ${e.total}名</option>`).join('')}</select></label><button class="primary full">統合内容を確認</button></form>`:'<p>同日の統合先イベントがありません。</p>'}`);
    }
    if (action === "logout") {
      await api("logout", {});
      loggedOut();
    }
    if (action === "walkin")
      dialog(
        "当日参加を登録",
        `<form id="walkinForm" data-event="${esc(state.eventId)}"><label>参加者名<input name="name" required maxlength="60" autocomplete="name"></label>${admin() ? '<label>共通会員ID（確認済みの場合のみ）<input name="memberId" maxlength="100" autocomplete="off"></label>' : ""}<p class="hint">同じ名前でも別の参加者として登録します。本人確認後に受付してください。</p><button class="primary full">登録する</button></form>`,
      );
    if (action === "formDisable" && admin()) {
      await api("form/disable", {});
      await afterMutation(
        "フォームのQR受取導線を停止しました。既存の参加者・LINE受付は維持されます。",
      );
    }
    if (action === "formMap" && admin()) {
      const index = Number(button.dataset.pending),
        pending = state.settings?.forms?.pending?.[index];
      if (!pending) return;
      const matching = state.events.filter(
        (e) =>
          new Intl.DateTimeFormat("sv-SE", {
            timeZone: "Asia/Tokyo",
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
          }).format(new Date(e.startsAt)) === pending.eventDate,
      );
      dialog(
        "申込イベントを受付へ紐付け",
        `<form id="formMapForm" data-pending="${index}"><p>${esc(pending.eventName)} · ${esc(pending.eventDate)}</p><label>同じ日の受付イベント<select name="eventId" required>${matching.map((e) => `<option value="${esc(e.id)}">${esc(e.title)} · ${date(e.startsAt)}</option>`).join("")}</select></label><p class="hint">${matching.length ? "イベント名と日時を確認して紐付けてください。既存の参加者・受付履歴は変更しません。" : "同じ日のイベントがありません。イベント管理で正しい日時のイベントを作成してください。"}</p><button class="primary full" ${matching.length ? "" : "disabled"}>紐付けを保存</button></form>`,
      );
    }
    if (action === "lineEvent" && admin()) {
      const selected = state.events.find((e) => e.id === button.dataset.event);
      const config = state.settings?.line?.events?.find(
        (e) => e.eventId === selected?.id,
      );
      if (!selected) return;
      dialog(
        "LINE申込受付の設定",
        `<form id="lineEventForm" data-event="${esc(selected.id)}"><p>${esc(selected.title)}</p><label><input type="checkbox" name="enabled" ${config?.enabled ? "checked" : ""}> LINEから参加申込を受け付ける</label><label>申込開始<input name="opensAt" type="datetime-local" required value="${localDate(config?.opensAt || Date.now())}"></label><label>申込終了<input name="closesAt" type="datetime-local" required value="${localDate(config?.closesAt || selected.closesAt)}"></label><p class="hint">申込期間は、当日のQR受付時間とは別に設定します。イベント名・日時を確認して有効にしてください。</p><button class="primary full">設定を保存</button></form>`,
      );
    }
    if (action === "analyticsEvents" && admin()) {
      dialog(
        "運営出席イベントを取込",
        '<form id="analyticsEventsForm"><label>取込イベントの会場<input name="venue" required maxlength="80" placeholder="実際の会場名"></label><label>取込イベントの定員<input name="capacity" type="number" min="1" max="10000" required></label><p class="hint">Analyticsのイベントには会場・定員がないため、運営が確認した値を入力してください。取込対象を確認してから確定します。</p><button class="primary full">取込内容を確認</button></form>',
      );
    }
    if (action === "newEvent" || action === "editEvent")
      eventForm(button.dataset.event);
    if (action === "selectEvent") {
      await navigate("dashboard", button.dataset.event);
    }
    if (["undo", "cancel", "rename", "restore"].includes(action))
      changeForm(action, id);
    if (action === "checkin") {
      button.disabled = true;
      const receipt = await api("checkins", {
        eventId: renderedEvent,
        participantId: id,
      });
      await load();
      renderShell();
      notify(
        receipt.duplicate
          ? "このイベントは受付済みです。"
          : "受付を確定しました。",
      );
    }
    if(action === "ticketLink") {
      const result=await api("participant-link",{eventId:renderedEvent,participantId:id});
      if(renderedEvent!==state.eventId||actionRevision!==revision||!state.actor)return;
      dialog("参加者専用QRリンク",`<p class="hint">本人にだけ送ってください。開催前はイベント情報を表示し、受付時間内にQRを表示します。</p><label>専用リンク<input readonly value="${esc(result.url)}"></label><a class="secondary" href="${esc(result.url)}" target="_blank" rel="noopener noreferrer">参加者QRを開く</a>`);
    }
    if (action === "ticket") {
      const ticket = await api(
        `ticket?event=${renderedEvent}&participant=${id}`,
      );
      if (
        renderedEvent !== state.eventId ||
        actionRevision !== revision ||
        !state.actor
      )
        return;
      dialog(
        "参加者QR",
        `<img id="ticketImage" src="/api/v2/ticket?event=${esc(renderedEvent)}&participant=${esc(id)}&format=svg" alt="この参加者の受付用QR"><p class="hint">有効期限 ${date(ticket.expiresAt)}。このイベント専用のQRです。</p><label>QR文字列<textarea id="ticketToken" readonly>${esc(ticket.token)}</textarea></label><a class="secondary" download="unity-ticket.svg" href="/api/v2/ticket?event=${esc(renderedEvent)}&participant=${esc(id)}&format=svg">QRを保存</a>`,
      );
    }
    if (action === "cameraStart") await scanner?.start();
    if (action === "cameraStop") {
      scanner?.stop();
      document.querySelector("#cameraStatus").textContent =
        "カメラを停止しました。";
    }
    if (action === "sync") {
      const result = await api("sync", {});
      await afterMutation(
        result.connected
          ? `同期：送信 ${result.sent}件 / 失敗 ${result.failed}件`
          : "Analyticsは未接続です。記録は保持されています。",
      );
    }
    if (action === "importFile")
      dialog(
        "Analyticsデータを取込",
        '<form id="importForm"><label>連携仕様v1のJSON<textarea name="snapshot" required maxlength="1000000"></textarea></label><p class="hint">先に件数を確認し、確定後に取込します。</p><button class="primary full">取込内容を確認</button></form>',
      );
    if (action === "importRemote") {
      const preview = await api("import", { remote: true, preview: true });
      dialog(
        "Analytics取込を確認",
        `<p>イベント ${preview.events}件 / 参加者 ${preview.participants}件 / 参加登録 ${preview.registrations}件</p><button class="primary full" id="confirmRemoteImport">取込を確定</button>`,
      );
      document.querySelector("#confirmRemoteImport").onclick = async () => {
        try {
          await api("import", { snapshot: preview.snapshot });
          await afterMutation("取込を完了しました。");
        } catch (e) {
          notify(e.message, true);
        }
      };
    }
    if (action === "newUser")
      dialog(
        "ユーザーを追加",
        `<form id="userForm"><label>ユーザー名<input name="username" required maxlength="60" autocomplete="off"></label><label>パスワード<input name="password" type="password" required minlength="16" maxlength="128" autocomplete="new-password"></label><label>権限<select name="role"><option>Staff</option><option>Viewer</option><option>Admin</option></select></label><p class="hint">Staff・Viewerに許可するイベント</p><div class="checkboxes">${state.events.map((e) => `<label><input type="checkbox" name="eventIds" value="${esc(e.id)}">${esc(e.title)}</label>`).join("")}</div><button class="primary full">ユーザーを追加</button></form>`,
      );
    if (action === "disableUser") {
      if (!window.confirm("このユーザーのアクセスを無効にしますか？")) return;
      await api("users", { userId: button.dataset.user }, "PATCH");
      await afterMutation("ユーザーを無効にしました。");
    }
  } catch (error) {
    notify(error.message, true);
  } finally {
    button.disabled = false;
  }
});
document.addEventListener("input", (e) => {
  if (e.target.id === "search") {
    state.search = e.target.value;
    document.querySelector("#people").innerHTML = peopleHTML();
  }
});
document.addEventListener("change", async (e) => {
  if (e.target.id === "showPastEvents") {
    if (navigating || hasPendingCheckin()) { e.target.checked=state.showPast; notify("未確認の受付を完了してから表示を切り替えてください。",true); return; }
    state.showPast=e.target.checked;
    await navigate(state.view);
    return;
  }
  if (e.target.id === "eventSelect") {
    await navigate(state.view, e.target.value);
  }
  if (e.target.id === "status" || e.target.id === "sort") {
    state[e.target.id] = e.target.value;
    document.querySelector("#people").innerHTML = peopleHTML();
  }
});
setInterval(async () => {
  if (
    !state.actor ||
    document.hidden ||
    refreshing ||
    navigating ||
    modal.open ||
    state.view === "settings" ||
    hasPendingCheckin() ||
    Date.now() - lastRefresh < (state.actor.pollIntervalMs || 8000)
  )
    return;
  refreshing = true;
  lastRefresh = Date.now();
  try {
    const previousEvent=state.eventId, previousOptions=[...document.querySelector("#eventSelect").options].map(o=>o.value).filter(Boolean).join('|');
    await load();
    if (!state.actor || navigating) return;
    if(previousEvent!==state.eventId || previousOptions!==visibleEvents().map(e=>e.id).join('|')){destroyScanner();renderShell();return;}
    if (["dashboard", "history", "events"].includes(state.view)) renderView();
    else if (state.view === "participants") {
      document.querySelector("#people").innerHTML = peopleHTML();
      const selected = event();
      if (selected)
        document.querySelectorAll("[data-count]").forEach((el) => {
          el.textContent = {
            参加予定: selected.total,
            受付済み: selected.checkedIn,
            未受付: selected.waiting,
            キャンセル: selected.cancelled,
          }[el.dataset.count];
        });
    }
  } catch (error) {
    notify(error.message, true);
  } finally {
    refreshing = false;
  }
}, 8000);
try {
  state.actor = await api("session");
  await load();
  renderShell();
} catch (e) {
  renderLogin();
  if (e.code !== "unauthorized")
    document.querySelector("#loginError").textContent = e.message;
}
