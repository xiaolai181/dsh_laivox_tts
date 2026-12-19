import { createHash, getRandomValues, subtle } from 'node:crypto'
import { open, stat } from 'node:fs/promises'

const PLAIN_MAGIC = 'LAIVOXAR'
const ENC_MAGIC = 'LAIVOXE1'
const MAGIC_BYTES = 8
const LENGTH_FIELD_BYTES = 4
export const PLAIN_HEADER_SIZE = MAGIC_BYTES + LENGTH_FIELD_BYTES
export const ENC_HEADER_SIZE = MAGIC_BYTES + LENGTH_FIELD_BYTES
export const LAIVOX_ARCHIVE_FORMAT = 'laivox-archive'
export const LAIVOX_ENC_FORMAT = 'laivox-archive-enc'
export const LAIVOX_ENC_ALG = 'A256GCM-CHUNKED'
export const ARCHIVE_LAIVOX_MAX_BYTES = 256 * 1024 * 1024
const VALID_B64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u

function decodeBase64Strict(value) {
  if (typeof value !== 'string' || !value || value.length % 4 !== 0 || !VALID_B64.test(value)) {
    throw new Error('ARCHIVE_CORRUPT')
  }
  return Buffer.from(value, 'base64')
}

const MIN_CHUNK_SIZE = 64 * 1024
const DEFAULT_CHUNK_SIZE = 1024 * 1024
const MAX_CHUNK_SIZE = 16 * 1024 * 1024
const MAX_ENC_HEADER_BYTES = 64 * 1024
const MAX_PLAIN_MANIFEST_BYTES = 20 * 1024 * 1024
const GCM_TAG_BYTES = 16
const MAX_CHUNK_COUNT = 2 ** 32 - 1

const PEPPERS = {
  1: Buffer.from('b3a1f0c97d2e4486a5d0713e9c28bf65e41d7a03c96f58b2d104e7a9386cf2d1', 'hex'),
}

function u32be(n) {
  const out = Buffer.alloc(4)
  out.writeUInt32BE(n >>> 0, 0)
  return out
}

function expectedChunkCount(plainSize, chunkSize) {
  return Math.max(1, Math.ceil(plainSize / chunkSize))
}

function pepperFor(encVersion) {
  const pepper = PEPPERS[encVersion]
  if (!pepper) throw new Error('ARCHIVE_UNSUPPORTED')
  return pepper
}

export function ownerTagFor(ownerKey = 'public', encVersion = 1) {
  const pepper = pepperFor(encVersion)
  const digest = createHash('sha256')
    .update(pepper)
    .update(Buffer.from(`owner-tag/v${encVersion}|`, 'utf8'))
    .update(Buffer.from(ownerKey, 'utf8'))
    .digest()
  return digest.subarray(0, 16).toString('base64')
}

async function deriveFileKey(ownerKey, encVersion, salt) {
  const base = await subtle.importKey('raw', pepperFor(encVersion), 'HKDF', false, ['deriveKey'])
  return subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt,
      info: Buffer.from(`laivox-archive/v${encVersion}|${ownerKey}`, 'utf8'),
    },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

export function sniffLaivoxArchive(buf) {
  if (!buf || buf.byteLength < MAGIC_BYTES) return 'unknown'
  const head = Buffer.from(buf.buffer, buf.byteOffset, MAGIC_BYTES).toString('ascii')
  if (head === ENC_MAGIC) return 'encrypted'
  if (head === PLAIN_MAGIC) return 'legacy'
  return 'unknown'
}

export function validateAudioEntriesInBounds(manifest, binaryLength) {
  const lists = [manifest?.audio ?? [], manifest?.narrationAudio ?? []]
  const ranges = []
  let total = 0
  for (const list of lists) {
    if (list.length > 50_000) throw new Error('ARCHIVE_TOO_LARGE')
    for (const entry of list) {
      const offset = entry?.offset
      const length = entry?.length
      if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0) {
        throw new Error('ARCHIVE_CORRUPT')
      }
      if (offset + length > binaryLength || offset + length < offset) {
        throw new Error('ARCHIVE_CORRUPT')
      }
      total += length
      if (!Number.isSafeInteger(total) || total > binaryLength) throw new Error('ARCHIVE_CORRUPT')
      ranges.push({ offset, end: offset + length })
    }
  }
  ranges.sort((a, b) => a.offset - b.offset || a.end - b.end)
  for (let i = 1; i < ranges.length; i++) {
    if (ranges[i].offset < ranges[i - 1].end) throw new Error('ARCHIVE_CORRUPT')
  }
}

