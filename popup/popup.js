"use strict";

const $ = (id) => document.getElementById(id);
const logEl = $("log");
let targetTabId = null;
let discoveredRooms = [];

function log(line) {
  logEl.textContent += line + "\n";
  logEl.scrollTop = logEl.scrollHeight;
}

async function findChatworkTab() {
  const tabs = await browser.tabs.query({ url: "https://www.chatwork.com/*" });
  if (!tabs.length) return null;
  const active = tabs.find((t) => t.active);
  return active || tabs[0];
}

async function send(type, extra = {}) {
  if (targetTabId === null) throw new Error("Chatworkタブが見つかっていません");
  return browser.tabs.sendMessage(targetTabId, { type, ...extra });
}

(async () => {
  const tab = await findChatworkTab();
  if (!tab) {
    $("tabStatus").textContent = "Chatworkタブが見つかりません。Chatwork (www.chatwork.com) を開いてから、もう一度このポップアップを開いてください。";
    $("listRooms").disabled = true;
    $("start").disabled = true;
    return;
  }
  targetTabId = tab.id;
  $("tabStatus").textContent = `対象タブ: ${tab.title || tab.url}`;
  try {
    const ping = await send("cw-backup-ping");
    if (ping && ping.running) log(`実行中です: ${ping.status}`);
  } catch (_) {
    $("tabStatus").textContent += "（コンテンツスクリプト未応答。タブを再読み込みすると有効になります）";
  }
})();

$("listRooms").addEventListener("click", async () => {
  try {
    const res = await send("cw-backup-list-rooms");
    discoveredRooms = (res && res.rooms) || [];
    const box = $("roomList");
    box.innerHTML = "";
    box.style.display = "block";
    if (!discoveredRooms.length) {
      box.textContent = "ルームが拾えませんでした。サイドバーを表示した状態で再試行するか、下の「ルームIDを直接指定」を使ってください。";
      return;
    }
    for (const r of discoveredRooms) {
      const label = document.createElement("label");
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = true;
      cb.dataset.rid = r.rid || "";
      cb.dataset.name = r.name || "";
      label.append(cb, document.createTextNode(r.rid ? ` ${r.name || "(名前不明)"} [rid=${r.rid}]` : ` ${r.name || "(名前不明)"} [タブから開く]`));
      box.appendChild(label);
    }
    log(`ルーム一覧: ${discoveredRooms.length}件`);
  } catch (e) {
    log(`一覧取得に失敗: ${e.message}`);
  }
});

function selectedRooms() {
  const rooms = [];
  const seen = new Set();
  document.querySelectorAll("#roomList input[type='checkbox']:checked").forEach((cb) => {
    const key = cb.dataset.rid || ("name:" + cb.dataset.name);
    if (!seen.has(key)) { seen.add(key); rooms.push({ rid: cb.dataset.rid || null, name: cb.dataset.name || "" }); }
  });
  for (const line of $("manualRids").value.split(/\r?\n/)) {
    const m = /(\d{3,})/.exec(line.trim());
    if (m && !seen.has(m[1])) { seen.add(m[1]); rooms.push({ rid: m[1] }); }
  }
  return rooms;
}

$("start").addEventListener("click", async () => {
  const rooms = selectedRooms();
  if (!rooms.length) {
    log("対象ルームが選ばれていません。一覧を取得してチェックするか、ルームIDを直接指定してください。");
    return;
  }
  try {
    const res = await send("cw-backup-start", {
      rooms,
      options: {
        includeFiles: $("optFiles").checked,
        waitMs: parseInt($("optWait").value, 10) || 900,
        noNewLimit: parseInt($("optNoNew").value, 10) || 3,
        maxLoops: parseInt($("optMaxLoops").value, 10) || 200,
      },
    });
    if (res && res.ok) {
      log(`開始しました（${res.rooms || rooms.length}ルーム）。進捗はページ右下の表示で確認できます。このポップアップは閉じても構いません。`);
    } else if (res && res.cancelled) {
      log("ページ側の設定ダイアログでキャンセルされました。");
    } else {
      log(`開始できませんでした: ${(res && res.error) || "不明なエラー"}`);
    }
  } catch (e) {
    log(`開始に失敗: ${e.message}`);
  }
});

$("status").addEventListener("click", async () => {
  try {
    const res = await send("cw-backup-status");
    if (!res) { log("応答がありません"); return; }
    log(`状態: ${res.status} / 実行中: ${res.running ? "はい" : "いいえ"}${res.lastResult ? ` / 最終結果: ${res.lastResult}` : ""}`);
    if (res.log && res.log.length) log(res.log.join("\n"));
  } catch (e) {
    log(`状態確認に失敗: ${e.message}`);
  }
});

$("stop").addEventListener("click", async () => {
  try {
    await send("cw-backup-stop");
    log("停止を依頼しました");
  } catch (e) {
    log(`停止依頼に失敗: ${e.message}`);
  }
});

$("diagnose").addEventListener("click", async () => {
  try {
    const res = await send("cw-backup-diagnose");
    if (res && res.ok) {
      log("DOM診断: " + JSON.stringify(res.diagnosis, null, 2));
    } else {
      log(`診断に失敗: ${(res && res.error) || "応答なし"}`);
    }
  } catch (e) {
    log(`診断に失敗: ${e.message}（タブの再読み込みが必要かもしれません）`);
  }
});

// ビルド情報 (コミットハッシュ) をフッターに表示
(() => {
  const el = document.getElementById("buildInfo");
  if (el) {
    const info = window.__CW_BUILD_INFO__ || {};
    el.textContent = `build: ${info.commit || "dev"}${info.builtAt ? " / " + info.builtAt : ""}`;
  }
})();
