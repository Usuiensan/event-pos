import { createHash } from "node:crypto";
import iconv from "iconv-lite";
import { parseCanonicalReceiptIr, validateDocument, type ReceiptDocument } from "@event-pos/receipt-ir";

const ESC = 0x1b; const GS = 0x1d; const FS = 0x1c; const LF = 0x0a;
export const ESCPOS_RENDERER_VERSION = "event-pos-escpos-v1";
export const ESCPOS_RENDERER_VERSION_ROTATE180 = "event-pos-escpos-v1-rot180";
export const ESCPOS_ROTATE_PRE_CUT_FEED_LINES = 4;
export const BUILTIN_FONT = { id: "tm-t70ii-cp932", version: 1, sha256: "builtin-tm-t70ii-cp932-v1" } as const;
export const DEFAULT_FINISHING_POLICY = { id: "receipt-partial-cut", version: 2 } as const;

export type EscPosRasterAsset = { assetId: string; version: number; sha256: string; widthDots: number; heightDots: number; rasterBase64: string };
export type EscPosRenderOptions = { rotate180?: boolean };

export class EscPosError extends Error {}

export function bytesSha256(bytes: Uint8Array): string { return createHash("sha256").update(bytes).digest("hex"); }

export function normalizeCp932Text(value: string): string {
  return value.replace(/\r\n?/g, "\n").normalize("NFC").replaceAll("\u00a5", "\\");
}

export function encodeCp932(value: string): Uint8Array {
  const normalized = normalizeCp932Text(value);
  const bytes = iconv.encode(normalized, "cp932");
  if (iconv.decode(bytes, "cp932") !== normalized) throw new EscPosError("CP932非対応文字が含まれています");
  return Uint8Array.from(bytes);
}

function isCp932Encodable(char: string): boolean {
  return iconv.decode(iconv.encode(char, "cp932"), "cp932") === char;
}

// CP932で往復できず印字できない文字を列挙する（保存時検証用）。
export function findCp932UnprintableChars(value: string): string[] {
  const found = new Set<string>();
  for (const char of normalizeCp932Text(value)) if (!isCp932Encodable(char)) found.add(char);
  return [...found];
}

// 印字できない文字を "?" へ置換する（印字時の防御用）。確定記録には原文を保持し、
// 置換は印字データ生成の入口だけで行う。encodeCp932 の厳格な検証は維持する。
export function sanitizeCp932Text(value: string): string {
  let result = "";
  for (const char of normalizeCp932Text(value)) result += isCp932Encodable(char) ? char : "?";
  return result;
}

function charColumns(char: string): number {
  // ¥ (U+00A5) は CP932 では半角1桁 (0x5C) で印字されるため1列として数える。
  const cp = char.codePointAt(0)!;
  return cp <= 0x7f || cp === 0xa5 || (cp >= 0xff61 && cp <= 0xff9f) ? 1 : 2;
}

function columns(value: string): number {
  let result = 0;
  for (const char of value.normalize("NFC")) result += charColumns(char);
  return result;
}

function wrapColumns(value: string, width: number): string[] {
  const lines: string[] = [];
  let line = ""; let lineColumns = 0;
  for (const char of value.normalize("NFC")) {
    const charWidth = charColumns(char);
    if (line && lineColumns + charWidth > width) { lines.push(line); line = ""; lineColumns = 0; }
    line += char; lineColumns += charWidth;
  }
  lines.push(line);
  return lines;
}

function rowText(left: string, right: string): string {
  const rightColumns = columns(right);
  const padding = 32 - columns(left) - rightColumns;
  if (padding >= 1) return `${left}${" ".repeat(padding)}${right}`;
  if (rightColumns >= 32) throw new EscPosError("2列が384 dotsの内容幅を超えています");
  // 左側が右側と同居できない場合は切り捨てず折り返し、右側は最終行の右端にそろえる。
  const lines = wrapColumns(left, 32);
  const last = lines.pop()!;
  const lastLineWidth = 32 - rightColumns - 1;
  if (columns(last) <= lastLineWidth) {
    lines.push(`${last}${" ".repeat(32 - columns(last) - rightColumns)}${right}`);
  } else if (lastLineWidth >= 2) {
    const tail = wrapColumns(last, lastLineWidth);
    const tailLast = tail.pop()!;
    lines.push(...tail, `${tailLast}${" ".repeat(32 - columns(tailLast) - rightColumns)}${right}`);
  } else {
    lines.push(last, `${" ".repeat(32 - rightColumns)}${right}`);
  }
  return lines.join("\n");
}