export function encodeLaivoxArchive(manifest, orderedBuffers = []) {
  const manifestBuf = Buffer.from(JSON.stringify(manifest), 'utf8')
  const header = Buffer.alloc(PLAIN_HEADER_SIZE)
  header.write(PLAIN_MAGIC, 0, MAGIC_BYTES, 'ascii')
  header.writeUInt32LE(manifestBuf.length, MAGIC_BYTES)
  return Buffer.concat([header, manifestBuf, ...orderedBuffers.map(b => Buffer.from(b))])
}

function parseValidatedManifest(manifestBytes, binaryLength) {
  let manifest
  try {
    manifest = JSON.parse(manifestBytes.toString('utf8'))
  } catch {
    throw new Error('ARCHIVE_INVALID')
  }
  if (!manifest || manifest.format !== LAIVOX_ARCHIVE_FORMAT) throw new Error('ARCHIVE_INVALID')
  if (!Number.isInteger(manifest.version) || manifest.version < 1 || manifest.version > 2) throw new Error('ARCHIVE_UNSUPPORTED')
  if (!Array.isArray(manifest.chapters) || !Array.isArray(manifest.audio)) throw new Error('ARCHIVE_INVALID')
  for (const field of ['narrationVersions', 'narrationSourceSnapshots', 'narrationAudio']) {
    if (manifest[field] !== undefined && !Array.isArray(manifest[field])) throw new Error('ARCHIVE_INVALID')
  }
  validateAudioEntriesInBounds(manifest, binaryLength)
  return manifest
}

export function parseLaivoxArchive(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
  if (buf.length < PLAIN_HEADER_SIZE) throw new Error('ARCHIVE_INVALID')
  if (buf.toString('ascii', 0, MAGIC_BYTES) !== PLAIN_MAGIC) throw new Error('ARCHIVE_INVALID')
  const manifestLen = buf.readUInt32LE(MAGIC_BYTES)
  if (manifestLen < 2 || manifestLen > MAX_PLAIN_MANIFEST_BYTES) throw new Error('ARCHIVE_CORRUPT')
  const binaryStart = PLAIN_HEADER_SIZE + manifestLen
  if (buf.length < binaryStart) throw new Error('ARCHIVE_CORRUPT')
  const binaryLength = buf.length - binaryStart
  const manifest = parseValidatedManifest(buf.subarray(PLAIN_HEADER_SIZE, binaryStart), binaryLength)
  const audioBlobs = manifest.audio.map(entry => ({
    entry,
    data: buf.subarray(binaryStart + entry.offset, binaryStart + entry.offset + entry.length),
  }))
  return { manifest, binaryStart, audioBlobs }
}

async function readExactFromHandle(fh, buffer, offset, length, position) {
  let done = 0
  while (done < length) {
    const { bytesRead } = await fh.read(buffer, offset + done, length - done, position + done)
    if (!bytesRead) throw new Error('ARCHIVE_CORRUPT')
    done += bytesRead
  }
}

