"use strict";
/*
 * 依存なしの最小 ZIP ライター (無圧縮 STORE 方式)。
 * バックアップ用途ではファイル数が多くても確実に書けることを優先し、
 * 圧縮はブラウザ/OS側の展開に任せる。UTF-8ファイル名フラグを立てる。
 */
class ZipWriter {
  constructor() {
    this.entries = [];
    this.chunks = [];
    this.offset = 0;
  }

  static crc32(uint8) {
    if (!ZipWriter._table) {
      const table = new Uint32Array(256);
      for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        table[n] = c >>> 0;
      }
      ZipWriter._table = table;
    }
    let crc = 0xffffffff;
    for (let i = 0; i < uint8.length; i++) {
      crc = ZipWriter._table[(crc ^ uint8[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  /** data: string | Uint8Array */
  addFile(name, data) {
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    const nameBytes = new TextEncoder().encode(name);
    const crc = ZipWriter.crc32(bytes);
    const localOffset = this.offset;

    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // UTF-8 filename flag
    local.setUint16(8, 0, true); // STORE
    local.setUint16(10, 0, true);
    local.setUint16(12, 0x21, true); // 1980-01-01
    local.setUint32(14, crc, true);
    local.setUint32(18, bytes.length, true);
    local.setUint32(22, bytes.length, true);
    local.setUint16(26, nameBytes.length, true);
    local.setUint16(28, 0, true);

    this.chunks.push(new Uint8Array(local.buffer), nameBytes, bytes);
    this.offset += 30 + nameBytes.length + bytes.length;
    this.entries.push({ nameBytes, crc, size: bytes.length, localOffset });
  }

  finish() {
    const centralStart = this.offset;
    for (const e of this.entries) {
      const central = new DataView(new ArrayBuffer(46));
      central.setUint32(0, 0x02014b50, true);
      central.setUint16(4, 20, true);
      central.setUint16(6, 20, true);
      central.setUint16(8, 0x0800, true);
      central.setUint16(10, 0, true);
      central.setUint16(12, 0, true);
      central.setUint16(14, 0x21, true);
      central.setUint32(16, e.crc, true);
      central.setUint32(20, e.size, true);
      central.setUint32(24, e.size, true);
      central.setUint16(28, e.nameBytes.length, true);
      central.setUint32(42, e.localOffset, true);
      this.chunks.push(new Uint8Array(central.buffer), e.nameBytes);
      this.offset += 46 + e.nameBytes.length;
    }
    const centralSize = this.offset - centralStart;
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, this.entries.length, true);
    end.setUint16(10, this.entries.length, true);
    end.setUint32(12, centralSize, true);
    end.setUint32(16, centralStart, true);
    this.chunks.push(new Uint8Array(end.buffer));
    return new Blob(this.chunks, { type: "application/zip" });
  }
}

function sanitizeName(name, fallback = "unnamed") {
  if (!name || !String(name).trim()) return fallback;
  const s = String(name).replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim();
  return (s.length > 80 ? s.slice(0, 80) : s) || fallback;
}