function qrBytes(dataValue: string, moduleSize: number, errorCorrection: "L" | "M" | "Q" | "H"): Uint8Array {
  const data = new TextEncoder().encode(dataValue);
  if (!data.length || data.length > 7089 || moduleSize < 1 || moduleSize > 8) throw new EscPosError("QR引数が範囲外です");
  const error = { L: 48, M: 49, Q: 50, H: 51 }[errorCorrection]; const length = data.length + 3;
  return Uint8Array.from([
    GS, 0x28, 0x6b, 0x04, 0x00, 0x31, 0x41, 0x32, 0x00,
    GS, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x43, moduleSize,
    GS, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x45, error,
    GS, 0x28, 0x6b, length & 0xff, (length >> 8) & 0xff, 0x31, 0x50, 0x30, ...data,
    GS, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x51, 0x30, LF,
  ]);
}

function code128DataBytes(value: string): number[] {
  // 4桁以上の数字列はコードセットCへ切り替えて桁を半分に圧縮する（横幅対策）。
  // コードセットCのデータは、数字ペアを 0〜99 のバイナリ値1バイトで送る（GS k 仕様）。
  let prefix = "";
  let rest = value;
  if (/^\{[ABC]/.test(value)) { prefix = value.slice(0, 2); rest = value.slice(2); }
  const bytes: number[] = [];
  const pushText = (text: string) => { for (const char of text) bytes.push(char.charCodeAt(0)); };
  pushText(prefix || "{B");
  let inC = prefix === "{C";
  let i = 0;
  while (i < rest.length) {
    let j = i;
    while (j < rest.length && rest.charAt(j) >= "0" && rest.charAt(j) <= "9") j++;
    const run = j - i;
    if (run >= 4) {
      let start = i;
      if (run % 2 === 1) {
        if (inC) { pushText("{B"); inC = false; }
        pushText(rest.slice(start, start + 1)); start += 1;
      }
      if (!inC) { pushText("{C"); inC = true; }
      for (let k = start; k < j; k += 2) bytes.push(Number(rest.slice(k, k + 2)));
      i = j;
    } else {
      if (inC) { pushText("{B"); inC = false; }
      pushText(rest.slice(i, i + 1));
      i += 1;
    }
  }
  return bytes;
}

export function encodeBarcode(value: string, options: { type?: "code128" | "itf" | "ean13"; width?: number; height?: number; hri?: "none" | "above" | "below" | "both" } = {}): Uint8Array {
  const width = options.width ?? 3; const height = options.height ?? 96; const hri = options.hri ?? "below";
  if (!Number.isSafeInteger(width) || width < 2 || width > 6 || !Number.isSafeInteger(height) || height < 1 || height > 255) throw new EscPosError("barcode引数が範囲外です");
  const hriValue = { none: 0, above: 1, below: 2, both: 3 }[hri];
  if (options.type === "ean13") {
    if (!/^\d{13}$/.test(value)) throw new EscPosError("EAN-13データが不正です");
    const checksum = value.slice(0, 12).split("").reduce((sum, digit, index) => sum + Number(digit) * (index % 2 === 0 ? 1 : 3), 0);
    if ((10 - (checksum % 10)) % 10 !== Number(value[12])) throw new EscPosError("EAN-13チェックデジットが不正です");
    const data = Uint8Array.from(Buffer.from(value.slice(0, 12), "ascii"));
    return Uint8Array.from([ESC, 0x61, 1, GS, 0x48, hriValue, GS, 0x77, width, GS, 0x68, height, GS, 0x6b, 67, data.length, ...data, LF, ESC, 0x61, 0]);
  }
  if (options.type === "itf") {
    if (!/^[0-9]+$/.test(value) || value.length % 2 !== 0 || value.length > 255) throw new EscPosError("ITFデータが不正です");
    const data = Uint8Array.from(Buffer.from(value, "ascii"));
    return Uint8Array.from([ESC, 0x61, 1, GS, 0x48, hriValue, GS, 0x77, width, GS, 0x68, height, GS, 0x6b, 70, data.length, ...data, LF, ESC, 0x61, 0]);
  }
  const data = Uint8Array.from(code128DataBytes(value));
  if (!value || Buffer.from(value, "ascii").toString("ascii") !== value || data.length > 255) throw new EscPosError("Code 128データが不正です");
  return Uint8Array.from([ESC, 0x61, 1, GS, 0x48, hriValue, GS, 0x77, width, GS, 0x68, height, GS, 0x6b, 73, data.length, ...data, LF, ESC, 0x61, 0]);
}

function reverseBits(value: number): number {
  return ((value & 1) << 7) | ((value & 2) << 5) | ((value & 4) << 3) | ((value & 8) << 1) | ((value & 0x10) >> 1) | ((value & 0x20) >> 3) | ((value & 0x40) >> 5) | ((value & 0x80) >> 7);
}

function rasterBytes(asset: EscPosRasterAsset, requestedWidth: number, rotate180 = false): Uint8Array {
  if (requestedWidth !== asset.widthDots || requestedWidth > 384 || asset.widthDots > 416 || asset.heightDots < 1 || asset.heightDots > 4096) throw new EscPosError(`画像assetの寸法が不正です: ${asset.assetId}`);
  const raster = Uint8Array.from(Buffer.from(asset.rasterBase64, "base64")); const widthBytes = Math.ceil(asset.widthDots / 8);
  if (raster.length !== widthBytes * asset.heightDots || bytesSha256(raster) !== asset.sha256) throw new EscPosError(`画像assetのhashまたは長さが不正です: ${asset.assetId}`);
  const outputRaster = rotate180 ? Uint8Array.from(raster, (_value, index) => reverseBits(raster[raster.length - index - 1]!)) : raster;
  return Uint8Array.from([ESC, 0x61, 1, GS, 0x76, 0x30, 0, widthBytes & 0xff, (widthBytes >> 8) & 0xff, asset.heightDots & 0xff, (asset.heightDots >> 8) & 0xff, ...outputRaster, LF, ESC, 0x61, 0]);
}

function append(parts: number[], bytes: Uint8Array): void { parts.push(...bytes); }

export function receiptDocumentToEscPos(sourceDocument: ReceiptDocument, assets: readonly EscPosRasterAsset[] = [], options: EscPosRenderOptions = {}): Uint8Array {
  validateDocument(sourceDocument);
  // 印字できない文字は折り返し計算より前に "?" へ置換し、印字データ生成の例外で
  // 業務トランザクション（会計確定・精算）を巻き戻さないようにする。
  const document: ReceiptDocument = { ...sourceDocument, nodes: sourceDocument.nodes.map((node) => {
    if (node.kind === "text") return { ...node, value: sanitizeCp932Text(node.value) };
    if (node.kind === "row") return { ...node, left: sanitizeCp932Text(node.left), right: sanitizeCp932Text(node.right) };
    return node;
  }) };
  const assetsById = new Map(assets.map((asset) => [asset.assetId, asset])); const output: number[] = [];
  if (options.rotate180) {
    type State = { align: "left" | "center" | "right"; bold: boolean; underline: boolean; invert: boolean; width: 1 | 2; height: 1 | 2 };
    type Segment = { state: State; node: Exclude<typeof document.nodes[number], { kind: "reset" | "cut" | "align" | "emphasis" | "size" }> };
    const state: State = { align: "left", bold: false, underline: false, invert: false, width: 1, height: 1 };
    const first: number[] = []; const last: number[] = []; const segments: Segment[] = [];
    const copyState = (): State => ({ ...state });
    const appendState = (target: number[], value: State): void => {
      target.push(ESC, 0x61, { left: 0, center: 1, right: 2 }[value.align]);
      target.push(ESC, 0x45, value.bold ? 1 : 0, ESC, 0x2d, value.underline ? 1 : 0, FS, 0x2d, value.underline ? 1 : 0, GS, 0x42, value.invert ? 1 : 0);
      target.push(GS, 0x21, ((value.width - 1) << 4) | (value.height - 1));
    };
    for (const node of document.nodes) {
      if (node.kind === "reset") { first.push(ESC, 0x40, ESC, 0x33, 24, ESC, 0x52, 8, FS, 0x43, 1, FS, 0x26); continue; }
      if (node.kind === "cut") { if (node.mode === "partial") last.push(ESC, 0x69); else if (node.mode === "partial3") last.push(ESC, 0x6d); continue; }
      if (node.kind === "align") { state.align = node.value; continue; }
      if (node.kind === "emphasis") { state.bold = node.bold; state.underline = node.underline; state.invert = node.invert; continue; }
      if (node.kind === "size") { state.width = node.width; state.height = node.height; continue; }
      const rowLines = node.kind === "row" ? rowText(node.left, node.right).split("\n") : undefined;
      if (rowLines && rowLines.length > 1) {
        // 折り返したrowは行ごとにsegmentへ分け、回転時の行順反転へ追随させる。
        for (const value of rowLines) segments.push({ state: copyState(), node: { kind: "text", value } });
      } else if (node.kind === "text" && node.value.includes("\n")) {
        for (const value of node.value.split("\n")) segments.push({ state: copyState(), node: { kind: "text", value } });
      } else segments.push({ state: copyState(), node });
    }
    const endsWithCut = document.nodes.at(-1)?.kind === "cut";
    output.push(...first, ESC, 0x7b, 1);
    for (const segment of segments.reverse()) {
      const bytes: number[] = []; appendState(bytes, segment.state);
      const node = segment.node;
      switch (node.kind) {
        case "text": append(bytes, encodeCp932(node.value)); bytes.push(LF); break;
        case "row": append(bytes, encodeCp932(rowText(node.left, node.right))); bytes.push(LF); break;
        case "rule": append(bytes, encodeCp932((node.style === "double" ? "=" : "-").repeat(32))); bytes.push(LF); break;
        case "feed": bytes.push(...new Array<number>(node.lines).fill(LF)); break;
        case "image": { const asset = assetsById.get(node.assetId); if (!asset) throw new EscPosError(`画像assetがありません: ${node.assetId}`); append(bytes, rasterBytes(asset, node.widthDots, true)); break; }
        case "qr": bytes.push(ESC, 0x61, 1); append(bytes, qrBytes(node.data, node.moduleSize, node.errorCorrection)); bytes.push(ESC, 0x61, 0); break;
        case "barcode": append(bytes, encodeBarcode(node.value, { type: node.format ?? "code128", width: node.width, height: node.height, hri: node.hri })); break;
      }
      output.push(...bytes);
    }
    output.push(...(endsWithCut ? new Array<number>(ESCPOS_ROTATE_PRE_CUT_FEED_LINES).fill(LF) : []), ...last);
    return Uint8Array.from(output);
  }
  for (const node of document.nodes) {
    switch (node.kind) {
      case "reset": output.push(ESC, 0x40, ESC, 0x33, 24, ESC, 0x52, 8, FS, 0x43, 1, FS, 0x26); break;
      case "text": append(output, encodeCp932(node.value)); output.push(LF); break;
      case "align": output.push(ESC, 0x61, { left: 0, center: 1, right: 2 }[node.value]); break;
      case "emphasis": output.push(ESC, 0x45, node.bold ? 1 : 0, ESC, 0x2d, node.underline ? 1 : 0, FS, 0x2d, node.underline ? 1 : 0, GS, 0x42, node.invert ? 1 : 0); break;
      case "size": output.push(GS, 0x21, ((node.width - 1) << 4) | (node.height - 1)); break;
      case "row": append(output, encodeCp932(rowText(node.left, node.right))); output.push(LF); break;
      case "rule": append(output, encodeCp932((node.style === "double" ? "=" : "-").repeat(32))); output.push(LF); break;
      case "feed": output.push(...new Array<number>(node.lines).fill(LF)); break;
      case "image": { const asset = assetsById.get(node.assetId); if (!asset) throw new EscPosError(`画像assetがありません: ${node.assetId}`); append(output, rasterBytes(asset, node.widthDots)); break; }
      case "qr": output.push(ESC, 0x61, 1); append(output, qrBytes(node.data, node.moduleSize, node.errorCorrection)); output.push(ESC, 0x61, 0); break;
      case "barcode": append(output, encodeBarcode(node.value, { type: node.format ?? "code128", width: node.width, height: node.height, hri: node.hri })); break;
      case "cut": if (node.mode === "partial") output.push(ESC, 0x69); else if (node.mode === "partial3") output.push(ESC, 0x6d); break;
    }
  }
  return Uint8Array.from(output);
}

export function canonicalIrToEscPos(source: string, assets: readonly EscPosRasterAsset[] = [], options: EscPosRenderOptions = {}): Uint8Array {
  return receiptDocumentToEscPos(parseCanonicalReceiptIr(source), assets, options);
}
