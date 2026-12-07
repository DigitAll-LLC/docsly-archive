// A streaming ZIP writer: stored entries only, UTF-8 names, ZIP64 when a size or an offset needs it.
// Each file's CRC-32 and size are known in advance (they come from the archive's own directory), so
// local headers carry them and no data descriptors are needed. The bytes are checked against both as
// they stream through, by the reader that supplies them.

const VERSION_ZIP64 = 45;
const VERSION_DEFAULT = 20;
const MADE_BY_UNIX = 3 << 8;
const UTF8_FLAG = 0x0800;
const MAX32 = 0xffffffff;
const MAX16 = 0xffff;

class Bytes {
  constructor(size) {
    this.buffer = new Uint8Array(size);
    this.view = new DataView(this.buffer.buffer);
    this.at = 0;
  }

  u16(v) { this.view.setUint16(this.at, v, true); this.at += 2; return this; }
  u32(v) { this.view.setUint32(this.at, v, true); this.at += 4; return this; }
  u64(v) { this.view.setBigUint64(this.at, BigInt(v), true); this.at += 8; return this; }
  raw(b) { this.buffer.set(b, this.at); this.at += b.length; return this; }
}

function dosDateTime(ms) {
  const d = new Date(ms);
  if (!Number.isFinite(ms) || d.getFullYear() < 1980) return { time: 0, date: (1 << 5) | 1 };
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2),
    date: ((Math.min(d.getFullYear(), 2107) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  };
}

const encoder = new TextEncoder();

/**
 * @param items   { path: string[], size, crc, modified (ms), open(): ReadableStream<Uint8Array> } for
 *                files, and { path: string[], directory: true, modified } for directories
 * @param sink    { write(Uint8Array): Promise<void> }
 */
export async function writeZip(items, sink, onProgress) {
  const central = [];
  let offset = 0;
  let done = 0;
  const total = items.reduce((s, i) => s + (i.directory ? 0 : i.size), 0);

  const emit = async (bytes) => {
    await sink.write(bytes);
    offset += bytes.length;
  };

  for (const item of items) {
    const name = encoder.encode(item.path.join('/') + (item.directory ? '/' : ''));
    const size = item.directory ? 0 : item.size;
    const crc = item.directory ? 0 : item.crc;
    const localOffset = offset;
    const bigSize = size >= MAX32;
    const { time, date } = dosDateTime(item.modified);

    const localExtra = bigSize ? 4 + 16 : 0;
    const local = new Bytes(30 + name.length + localExtra)
      .u32(0x04034b50).u16(bigSize ? VERSION_ZIP64 : VERSION_DEFAULT).u16(UTF8_FLAG).u16(0)
      .u16(time).u16(date).u32(crc)
      .u32(bigSize ? MAX32 : size).u32(bigSize ? MAX32 : size)
      .u16(name.length).u16(localExtra).raw(name);
    if (bigSize) local.u16(0x0001).u16(16).u64(size).u64(size);
    await emit(local.buffer);

    if (!item.directory) {
      let written = 0;
      const reader = item.open().getReader();
      for (;;) {
        const { done: end, value } = await reader.read();
        if (end) break;
        await emit(value);
        written += value.length;
        done += value.length;
        onProgress?.(done, total);
      }
      if (written !== size) throw new Error(`${item.path.join('/')}: expected ${size} bytes, got ${written}`);
    }
    central.push({ name, size, crc, time, date, localOffset, directory: !!item.directory });
  }

  const directoryOffset = offset;
  for (const c of central) {
    const bigSize = c.size >= MAX32;
    const bigOffset = c.localOffset >= MAX32;
    const extraLength = bigSize || bigOffset ? 4 + (bigSize ? 16 : 0) + (bigOffset ? 8 : 0) : 0;
    const attributes = c.directory ? ((0o40755 << 16) | 0x10) : (0o100644 << 16);
    const record = new Bytes(46 + c.name.length + extraLength)
      .u32(0x02014b50).u16(MADE_BY_UNIX | VERSION_ZIP64).u16(extraLength ? VERSION_ZIP64 : VERSION_DEFAULT)
      .u16(UTF8_FLAG).u16(0).u16(c.time).u16(c.date).u32(c.crc)
      .u32(bigSize ? MAX32 : c.size).u32(bigSize ? MAX32 : c.size)
      .u16(c.name.length).u16(extraLength).u16(0).u16(0).u16(0).u32(attributes >>> 0)
      .u32(bigOffset ? MAX32 : c.localOffset).raw(c.name);
    if (extraLength) {
      record.u16(0x0001).u16(extraLength - 4);
      if (bigSize) record.u64(c.size).u64(c.size);
      if (bigOffset) record.u64(c.localOffset);
    }
    await emit(record.buffer);
  }
  const directorySize = offset - directoryOffset;

  const zip64 = central.length >= MAX16 || directoryOffset >= MAX32 || directorySize >= MAX32;
  if (zip64) {
    const recordOffset = offset;
    await emit(new Bytes(56)
      .u32(0x06064b50).u64(44).u16(MADE_BY_UNIX | VERSION_ZIP64).u16(VERSION_ZIP64).u32(0).u32(0)
      .u64(central.length).u64(central.length).u64(directorySize).u64(directoryOffset).buffer);
    await emit(new Bytes(20).u32(0x07064b50).u32(0).u64(recordOffset).u32(1).buffer);
  }
  await emit(new Bytes(22)
    .u32(0x06054b50).u16(0).u16(0)
    .u16(zip64 ? MAX16 : central.length).u16(zip64 ? MAX16 : central.length)
    .u32(zip64 ? MAX32 : directorySize).u32(zip64 ? MAX32 : directoryOffset).u16(0).buffer);
}
