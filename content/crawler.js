"use strict";
/*
 * Chatwork タブのクローラー (コンテンツスクリプト)。
 *
 * 元にした Playwright 版 mains.DownloadAllChatLogs の処理:
 *  - ルームURLは https://www.chatwork.com/#!rid<room_id>-1 形式で開く
 *  - 別スレッドでタイムラインを一番上→一番下へスクロールし続けて履歴を読み込ませる
 *  - メッセージは #_mainContent #_timeLine [data-mid][data-index] を全て拾う
 *  - 各メッセージから data-mid / data-index / data-deleted / data-bookmarked、
 *    投稿者 [data-testid='timeline_user-name']、時刻 [data-tm]、
 *    本文 pre 直下の要素群 (data-cwtag / data-cwopen / data-cwclose / class) を解釈する
 *  - ルーム名は #_roomTitle
 *
 * アドオン版の変更点:
 *  - 実行主体をページ側 (このスクリプト) に置く。ポップアップを閉じても処理は続く
 *  - 進捗はページ右下のオーバーレイに表示し、停止ボタンもそこに置く
 *  - スクロール収集は「上→下→新規midが増えたか」を1ループとし、
 *    新規が規定回数連続で増えなければそのルームは完了とする
 *  - 出力は ZIP (ルーム別 messages.csv/json + files/)。ダウンロードもページ側で実行する
 *  - リッチテキストの色付け (Excelのフォント装飾) は再現せず、プレーンテキスト化する。
 *    [TO ALL] / [TO] / [RE <mid>] / 引用の "> " / [info] 等のマーカーは本文に残す
 */

