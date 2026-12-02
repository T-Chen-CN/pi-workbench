/** 将 ws 模块回调的 RawData（string / Buffer / Buffer[] / ArrayBuffer / ArrayBufferView）无损解码为 UTF-8 文本 */
export function decodeWsRawData(raw: unknown): string {
  if (typeof raw === 'string') return raw
  if (Buffer.isBuffer(raw)) return raw.toString('utf8')
  if (Array.isArray(raw)) {
    const chunks: Buffer[] = []
    for (const part of raw) {
      if (Buffer.isBuffer(part)) chunks.push(part)
      else if (part instanceof ArrayBuffer) chunks.push(Buffer.from(part))
      else if (ArrayBuffer.isView(part)) {
        chunks.push(Buffer.from(part.buffer, part.byteOffset, part.byteLength))
      } else {
        chunks.push(Buffer.from(String(part), 'utf8'))
      }
    }
    return Buffer.concat(chunks).toString('utf8')
  }
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString('utf8')
  if (ArrayBuffer.isView(raw)) {
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString('utf8')
  }
  return String(raw)
}
