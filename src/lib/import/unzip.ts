// A ZIP reader for "Import notes": a Google Takeout download, a NotezZz
// export, a zipped folder of Markdown files.
//
// It reads the archive where it lies. A Takeout with years of pictures runs
// to gigabytes, and the file the user picked is a handle, not bytes: only
// the list of entries at the end is read up front, and an entry's own bytes
// when someone asks for them. Compressed entries go through the browser's
// own inflate (DecompressionStream), so there is no library to carry.

export interface ZipFile {
  /** Forward-slash path inside the archive. */
  name: string;
  /** Size once unpacked. */
  size: number;
  /** When the entry was last changed (its DOS stamp, read as local time). */
  modified: number;
  bytes(): Promise<Uint8Array>;
}

const EOCD = 0x06054b50;
const EOCD64 = 0x06064b50;
const EOCD64_LOCATOR = 0x07064b50;
const CENTRAL = 0x02014b50;

async function slice(blob: Blob, from: number, to: number): Promise<DataView> {
  return new DataView(await blob.slice(from, to).arrayBuffer());
}

function u64(view: DataView, at: number): number {
  return Number(view.getBigUint64(at, true));
}

function dosTime(date: number, time: number): number {
  if (!date) return 0;
  return new Date(
    1980 + (date >> 9),
    ((date >> 5) & 15) - 1,
    date & 31,
    time >> 11,
    (time >> 5) & 63,
    (time & 31) * 2
  ).getTime();
}

async function inflate(packed: Blob): Promise<Uint8Array> {
  const stream = packed.stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export class NotAZip extends Error {}

/** The entries of a ZIP (directories left out). Throws NotAZip for anything else. */
export async function openZip(blob: Blob): Promise<ZipFile[]> {
  // The end record sits in the last 22 bytes, before a comment of up to 64 KB.
  const tailFrom = Math.max(0, blob.size - (22 + 0xffff + 20));
  const tail = await slice(blob, tailFrom, blob.size);
  let end = -1;
  for (let i = tail.byteLength - 22; i >= 0; i--) {
    if (tail.getUint32(i, true) === EOCD) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new NotAZip('no end record');

  let count = tail.getUint16(end + 10, true);
  let dirSize = tail.getUint32(end + 12, true);
  let dirAt = tail.getUint32(end + 16, true);
  // Past 4 GB or 65535 entries those fields are full, and the real numbers
  // are in the ZIP64 record the locator before this one points to.
  if (count === 0xffff || dirSize === 0xffffffff || dirAt === 0xffffffff) {
    const loc = end - 20;
    if (loc < 0 || tail.getUint32(loc, true) !== EOCD64_LOCATOR) throw new NotAZip('no zip64 locator');
    const at = u64(tail, loc + 8);
    const rec = await slice(blob, at, at + 56);
    if (rec.getUint32(0, true) !== EOCD64) throw new NotAZip('no zip64 record');
    count = u64(rec, 32);
    dirSize = u64(rec, 40);
    dirAt = u64(rec, 48);
  }

  const dir = await slice(blob, dirAt, dirAt + dirSize);
  const utf8 = new TextDecoder('utf-8');
  const files: ZipFile[] = [];
  let p = 0;
  for (let n = 0; n < count && p + 46 <= dir.byteLength; n++) {
    if (dir.getUint32(p, true) !== CENTRAL) throw new NotAZip('bad directory');
    const method = dir.getUint16(p + 10, true);
    const time = dir.getUint16(p + 12, true);
    const date = dir.getUint16(p + 14, true);
    let packed = dir.getUint32(p + 20, true);
    let size = dir.getUint32(p + 24, true);
    const nameLen = dir.getUint16(p + 28, true);
    const extraLen = dir.getUint16(p + 30, true);
    const commentLen = dir.getUint16(p + 32, true);
    let at = dir.getUint32(p + 42, true);
    const name = utf8.decode(new Uint8Array(dir.buffer, dir.byteOffset + p + 46, nameLen));

    // ZIP64: whichever of the three is full stands, in this order, in the
    // extra field with id 1.
    let e = p + 46 + nameLen;
    const extraEnd = e + extraLen;
    while (e + 4 <= extraEnd) {
      const id = dir.getUint16(e, true);
      const len = dir.getUint16(e + 2, true);
      if (id === 1) {
        let q = e + 4;
        if (size === 0xffffffff) (size = u64(dir, q)), (q += 8);
        if (packed === 0xffffffff) (packed = u64(dir, q)), (q += 8);
        if (at === 0xffffffff) at = u64(dir, q);
      }
      e += 4 + len;
    }
    p = extraEnd + commentLen;

    if (name.endsWith('/')) continue;
    const headerAt = at;
    const packedSize = packed;
    files.push({
      name,
      size,
      modified: dosTime(date, time),
      async bytes() {
        // The local header repeats the name and has an extra field of its
        // own length; the data starts after both.
        const head = await slice(blob, headerAt, headerAt + 30);
        const from = headerAt + 30 + head.getUint16(26, true) + head.getUint16(28, true);
        const data = blob.slice(from, from + packedSize);
        if (method === 0) return new Uint8Array(await data.arrayBuffer());
        if (method === 8) return inflate(data);
        throw new Error(`ZIP method ${method} is not supported`);
      },
    });
  }
  return files;
}
