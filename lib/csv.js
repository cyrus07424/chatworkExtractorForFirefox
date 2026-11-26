"use strict";
/*
 * Excel でそのまま開ける CSV (UTF-8 BOM付き) への変換。
 * 列は Playwright 版 DownloadAllChatLogs の Excel 出力に合わせる:
 * mid / index / 投稿者 / 本文 / 投稿時間 / deleted / bookmarked
 */
function toCsv(rows) {
  const esc = (v) => {
    if (v === null || v === undefined) return "";
    const s = String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return "\uFEFF" + rows.map((r) => r.map(esc).join(",")).join("\r\n") + "\r\n";
}

function epochToText(sec) {
  if (!sec) return "";
  const d = new Date(sec * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** クローリングで集めたメッセージ (Map値の配列) → CSV */
function crawledMessagesToCsv(messages) {
  const rows = [["mid", "index", "投稿者", "本文", "投稿時間", "deleted", "bookmarked"]];
  for (const m of messages) {
    rows.push([
      m.mid,
      m.index === null || m.index === undefined ? "" : m.index,
      m.userName || "",
      m.body || "",
      m.tm ? epochToText(m.tm) : "",
      m.deleted === null || m.deleted === undefined ? "" : m.deleted,
      m.bookmarked === null || m.bookmarked === undefined ? "" : m.bookmarked,
    ]);
  }
  return toCsv(rows);
}

function discoveredFilesToCsv(files) {
  const rows = [["message_id", "ファイル名/ラベル", "URL", "ローカル保存先", "状態"]];
  for (const f of files) {
    rows.push([f.mid || "", f.label || "", f.url || "", f.localPath || "", f.status || ""]);
  }
  return toCsv(rows);
}