export async function parseLaivoxArchiveFile(filePath, { signal } = {}) {
  const fileSize = (await stat(filePath)).size
  if (fileSize < PLAIN_HEADER_SIZE) throw new Error('ARCHIVE_INVALID')
  if (fileSize > ARCHIVE_LAIVOX_MAX_BYTES) throw new Error('ARCHIVE_TOO_LARGE')
  const fh = await open(filePath, 'r')
  try {
    const head = Buffer.alloc(PLAIN_HEADER_SIZE)
    await readExactFromHandle(fh, head, 0, PLAIN_HEADER_SIZE, 0)
    if (head.toString('ascii', 0, MAGIC_BYTES) !== PLAIN_MAGIC) throw new Error('ARCHIVE_INVALID')
    const manifestLen = head.readUInt32LE(MAGIC_BYTES)
    if (manifestLen < 2 || manifestLen > MAX_PLAIN_MANIFEST_BYTES) throw new Error('ARCHIVE_CORRUPT')
    const binaryStart = PLAIN_HEADER_SIZE + manifestLen
    if (fileSize < binaryStart) throw new Error('ARCHIVE_CORRUPT')
    const manifestBuf = Buffer.allocUnsafe(manifestLen)
    await readExactFromHandle(fh, manifestBuf, 0, manifestLen, PLAIN_HEADER_SIZE)
    const manifest = parseValidatedManifest(manifestBuf, fileSize - binaryStart)
    const audioBlobs = manifest.audio.map(entry => ({
      entry,
      async read() {
        signal?.throwIfAborted?.()
        const data = entry.length > 0 ? Buffer.allocUnsafe(entry.length) : Buffer.alloc(0)
        if (entry.length > 0) await readExactFromHandle(fh, data, 0, entry.length, binaryStart + entry.offset)
        return data
      },
    }))
    return {
      manifest,
      binaryStart,
      audioBlobs,
      close: () => fh.close().catch(() => {}),
    }
  } catch (error) {
    await fh.close().catch(() => {})
    throw error
  }
}

export async function encryptLaivoxArchive(plainRaw, { ownerKey = 'public', ownerLabel, chunkSize = DEFAULT_CHUNK_SIZE, signal } = {}) {
  const plain = Buffer.isBuffer(plainRaw) ? plainRaw : Buffer.from(plainRaw)
  if (!Number.isInteger(chunkSize) || chunkSize < MIN_CHUNK_SIZE || chunkSize > MAX_CHUNK_SIZE) {
    throw new Error('ARCHIVE_INVALID')
  }
  const plainSize = plain.length
  const chunkCount = expectedChunkCount(plainSize, chunkSize)
  if (chunkCount >= MAX_CHUNK_COUNT) throw new Error('ARCHIVE_TOO_LARGE')

  const salt = getRandomValues(new Uint8Array(16))
  const noncePrefix = getRandomValues(new Uint8Array(8))
  const header = {
    format: LAIVOX_ENC_FORMAT,
    encVersion: 1,
    alg: LAIVOX_ENC_ALG,
    chunkSize,
    noncePrefix: Buffer.from(noncePrefix).toString('base64'),
    salt: Buffer.from(salt).toString('base64'),
    plainSize,
    chunkCount,
    ownerKind: ownerKey === 'public' ? 'public' : 'user',
    ownerTag: ownerTagFor(ownerKey, 1),
    ...(ownerLabel ? { ownerLabel } : {}),
    exportedAt: Date.now(),
  }
  const headerBytes = Buffer.from(JSON.stringify(header), 'utf8')
  if (headerBytes.length > MAX_ENC_HEADER_BYTES) throw new Error('ARCHIVE_CORRUPT')
  const headerHash = createHash('sha256').update(headerBytes).digest()
  const key = await deriveFileKey(ownerKey, 1, salt)

  const prefix = Buffer.alloc(ENC_HEADER_SIZE)
  prefix.write(ENC_MAGIC, 0, MAGIC_BYTES, 'ascii')
  prefix.writeUInt32LE(headerBytes.length, MAGIC_BYTES)

  const chunks = [prefix, headerBytes]
  for (let i = 0; i < chunkCount; i++) {
    signal?.throwIfAborted?.()
    const start = i * chunkSize
    const slice = plain.subarray(start, Math.min(plainSize, start + chunkSize))
    const iv = Buffer.concat([Buffer.from(noncePrefix), u32be(i)])
    const aad = Buffer.concat([headerHash, u32be(i), Buffer.from([i === chunkCount - 1 ? 1 : 0])])
    const ct = await subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: aad, tagLength: GCM_TAG_BYTES * 8 },
      key,
      slice,
    )
    chunks.push(Buffer.from(ct))
  }
  return Buffer.concat(chunks)
}