(() => {
  if (window.__cwBackupCrawlerLoaded) return;
  window.__cwBackupCrawlerLoaded = true;

  const ADDON_VERSION = (typeof browser !== "undefined" && browser.runtime && browser.runtime.getManifest) ? browser.runtime.getManifest().version : "?";
  const BUILD_COMMIT = (window.__CW_BUILD_INFO__ && window.__CW_BUILD_INFO__.commit) || "dev";
  const VERSION_LABEL = `v${ADDON_VERSION} (${BUILD_COMMIT})`;
  const state = {
    running: false,
    stopRequested: false,
    status: "待機中",
    log: [],
    lastResult: null,
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---------- オーバーレイ (進捗表示) ----------
  let overlayEl = null;
  let overlayLogEl = null;
  let overlayStatusEl = null;

  function ensureOverlay() {
    if (overlayEl) return;
    overlayEl = document.createElement("div");
    overlayEl.id = "__cw_backup_overlay";
    overlayEl.style.cssText =
      "position:fixed;right:12px;bottom:12px;width:380px;max-height:46vh;z-index:2147483647;" +
      "background:#fff;border:1px solid #888;border-radius:8px;box-shadow:0 4px 18px rgba(0,0,0,.3);" +
      "font:12px sans-serif;color:#222;display:flex;flex-direction:column;overflow:hidden";
    const header = document.createElement("div");
    header.style.cssText = "display:flex;justify-content:space-between;align-items:center;padding:8px 10px;background:#f0f4f0";
    const title = document.createElement("strong");
    title.textContent = "Chatwork Backup (Crawler)";
    const stopBtn = document.createElement("button");
    stopBtn.type = "button";
    stopBtn.textContent = "停止";
    stopBtn.addEventListener("click", () => {
      state.stopRequested = true;
      logLine("停止が押されました。現在のルームの処理後に止まります");
    });
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.textContent = "閉じる";
    closeBtn.addEventListener("click", () => { overlayEl.style.display = "none"; });
    const btns = document.createElement("span");
    btns.append(stopBtn, closeBtn);
    header.append(title, btns);
    overlayStatusEl = document.createElement("div");
    overlayStatusEl.style.cssText = "padding:6px 10px;border-top:1px solid #ddd";
    overlayLogEl = document.createElement("pre");
    overlayLogEl.style.cssText = "margin:0;padding:8px 10px;overflow:auto;white-space:pre-wrap;word-break:break-all;background:#fafafa";
    overlayEl.append(header, overlayStatusEl, overlayLogEl);
    document.documentElement.appendChild(overlayEl);
  }

  function logLine(line) {
    const text = `[${new Date().toLocaleTimeString()}] ${line}`;
    state.log.push(text);
    if (state.log.length > 400) state.log.shift();
    ensureOverlay();
    overlayEl.style.display = "flex";
    overlayLogEl.textContent += text + "\n";
    overlayLogEl.scrollTop = overlayLogEl.scrollHeight;
  }

  function setStatus(text) {
    state.status = text;
    ensureOverlay();
    overlayStatusEl.textContent = text;
  }

  // ---------- ルーム一覧の発見 ----------
  // Chatwork のサイドバーのDOMは変わりやすいため、複数の手がかりを併用する。
  function listRooms() {
    const found = new Map(); // rid -> {rid, name}
    const ridFromText = (text) => {
      const m = /rid(\d{3,})/.exec(text || "");
      return m ? m[1] : null;
    };

    // 1) #!rid を含むリンク
    document.querySelectorAll('a[href*="!rid"]').forEach((a) => {
      const rid = ridFromText(a.getAttribute("href"));
      if (rid && !found.has(rid)) {
        found.set(rid, { rid, name: (a.textContent || "").trim().replace(/\s+/g, " ").slice(0, 80) });
      }
    });
    // 2) data属性に rid / room_id を持つ要素
    document.querySelectorAll("[data-rid], [data-room-id], [data-room_id]").forEach((el) => {
      const rid = el.getAttribute("data-rid") || el.getAttribute("data-room-id") || el.getAttribute("data-room_id");
      if (rid && /^\d+$/.test(rid) && !found.has(rid)) {
        found.set(rid, { rid, name: (el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 80) });
      }
    });
    // 3) ルームリスト領域らしき要素配下のクリック可能要素 (onclick等にridを含む場合)
    const listArea = document.querySelector("#_roomListArea, #roomList, [id*='roomList'], [class*='roomList']");
    if (listArea) {
      listArea.querySelectorAll("li, [role='listitem'], [data-mid]").forEach((el) => {
        const rid = ridFromText(el.outerHTML.slice(0, 2000));
        if (rid && !found.has(rid)) {
          found.set(rid, { rid, name: (el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 80) });
        }
      });
    }
    // 3.5) role="tab" のルーム行 (実タブ調査で確認: ルームは tab ロールで並ぶ。
    //      名前は取れるが rid は属性からは分からないため、rid=null で返し、
    //      開始時にタブをクリックしてハッシュから rid を確定させる)
    document.querySelectorAll('[role="tab"]').forEach((el) => {
      const name = (el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 80);
      if (!name) return;
      const already = Array.from(found.values()).some((r) => r.name === name);
      if (!already) {
        found.set("name:" + name, { rid: null, name, via: "tab" });
      }
    });
    // 4) 現在開いているルーム (URLのハッシュ)
    const current = ridFromText(location.hash);
    if (current && !found.has(current)) {
      const titleEl = document.querySelector("#_roomTitle");
      found.set(current, { rid: current, name: titleEl ? titleEl.textContent.trim() : "" });
    }
    return Array.from(found.values());
  }

  // ---------- メッセージ抽出 (Playwright版の解釈をプレーンテキスト化) ----------
  function normalizeNFKC(text) {
    return (text || "").normalize("NFKC");
  }

  function extractBody(messageEl, processedMids) {
    const deletedAttr = messageEl.getAttribute("data-deleted");
    const isDeleted = deletedAttr !== null && parseInt(deletedAttr, 10) === 1;
    if (isDeleted) {
      const span = messageEl.querySelector("span[data-cwtag]");
      return span ? span.textContent || "" : "";
    }
    const pre = messageEl.querySelector("pre");
    if (!pre) return "";
    const preClasses = (pre.getAttribute("class") || "").split(/\s+/);
    const isNotification = preClasses.includes("gPYPSf") || preClasses.includes("gmvZBz");

    let out = "";
    let infoAppended = false;
    const appendLineStart = (marker) => {
      if (infoAppended) { out += "\n"; infoAppended = false; }
      out += marker;
    };

    pre.childNodes.forEach((node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        if (infoAppended && node.textContent) { out += "\n"; infoAppended = false; }
        out += normalizeNFKC(node.textContent);
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const el = node;
      let innerText = normalizeNFKC(el.innerText || el.textContent || "");
      const cwtag = el.getAttribute("data-cwtag");
      const cwopen = el.getAttribute("data-cwopen");
      const clazz = el.getAttribute("class") || "";

      if (cwtag) {
        if (cwtag === "[toall]") {
          appendLineStart("[TO ALL]");
        } else if (cwtag.startsWith("[To:")) {
          appendLineStart("[TO]");
        } else if (cwtag.startsWith("[rp")) {
          const m = /\[rp aid=(\d+) to=(\d+)-(\d+)\]/.exec(cwtag);
          if (m) {
            appendLineStart(processedMids.has(m[3]) ? `[RE ${m[3]}]` : `[RE ${m[2]}-${m[3]}]`);
          } else {
            appendLineStart("[RE]");
          }
        } else if (cwtag.startsWith("[preview")) {
          // NOP (Playwright版と同じ)
        } else if (cwtag.startsWith("http")) {
          appendLineStart(cwtag);
        } else if (innerText) {
          appendLineStart("");
          out += innerText;
        } else if (el.getAttribute("alt")) {
          out += el.getAttribute("alt");
        }
        return;
      }

      if (cwopen === "[code]") {
        if (out && !out.endsWith("\n")) out += "\n";
        out += innerText;
        infoAppended = true;
        return;
      }
      if (clazz.includes("chatQuote")) {
        if (out && !out.endsWith("\n")) out += "\n";
        out += innerText.split(/\r\n|\r|\n/).map((line) => `> ${line}`).join("\n");
        return;
      }

      // ボタン等のUIテキストを本文から除く (Playwright版の FIXME 対応)
      el.querySelectorAll("button").forEach((b) => {
        const bt = normalizeNFKC(b.innerText || "");
        if (bt) innerText = innerText.split(bt).join("");
      });
      if (innerText === "プレビュー") innerText = "";

      if (cwopen === "[info]") {
        if (out && !out.endsWith("\n")) out += "\n";
        out += innerText;
        infoAppended = true;
      } else {
        if (infoAppended) { out += "\n"; infoAppended = false; }
        out += innerText;
      }
      if (isNotification) { /* マーカーは付けず本文として扱う (装飾は再現しない) */ }
    });
    return out;
  }

  function extractFiles(messageEl, mid) {
    const files = [];
    const seen = new Set();
    messageEl.querySelectorAll("a[href]").forEach((a) => {
      const href = a.href || "";
      // ファイルダウンロードらしきリンクだけを対象にする
      if (!/download|file/i.test(href) || seen.has(href)) return;
      seen.add(href);
      const label = (a.textContent || "").trim().replace(/\s+/g, " ").slice(0, 120);
      // 実タブで確認した形式: gateway/download_file.php?bin=1&file_id=906775576&preview=0
      // リンクテキストは "<ファイル名> (<サイズ>)" 形式
      const fidMatch = /[?&]file_id=(\d+)/.exec(href);
      const nameMatch = /^(.+?)\s*\(([\d.]+)\s*(KB|MB|GB|B)\)\s*$/.exec(label);
      files.push({ mid, url: href, fileId: fidMatch ? fidMatch[1] : "", filename: nameMatch ? nameMatch[1] : "", sizeText: nameMatch ? nameMatch[2] + nameMatch[3] : "", label, localPath: "", status: "未取得" });
    });
    messageEl.querySelectorAll("[data-file-id], [data-fid]").forEach((el) => {
      const fid = el.getAttribute("data-file-id") || el.getAttribute("data-fid");
      files.push({ mid, url: "", fileId: fid, label: (el.textContent || "").trim().slice(0, 120), localPath: "", status: "URL不明のため一覧のみ" });
    });
    return files;
  }

  function collectVisibleMessages(collected, filesOut) {
    let added = 0;
    document.querySelectorAll("#_mainContent #_timeLine [data-mid][data-index]").forEach((el) => {
      const mid = el.getAttribute("data-mid");
      if (!mid || collected.has(mid)) return;
      const indexAttr = el.getAttribute("data-index");
      const deletedAttr = el.getAttribute("data-deleted");
      const bookmarkedAttr = el.getAttribute("data-bookmarked");
      const userEl = el.querySelector("[data-testid='timeline_user-name']");
      const tmEl = el.querySelector("[data-tm]");
      collected.set(mid, {
        mid,
        index: indexAttr ? parseInt(indexAttr, 10) : null,
        userName: userEl ? userEl.textContent : "",
        body: extractBody(el, new Set(collected.keys())),
        tm: tmEl ? parseInt(tmEl.getAttribute("data-tm"), 10) : null,
        deleted: deletedAttr ? parseInt(deletedAttr, 10) : null,
        bookmarked: bookmarkedAttr ? parseInt(bookmarkedAttr, 10) : null,
      });
      for (const f of extractFiles(el, mid)) filesOut.push(f);
      added++;
    });
    return added;
  }

  function getScroller() {
    const tl = document.querySelector("#_timeLine");
    if (tl && tl.children[0]) return tl.children[0];
    if (tl) return tl;
    // フォールバック: スクロール可能な祖先
    const msg = document.querySelector("#_mainContent #_timeLine [data-mid]");
    let el = msg;
    while (el && el !== document.body) {
      if (el.scrollHeight > el.clientHeight + 10) return el;
      el = el.parentElement;
    }
    return document.scrollingElement;
  }

  // ルーム切り替えの完了判定。
  // 切り替え直後は前のルームの見出し・メッセージがDOMに残るため、
  // 「見出しがある」だけでは完了とみなさない。ハッシュが対象ridを含み、
  // かつ見出し文か先頭メッセージが切り替え前から変わったことを条件にする。
  async function waitForRoomSwitch(rid, prev, timeoutMs = 15000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (state.stopRequested) return false;
      const hashOk = (location.hash || "").includes(`rid${rid}`);
      const titleEl = document.querySelector("#_roomTitle");
      const title = titleEl ? titleEl.textContent.trim() : "";
      const firstMsg = document.querySelector("#_mainContent #_timeLine [data-mid]");
      const firstMid = firstMsg ? firstMsg.getAttribute("data-mid") : null;
      if (hashOk && title) {
        const changed = title !== prev.title || (firstMid && prev.firstMid && firstMid !== prev.firstMid) || !prev.firstMid;
        if (changed && firstMsg) return true;
        // 同名ルーム等で見た目が変わらない場合の救済: 一定時間経過しメッセージがあれば完了扱い
        if (Date.now() - start > 6000 && firstMsg) return true;
        // メッセージ0件のルーム: 見出しが変わっていれば完了
        if (changed && Date.now() - start > 5000) return true;
      }
      await sleep(400);
    }
    return false;
  }

  // ---------- 1ルーム分の収集 (スクロールループ) ----------
  async function crawlRoom(rid, options, roomName) {
    // 切り替え前の状態を記録 (完了判定に使う)
    const prevTitleEl = document.querySelector("#_roomTitle");
    const prevFirst = document.querySelector("#_mainContent #_timeLine [data-mid]");
    const prev = {
      rid: ((/rid(\d{3,})/.exec(location.hash || "") || [])[1]) || null,
      title: prevTitleEl ? prevTitleEl.textContent.trim() : "",
      firstMid: prevFirst ? prevFirst.getAttribute("data-mid") : null,
    };
    let ok = false;
    if (prev.rid === String(rid)) {
      ok = true; // 既に対象ルームを開いている
    } else {
      // Playwright版と同じURL形式
      location.hash = `#!rid${rid}-1`;
      ok = await waitForRoomSwitch(rid, prev);
      if (!ok && roomName) {
        // ハッシュ遷移で切り替わらなかった場合はタブのクリックでも試す
        logLine(`  ハッシュ遷移で切り替わらなかったため、タブのクリックで開き直します`);
        const clickedRid = await openRoomByName(roomName);
        if (clickedRid) {
          ok = await waitForRoomSwitch(rid, prev, 8000) || clickedRid === String(rid);
        }
      }
    }
    if (!ok) logLine(`  ルームの読み込みを確認できませんでした (rid=${rid})。今見えている範囲で収集します`);

    const titleEl = document.querySelector("#_roomTitle");
    let roomTitle = titleEl ? titleEl.textContent.trim().replace(/[/\\]/g, "_") : `rid${rid}`;
    if (!roomTitle) roomTitle = `rid${rid}`;

    const collected = new Map();
    const files = [];
    const maxLoops = options.maxLoops || 200;
    const noNewLimit = options.noNewLimit || 3;
    let noNewCount = 0;

    // 実験で確認した読み込み仕様 (2026-11-26, 実タブ):
    // - 履歴は約40件ずつのチャンクで、上方向スクロールで追加読み込みされる
    // - 最上部に到達していないスクロールでは件数が増えないため、
    //   「増えない=完了」は最上部 (scrollTop≒0) のときに限って数える
    // - Loading表示は常駐して消えないため完了判定には使えない
    for (let loop = 1; loop <= maxLoops; loop++) {
      if (state.stopRequested) break;
      // スクローラーはDOM差し替えで変わることがあるため毎回取り直す
      const sc = getScroller();
      try {
        if (sc) {
          sc.scrollTo(0, 0);
          const first = document.querySelector("#_mainContent #_timeLine [data-mid][data-index]");
          if (first) first.scrollIntoView({ block: "start" });
          sc.scrollTo(0, 0);
        }
      } catch (_) { /* 次ループで再取得 */ }
      await sleep(options.waitMs || 900);
      const added = collectVisibleMessages(collected, files);
      const scNow = getScroller();
      const atTop = scNow ? scNow.scrollTop <= 2 : false;
      setStatus(`${roomTitle}: ${collected.size}件収集済み (ループ ${loop})`);
      if (added > 0) {
        noNewCount = 0;
      } else if (atTop) {
        noNewCount++;
        // 最上部で上下に少し揺らして追加読み込みを再刺激してから数える
        try {
          if (scNow) {
            scNow.scrollTo(0, 400);
            await sleep(250);
            scNow.scrollTo(0, 0);
          }
        } catch (_) { /* noop */ }
        if (noNewCount >= noNewLimit) break;
      }
      // 最上部に到達していない場合は完了判定に数えない (次ループで再度最上部へ)
    }
    const messages = Array.from(collected.values()).sort((a, b) => {
      if (a.tm !== null && b.tm !== null && a.tm !== b.tm) return a.tm - b.tm;
      return String(a.mid).localeCompare(String(b.mid), undefined, { numeric: true });
    });
    return { rid, roomTitle, messages, files };
  }

  // ---------- 添付のダウンロード (ページ文脈 = ログイン済みセッションで取得) ----------
  async function downloadDiscoveredFiles(zip, folder, files, options, logPrefix) {
    if (!options.includeFiles) return;
    const seen = new Set();
    let seq = 0;
    for (const f of files) {
      if (!f.url || seen.has(f.url)) continue;
      seen.add(f.url);
      seq++;
      try {
        const res = await fetch(f.url, { credentials: "include" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = new Uint8Array(await res.arrayBuffer());
        let name = f.label || `file-${seq}`;
        try {
          const u = new URL(f.url);
          const base = decodeURIComponent((u.pathname.split("/").pop() || "").trim());
          if (base && base.includes(".")) name = base;
        } catch (_) { /* ラベルをそのまま使う */ }
        const safe = `${f.mid || "unknown"}_${seq}_${sanitizeName(name, `file-${seq}`)}`;
        zip.addFile(`${folder}/files/${safe}`, buf);
        f.localPath = `files/${safe}`;
        f.status = "取得済み";
        logLine(`${logPrefix} [file] OK ${safe} (${buf.length} bytes)`);
      } catch (e) {
        f.status = `失敗: ${e.message}`;
        logLine(`${logPrefix} [file] FAILED ${f.url}: ${e.message}`);
      }
    }
  }

  // ---------- DOM診断 (Firefox側で実DOMのセレクタ存在を確認するため) ----------
  function diagnose() {
    const q = (sel) => document.querySelectorAll(sel).length;
    const scroller = getScroller();
    return {
      url: location.href,
      hash: location.hash,
      legacyIds: {
        "_timeLine": !!document.querySelector("#_timeLine"),
        "_roomTitle": !!document.querySelector("#_roomTitle"),
        "_mainContent": !!document.querySelector("#_mainContent"),
        "_roomListArea": !!document.querySelector("#_roomListArea"),
      },
      counts: {
        "messages [data-mid][data-index]": q("#_mainContent #_timeLine [data-mid][data-index]"),
        "any [data-mid]": q("[data-mid]"),
        "role=tab": q('[role="tab"]'),
        "a[href*='!rid']": q('a[href*="!rid"]'),
        "file links": q('a[href*="download_file"]'),
      },
      roomTitle: (document.querySelector("#_roomTitle") || {}).textContent || "",
      scroller: scroller ? { tag: scroller.tagName, id: scroller.id || "", scrollHeight: scroller.scrollHeight, clientHeight: scroller.clientHeight } : null,
      roomsFromList: listRooms().length,
    };
  }

  // 名前しか分からないルームを、タブのクリックで開いて rid を確定させる
  // 実験で確認: 1回のクリックで切り替わらないことがあるため、ハッシュが
  // 「クリック前と違う rid」に変わるまで最大3回クリックを再試行する。
  // 既にそのルームを開いている場合は見出し一致で即確定させる。
  async function openRoomByName(name) {
    const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
    const target = tabs.find((el) => (el.textContent || "").trim().replace(/\s+/g, " ").startsWith(name.slice(0, 20)));
    if (!target) return null;
    const prevRid = ((/rid(\d{3,})/.exec(location.hash || "") || [])[1]) || null;
    if (prevRid) {
      const titleEl = document.querySelector("#_roomTitle") || document.querySelector("h1");
      const cur = titleEl ? titleEl.textContent.trim().replace(/\s+/g, " ") : "";
      if (cur && cur.startsWith(name.slice(0, 20))) return prevRid;
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      target.click();
      for (let i = 0; i < 20; i++) {
        await sleep(400);
        const m = /rid(\d{3,})/.exec(location.hash || "");
        if (m && m[1] !== prevRid) return m[1];
      }
    }
    return null;
  }

  // ---------- 開始時オプションダイアログ (ページ内モーダル) ----------
  const escapeHtml = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  function showOptionsDialog(rooms, defaults) {
    return new Promise((resolve) => {
      const oldModal = document.getElementById("__cwBackupModal");
      if (oldModal) oldModal.remove();
      const modal = document.createElement("div");
      modal.id = "__cwBackupModal";
      modal.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:2147483647;display:flex;align-items:center;justify-content:center;font-family:sans-serif;";
      const roomRows = rooms.map((r, i) => {
        const label = r.rid ? `${escapeHtml(r.name || "(名前不明)")} [rid=${r.rid}]` : `${escapeHtml(r.name || "(名前不明)")} [タブから開く]`;
        return `<label style="display:block;padding:3px 4px;cursor:pointer" data-room-row data-name="${escapeHtml((r.name || "").toLowerCase())}"><input type="checkbox" data-room-check="${i}" checked> ${label}</label>`;
      }).join("");
      modal.innerHTML = `
      <div style="background:#fff;color:#222;width:min(560px,94vw);max-height:88vh;overflow:auto;border-radius:10px;padding:18px 20px;box-shadow:0 10px 40px rgba(0,0,0,.4)">
        <div style="font-size:16px;font-weight:bold;margin-bottom:6px">Chatwork バックアップ設定 <span style="font-size:11px;color:#888">${VERSION_LABEL}</span></div>
        <div style="font-size:12px;color:#666;margin-bottom:10px">バックアップするルームと収集オプションを選んで「開始」を押してください。過去ログは各ルームの最古まで自動で遡ります。</div>
        <div style="font-weight:bold;margin:8px 0 4px">対象ルーム (${rooms.length}件)</div>
        <input type="text" id="__cwRoomFilter" placeholder="ルーム名で絞り込み" style="width:100%;box-sizing:border-box;padding:6px;margin-bottom:6px">
        <div style="margin-bottom:6px">
          <button type="button" id="__cwAll" style="padding:4px 10px">全選択</button>
          <button type="button" id="__cwNone" style="padding:4px 10px">全解除</button>
          <button type="button" id="__cwVisibleOnly" style="padding:4px 10px">表示中のみ選択</button>
        </div>
        <div id="__cwRoomList" style="border:1px solid #ddd;border-radius:6px;max-height:180px;overflow:auto;padding:6px;font-size:13px">${roomRows || "ルームが見つかりません"}</div>
        <div style="font-weight:bold;margin:12px 0 4px">収集オプション</div>
        <div style="font-size:13px;display:grid;grid-template-columns:1fr auto;gap:6px 10px;align-items:center">
          <label>添付ファイルをダウンロードする</label><input type="checkbox" id="__cwOptFiles" ${defaults.includeFiles !== false ? "checked" : ""}>
          <label>メッセージのJSONも出力する</label><input type="checkbox" id="__cwOptJson" ${defaults.includeJson !== false ? "checked" : ""}>
          <label>終了後に元のルームへ戻る</label><input type="checkbox" id="__cwOptRestore" ${defaults.restoreRoom !== false ? "checked" : ""}>
          <label>スクロール後の待機 (ms)</label><input type="number" id="__cwOptWait" value="${defaults.waitMs || 900}" min="300" step="100" style="width:90px">
          <label>最上部で新規が増えない回数で完了とみなす</label><input type="number" id="__cwOptStall" value="${defaults.noNewLimit || 3}" min="1" max="20" style="width:90px">
          <label>最大ループ回数 (安全上限)</label><input type="number" id="__cwOptLoops" value="${defaults.maxLoops || 200}" min="5" style="width:90px">
        </div>
        <div id="__cwDlgError" style="color:#c00;font-size:12px;min-height:16px;margin-top:8px"></div>
        <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:10px">
          <button type="button" id="__cwCancel" style="padding:8px 16px">キャンセル</button>
          <button type="button" id="__cwStart" style="padding:8px 16px;background:#2b7de9;color:#fff;border:none;border-radius:6px;font-weight:bold">この設定で開始</button>
        </div>
      </div>`;
      document.documentElement.appendChild(modal);
      const $ = (id) => modal.querySelector(id);
      $("#__cwRoomFilter").addEventListener("input", (e) => {
        const q = e.target.value.toLowerCase();
        modal.querySelectorAll("[data-room-row]").forEach((row) => {
          row.style.display = row.dataset.name.includes(q) ? "" : "none";
        });
      });
      $("#__cwAll").addEventListener("click", () => modal.querySelectorAll("[data-room-check]").forEach((c) => { c.checked = true; }));
      $("#__cwNone").addEventListener("click", () => modal.querySelectorAll("[data-room-check]").forEach((c) => { c.checked = false; }));
      $("#__cwVisibleOnly").addEventListener("click", () => {
        modal.querySelectorAll("[data-room-row]").forEach((row) => {
          const c = row.querySelector("[data-room-check]");
          if (c) c.checked = row.style.display !== "none";
        });
      });
      const close = (val) => { modal.remove(); resolve(val); };
      $("#__cwCancel").addEventListener("click", () => close(null));
      modal.addEventListener("click", (e) => { if (e.target === modal) close(null); });
      $("#__cwStart").addEventListener("click", () => {
        const selected = [];
        modal.querySelectorAll("[data-room-check]").forEach((c) => {
          if (c.checked) selected.push(rooms[Number(c.dataset.roomCheck)]);
        });
        if (!selected.length) { $("#__cwDlgError").textContent = "ルームを1つ以上選択してください"; return; }
        close({
          rooms: selected,
          options: {
            includeFiles: $("#__cwOptFiles").checked,
            includeJson: $("#__cwOptJson").checked,
            restoreRoom: $("#__cwOptRestore").checked,
            waitMs: Math.max(300, Number($("#__cwOptWait").value) || 900),
            noNewLimit: Math.max(1, Number($("#__cwOptStall").value) || 3),
            maxLoops: Math.max(5, Number($("#__cwOptLoops").value) || 200),
          },
        });
      });
    });
  }

  // ページ右下のランチャー (ポップアップを開かなくても開始できる)
  function ensureLauncher() {
    if (document.getElementById("__cwBackupLauncher")) return;
    const btn = document.createElement("button");
    btn.id = "__cwBackupLauncher";
    btn.textContent = "CWバックアップ";
    btn.style.cssText = "position:fixed;right:14px;bottom:14px;z-index:2147483646;background:#2b7de9;color:#fff;border:none;border-radius:20px;padding:8px 14px;font-size:12px;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.3);opacity:.92";
    btn.addEventListener("click", async () => {
      if (state.running) return;
      const picked = await showOptionsDialog(listRooms(), {});
      if (!picked) return;
      runBackup(picked).catch((e) => logLine(`失敗: ${e.message}`));
    });
    document.documentElement.appendChild(btn);
  }
  ensureLauncher();

  // ---------- 全体実行 ----------
  async function runBackup(payload) {
    if (state.running) return { ok: false, error: "既に実行中です" };
    const rooms = payload.rooms || [];
    if (!rooms.length) return { ok: false, error: "対象ルームがありません" };
    const options = Object.assign({ maxLoops: 200, noNewLimit: 3, waitMs: 900, includeFiles: true, includeJson: true, restoreRoom: true }, payload.options || {});
    const startHash = location.hash;

    state.running = true;
    state.stopRequested = false;
    state.log = [];
    ensureOverlay();
    overlayLogEl.textContent = "";
    const zip = new ZipWriter();
    const summaryRows = [["room_id", "ルーム名", "メッセージ件数", "ファイル候補数", "エラー"]];
    const manifest = { started_at: new Date().toISOString(), source: "chatwork-tab-crawler", rooms: [] };

    try {
      logLine(`Chatwork tab crawler ${VERSION_LABEL}`);
      logLine(`対象ルーム数: ${rooms.length}`);
      for (let i = 0; i < rooms.length; i++) {
        if (state.stopRequested) { logLine("停止しました"); break; }
        let rid = rooms[i].rid ? String(rooms[i].rid) : null;
        if (!rid && rooms[i].name) {
          logLine(`[${i + 1}/${rooms.length}] ${rooms[i].name}: タブをクリックしてルームを開きます`);
          rid = await openRoomByName(rooms[i].name);
          if (!rid) {
            summaryRows.push(["", rooms[i].name, 0, 0, "タブからルームを開けませんでした"]);
            manifest.rooms.push({ rid: "", name: rooms[i].name, messages: 0, files: 0, error: "タブからルームを開けませんでした" });
            continue;
          }
        }
        logLine(`[${i + 1}/${rooms.length}] rid=${rid} を収集中...`);
        setStatus(`[${i + 1}/${rooms.length}] rid=${rid}`);
        const entry = { rid, name: "", messages: 0, files: 0, error: null };
        manifest.rooms.push(entry);
        try {
          const result = await crawlRoom(rid, options, rooms[i].name || "");
          entry.name = result.roomTitle;
          entry.messages = result.messages.length;
          entry.files = result.files.length;
          const folder = `${rid}_${sanitizeName(result.roomTitle, `rid${rid}`)}`;
          zip.addFile(`${folder}/messages.csv`, crawledMessagesToCsv(result.messages));
          if (options.includeJson) zip.addFile(`${folder}/messages.json`, JSON.stringify(result.messages, null, 2));
          await downloadDiscoveredFiles(zip, folder, result.files, options, " ");
          zip.addFile(`${folder}/files.csv`, discoveredFilesToCsv(result.files));
          logLine(`  完了: ${result.roomTitle} / ${result.messages.length}件`);
        } catch (e) {
          entry.error = e.message;
          logLine(`  [error] ${e.message}`);
        }
        summaryRows.push([entry.rid, entry.name, entry.messages, entry.files, entry.error || ""]);
      }
      if (options.restoreRoom && startHash && location.hash !== startHash) {
        location.hash = startHash;
        logLine("元のルームへ戻りました");
        await sleep(800);
      }
      zip.addFile("rooms.csv", toCsv(summaryRows));
      zip.addFile("manifest.json", JSON.stringify(manifest, null, 2));

      const blob = zip.finish();
      const filename = `chatwork-crawl-backup-${timestampForFilename()}.zip`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      state.lastResult = filename;
      setStatus(`完了: ${filename}`);
      logLine(`完了: ${filename} (${blob.size} bytes)`);
      return { ok: true, filename };
    } finally {
      state.running = false;
    }
  }

  function timestampForFilename() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  }

  // ---------- popup からの指令 ----------
  browser.runtime.onMessage.addListener((message) => {
    if (!message || !message.type) return undefined;
    if (message.type === "cw-backup-ping") {
      return Promise.resolve({ ok: true, running: state.running, status: state.status });
    }
    if (message.type === "cw-backup-diagnose") {
      try { return Promise.resolve({ ok: true, diagnosis: diagnose() }); }
      catch (e) { return Promise.resolve({ ok: false, error: e.message }); }
    }
    if (message.type === "cw-backup-list-rooms") {
      return Promise.resolve({ ok: true, rooms: listRooms() });
    }
    if (message.type === "cw-backup-status") {
      return Promise.resolve({ ok: true, running: state.running, status: state.status, log: state.log.slice(-80), lastResult: state.lastResult });
    }
    if (message.type === "cw-backup-stop") {
      state.stopRequested = true;
      return Promise.resolve({ ok: true });
    }
    if (message.type === "cw-backup-start") {
      if (state.running) return Promise.resolve({ ok: false, error: "実行中です" });
      const rooms = (message.rooms && message.rooms.length) ? message.rooms : listRooms();
      if (!rooms.length) return Promise.resolve({ ok: false, error: "ルームが見つかりませんでした" });
      // 開始前にページ内ダイアログで対象ルームと設定を確認する
      return showOptionsDialog(rooms, message.options || {}).then((picked) => {
        if (!picked) return { ok: false, cancelled: true, error: "キャンセルされました" };
        // 非同期で回し、応答は即返す (ポップアップを閉じてもページ側で継続する)
        runBackup(picked).catch((e) => logLine(`失敗: ${e.message}`));
        return { ok: true, started: true, rooms: picked.rooms.length };
      });
    }
    return undefined;
  });
})();
