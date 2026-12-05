/**
 * Reads an Android app file's (APK's) own name and version — the package, versionCode and
 * versionName in its AndroidManifest.xml — so the restaurant till app can be published from Admin
 * without anyone typing a version (2026-12-05, operator: "is there a way i can send the app updates to
 * that main tablet from here" → updates through the PMS).
 *
 * An APK is a zip; its AndroidManifest.xml is in Android's binary XML. Only what is needed is read:
 * the zip's central directory to find that one file, and the first element of the binary XML (the
 * <manifest> element) for its three attributes. Node's own zlib inflates it; no dependency.
 */
import { inflateRawSync } from "node:zlib";
import { ValidationError } from "./errors.js";

export type ApkManifest = { packageName: string; versionCode: number; versionName: string };

const bad = (): never => {
  throw new ValidationError("That file is not an Android app (APK) — pick the app-release.apk the build made");
};

/** One file out of a zip, by name. */
function zipEntry(buf: Buffer, name: string): Buffer | null {
  // The end-of-central-directory record: within the last 64 KB + 22 bytes.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count && p + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) return null;
    const method = buf.readUInt16LE(p + 10);
    const compressed = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const entryName = buf.toString("utf8", p + 46, p + 46 + nameLen);
    if (entryName === name) {
      if (buf.readUInt32LE(local) !== 0x04034b50) return null;
      const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
      const data = buf.subarray(start, start + compressed);
      if (method === 0) return Buffer.from(data);
      if (method === 8) return inflateRawSync(data);
      return null;
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

/** The string pool of a binary XML file. */
function stringPool(xml: Buffer, at: number): string[] {
  const count = xml.readUInt32LE(at + 8);
  const flags = xml.readUInt32LE(at + 16);
  const stringsStart = at + xml.readUInt32LE(at + 20);
  const utf8 = (flags & 0x100) !== 0;
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    let p = stringsStart + xml.readUInt32LE(at + 28 + i * 4);
    if (utf8) {
      // Two lengths (characters, then bytes), each one or two bytes.
      p += xml[p] & 0x80 ? 2 : 1;
      let len = xml[p];
      if (len & 0x80) {
        len = ((len & 0x7f) << 8) | xml[p + 1];
        p += 2;
      } else p += 1;
      out.push(xml.toString("utf8", p, p + len));
    } else {
      let len = xml.readUInt16LE(p);
      if (len & 0x8000) {
        len = ((len & 0x7fff) << 16) | xml.readUInt16LE(p + 2);
        p += 4;
      } else p += 2;
      out.push(xml.toString("utf16le", p, p + len * 2));
    }
  }
  return out;
}

export function readApkManifest(apk: Buffer): ApkManifest {
  if (!Buffer.isBuffer(apk) || apk.length < 100) bad();
  const xml = zipEntry(apk, "AndroidManifest.xml");
  if (!xml || xml.readUInt16LE(0) !== 0x0003) bad();
  let strings: string[] = [];
  let p = xml!.readUInt16LE(2); // the file header's own size
  while (p + 8 <= xml!.length) {
    const type = xml!.readUInt16LE(p);
    const size = xml!.readUInt32LE(p + 4);
    if (type === 0x0001) strings = stringPool(xml!, p);
    if (type === 0x0102) {
      // The first element: <manifest>. After the node header (16 bytes) comes the element's own
      // part: namespace, name, then where its attributes start (counted from there), their size
      // and count.
      const ext = p + 16;
      const attrStart = ext + xml!.readUInt16LE(ext + 8);
      const attrSize = xml!.readUInt16LE(ext + 10);
      const attrCount = xml!.readUInt16LE(ext + 12);
      let packageName = "";
      let versionCode = NaN;
      let versionName = "";
      for (let i = 0; i < attrCount; i++) {
        const a = attrStart + i * attrSize;
        const name = strings[xml!.readUInt32LE(a + 4)] ?? "";
        const raw = xml!.readInt32LE(a + 8);
        const dataType = xml![a + 15];
        const data = xml!.readUInt32LE(a + 16);
        const text = raw >= 0 ? (strings[raw] ?? "") : dataType === 0x03 ? (strings[data] ?? "") : "";
        if (name === "package") packageName = text;
        if (name === "versionCode") versionCode = dataType >= 0x10 && dataType <= 0x1f ? data : Number(text);
        if (name === "versionName") versionName = text || (dataType >= 0x10 && dataType <= 0x1f ? String(data) : "");
      }
      if (!packageName || !Number.isInteger(versionCode) || versionCode <= 0) bad();
      return { packageName, versionCode, versionName: versionName || String(versionCode) };
    }
    if (size <= 0) break;
    p += size;
  }
  return bad();
}