export async function decryptLaivoxArchive(fileRaw, { ownerKey = 'public', signal } = {}) {
  const buf = Buffer.isBuffer(fileRaw) ? fileRaw : Buffer.from(fileRaw)
  if (buf.length < ENC_HEADER_SIZE) throw new Error('ARCHIVE_CORRUPT')
  if (buf.toString('ascii', 0, MAGIC_BYTES) !== ENC_MAGIC) throw new Error('ARCHIVE_INVALID')
  const headerLen = buf.readUInt32LE(MAGIC_BYTES)
  if (headerLen === 0 || headerLen > MAX_ENC_HEADER_BYTES) throw new Error('ARCHIVE_CORRUPT')
  const dataStart = ENC_HEADER_SIZE + headerLen
  if (buf.length < dataStart) throw new Error('ARCHIVE_CORRUPT')

  const headerBytes = buf.subarray(ENC_HEADER_SIZE, dataStart)
  let header
  try {
    header = JSON.parse(headerBytes.toString('utf8'))
  } catch {
    throw new Error('ARCHIVE_CORRUPT')
  }
  if (!header || header.format !== LAIVOX_ENC_FORMAT || header.alg !== LAIVOX_ENC_ALG) throw new Error('ARCHIVE_INVALID')
  if (!PEPPERS[header.encVersion]) throw new Error('ARCHIVE_UNSUPPORTED')
  if (header.ownerKind !== 'public' && header.ownerKind !== 'user') throw new Error('ARCHIVE_INVALID')
  if (!Number.isInteger(header.chunkSize) || header.chunkSize < MIN_CHUNK_SIZE || header.chunkSize > MAX_CHUNK_SIZE) {
    throw new Error('ARCHIVE_CORRUPT')
  }
  const noncePrefix = decodeBase64Strict(header.noncePrefix)
  const salt = decodeBase64Strict(header.salt)
  const ownerTagBytes = decodeBase64Strict(header.ownerTag)
  if (noncePrefix?.length !== 8 || salt?.length !== 16 || ownerTagBytes?.length !== 16) throw new Error('ARCHIVE_CORRUPT')
  if (!Number.isSafeInteger(header.plainSize) || header.plainSize < 0) throw new Error('ARCHIVE_CORRUPT')
  if (!Number.isSafeInteger(header.chunkCount) || header.chunkCount < 1 || header.chunkCount >= MAX_CHUNK_COUNT) {
    throw new Error('ARCHIVE_CORRUPT')
  }
  if (header.chunkCount !== expectedChunkCount(header.plainSize, header.chunkSize)) throw new Error('ARCHIVE_CORRUPT')
  if (buf.length !== dataStart + header.plainSize + GCM_TAG_BYTES * header.chunkCount) {
    throw new Error('ARCHIVE_CORRUPT')
  }
  const expectedTag = ownerTagFor(ownerKey, header.encVersion)
  if (header.ownerTag !== expectedTag) {
    throw new Error('ARCHIVE_OWNER_MISMATCH')
  }

  const headerHash = createHash('sha256').update(headerBytes).digest()
  const key = await deriveFileKey(ownerKey, header.encVersion, salt)
  const plainParts = []
  for (let i = 0; i < header.chunkCount; i++) {
    signal?.throwIfAborted?.()
    const plainLen = Math.min(header.chunkSize, header.plainSize - i * header.chunkSize)
    const start = dataStart + i * (header.chunkSize + GCM_TAG_BYTES)
    const ct = buf.subarray(start, start + plainLen + GCM_TAG_BYTES)
    const iv = Buffer.concat([noncePrefix, u32be(i)])
    const aad = Buffer.concat([headerHash, u32be(i), Buffer.from([i === header.chunkCount - 1 ? 1 : 0])])
    try {
      const pt = await subtle.decrypt(
        { name: 'AES-GCM', iv, additionalData: aad, tagLength: GCM_TAG_BYTES * 8 },
        key,
        ct,
      )
      plainParts.push(Buffer.from(pt))
    } catch {
      throw new Error('ARCHIVE_CORRUPT')
    }
  }
  return Buffer.concat(plainParts)
}

export async function writePlainLaivoxArchiveFile(manifest, blobReaders = [], outPath, signal) {
  const manifestBuf = Buffer.from(JSON.stringify(manifest), 'utf8')
  const header = Buffer.alloc(PLAIN_HEADER_SIZE)
  header.write(PLAIN_MAGIC, 0, MAGIC_BYTES, 'ascii')
  header.writeUInt32LE(manifestBuf.length, MAGIC_BYTES)
  const fh = await open(outPath, 'w')
  try {
    await fh.write(header)
    await fh.write(manifestBuf)
    for (const reader of blobReaders) {
      signal?.throwIfAborted?.()
      const chunk = typeof reader === 'function' ? await reader() : reader
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      if (buf.length) await fh.write(buf)
    }
  } finally {
    await fh.close().catch(() => {})
  }
}

export async function encryptLaivoxArchiveFile(plainPath, outPath, { ownerKey = 'public', ownerLabel, chunkSize = DEFAULT_CHUNK_SIZE, signal } = {}) {
  if (!Number.isInteger(chunkSize) || chunkSize < MIN_CHUNK_SIZE || chunkSize > MAX_CHUNK_SIZE) {
    throw new Error('ARCHIVE_INVALID')
  }
  const plainSize = (await stat(plainPath)).size
  const chunkCount = expectedChunkCount(plainSize, chunkSize)
  if (chunkCount >= MAX_CHUNK_COUNT) throw new Error('ARCHIVE_TOO_LARGE')

  const salt = getRandomValues(new Uint8Array(16))
  const noncePrefix = getRandomValues(new Uint8Array(8))
  const header = {
    format: LAIVOX_ENC_FORMAT,
    encVersion: 1,
    alg: LAIVOX_ENC_ALG,
    chunkSize,
    noncePrefix: Buffer.from(noncePrefix).toString('base64'),
    salt: Buffer.from(salt).toString('base64'),
    plainSize,
    chunkCount,
    ownerKind: ownerKey === 'public' ? 'public' : 'user',
    ownerTag: ownerTagFor(ownerKey, 1),
    ...(ownerLabel ? { ownerLabel } : {}),
    exportedAt: Date.now(),
  }
  const headerBytes = Buffer.from(JSON.stringify(header), 'utf8')
  if (headerBytes.length > MAX_ENC_HEADER_BYTES) throw new Error('ARCHIVE_CORRUPT')
  const headerHash = createHash('sha256').update(headerBytes).digest()
  const key = await deriveFileKey(ownerKey, 1, salt)

  const prefix = Buffer.alloc(ENC_HEADER_SIZE)
  prefix.write(ENC_MAGIC, 0, MAGIC_BYTES, 'ascii')
  prefix.writeUInt32LE(headerBytes.length, MAGIC_BYTES)

  const src = await open(plainPath, 'r')
  const dst = await open(outPath, 'w')
  try {
    await dst.write(prefix)
    await dst.write(headerBytes)
    const sliceBuf = Buffer.allocUnsafe(chunkSize)
    for (let i = 0; i < chunkCount; i++) {
      signal?.throwIfAborted?.()
      const start = i * chunkSize
      const toRead = Math.min(chunkSize, plainSize - start)
      let readTotal = 0
      while (readTotal < toRead) {
        const { bytesRead } = await src.read(sliceBuf, readTotal, toRead - readTotal, start + readTotal)
        if (!bytesRead) break
        readTotal += bytesRead
      }
      const slice = sliceBuf.subarray(0, readTotal)
      const iv = Buffer.concat([Buffer.from(noncePrefix), u32be(i)])
      const aad = Buffer.concat([headerHash, u32be(i), Buffer.from([i === chunkCount - 1 ? 1 : 0])])
      const ct = await subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: aad, tagLength: GCM_TAG_BYTES * 8 },
        key,
        slice,
      )
      await dst.write(Buffer.from(ct))
    }
  } finally {
    await src.close().catch(() => {})
    await dst.close().catch(() => {})
  }
}

export async function decryptLaivoxArchiveFile(encPath, outPlainPath, { ownerKey = 'public', signal } = {}) {
  const fileSize = (await stat(encPath)).size
  if (fileSize < ENC_HEADER_SIZE) throw new Error('ARCHIVE_CORRUPT')
  const src = await open(encPath, 'r')
  let dst = null
  try {
    const fixed = Buffer.alloc(ENC_HEADER_SIZE)
    await src.read(fixed, 0, ENC_HEADER_SIZE, 0)
    if (fixed.toString('ascii', 0, MAGIC_BYTES) !== ENC_MAGIC) throw new Error('ARCHIVE_INVALID')
    const headerLen = fixed.readUInt32LE(MAGIC_BYTES)
    if (headerLen === 0 || headerLen > MAX_ENC_HEADER_BYTES) throw new Error('ARCHIVE_CORRUPT')
    const dataStart = ENC_HEADER_SIZE + headerLen
    if (fileSize < dataStart) throw new Error('ARCHIVE_CORRUPT')

    const headerBytes = Buffer.alloc(headerLen)
    await src.read(headerBytes, 0, headerLen, ENC_HEADER_SIZE)
    let header
    try { header = JSON.parse(headerBytes.toString('utf8')) }
    catch { throw new Error('ARCHIVE_CORRUPT') }
    if (!header || header.format !== LAIVOX_ENC_FORMAT || header.alg !== LAIVOX_ENC_ALG) throw new Error('ARCHIVE_INVALID')
    if (!PEPPERS[header.encVersion]) throw new Error('ARCHIVE_UNSUPPORTED')
    if (header.ownerKind !== 'public' && header.ownerKind !== 'user') throw new Error('ARCHIVE_INVALID')
    if (!Number.isInteger(header.chunkSize) || header.chunkSize < MIN_CHUNK_SIZE || header.chunkSize > MAX_CHUNK_SIZE) {
      throw new Error('ARCHIVE_CORRUPT')
    }
    const noncePrefix = decodeBase64Strict(header.noncePrefix)
    const salt = decodeBase64Strict(header.salt)
    const ownerTagBytes = decodeBase64Strict(header.ownerTag)
    if (noncePrefix.length !== 8 || salt.length !== 16 || ownerTagBytes.length !== 16) throw new Error('ARCHIVE_CORRUPT')
    if (!Number.isSafeInteger(header.plainSize) || header.plainSize < 0) throw new Error('ARCHIVE_CORRUPT')
    if (header.plainSize > ARCHIVE_LAIVOX_MAX_BYTES) throw new Error('ARCHIVE_TOO_LARGE')
    if (!Number.isSafeInteger(header.chunkCount) || header.chunkCount < 1 || header.chunkCount >= MAX_CHUNK_COUNT) {
      throw new Error('ARCHIVE_CORRUPT')
    }
    if (header.chunkCount !== expectedChunkCount(header.plainSize, header.chunkSize)) throw new Error('ARCHIVE_CORRUPT')
    if (fileSize !== dataStart + header.plainSize + GCM_TAG_BYTES * header.chunkCount) {
      throw new Error('ARCHIVE_CORRUPT')
    }
    if (header.ownerTag !== ownerTagFor(ownerKey, header.encVersion)) {
      throw new Error('ARCHIVE_OWNER_MISMATCH')
    }

    const headerHash = createHash('sha256').update(headerBytes).digest()
    const key = await deriveFileKey(ownerKey, header.encVersion, salt)
    dst = await open(outPlainPath, 'w')
    const ctBuf = Buffer.allocUnsafe(header.chunkSize + GCM_TAG_BYTES)
    for (let i = 0; i < header.chunkCount; i++) {
      signal?.throwIfAborted?.()
      const plainLen = Math.min(header.chunkSize, header.plainSize - i * header.chunkSize)
      const ctLen = plainLen + GCM_TAG_BYTES
      const start = dataStart + i * (header.chunkSize + GCM_TAG_BYTES)
      let readTotal = 0
      while (readTotal < ctLen) {
        const { bytesRead } = await src.read(ctBuf, readTotal, ctLen - readTotal, start + readTotal)
        if (!bytesRead) break
        readTotal += bytesRead
      }
      const iv = Buffer.concat([noncePrefix, u32be(i)])
      const aad = Buffer.concat([headerHash, u32be(i), Buffer.from([i === header.chunkCount - 1 ? 1 : 0])])
      try {
        const pt = await subtle.decrypt(
          { name: 'AES-GCM', iv, additionalData: aad, tagLength: GCM_TAG_BYTES * 8 },
          key,
          ctBuf.subarray(0, ctLen),
        )
        await dst.write(Buffer.from(pt))
      } catch {
        throw new Error('ARCHIVE_CORRUPT')
      }
    }
    return { plainSize: header.plainSize }
  } finally {
    await src.close().catch(() => {})
    await dst?.close().catch(() => {})
  }
}
