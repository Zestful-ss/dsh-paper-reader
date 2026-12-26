// test/transcript-source-freshness.test.mjs — 源 PDF 被替换后，旧转录缓存必须自动失效并重转录。
//
// 守四件事：
//   1. 新缓存的 .transcript.json 记录源 PDF 指纹（bytes + mtimeMs）；源未变仍命中缓存。
//   2. PDF 内容/修改时间变了：readTranscript 立即返回 null（检索层据空自动重转录），
//      transcribePaper 不再复用旧内容，而是重新解析并更新指纹。
//   3. 旧格式缓存（无 pdf 指纹）向后兼容：缓存比 PDF 新仍可用；PDF 比缓存新才判过期。
//   4. 只有手工 .txt（无 transcript.json）、字节数损坏的缓存、源 PDF 暂不可读的离线引用
//      各自保持原有语义，不因新鲜度校验误伤。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = dirname(fileURLToPath(import.meta.url))
const dist = (m) => join(ROOT, '..', 'dist', m)
const { transcribePaper, readTranscript, readTranscriptMeta } = await import(pathToFileURL(dist('transcribe.js')).href)
const { resolvePaper } = await import(pathToFileURL(dist('library.js')).href)
const { MINERU_DEFAULTS } = await import(pathToFileURL(dist('mineru-config.js')).href)
const OFF = { config: MINERU_DEFAULTS, source: 'none' }
const FIXTURE_A = join(ROOT, 'fixtures', 'transcript-sync-a.pdf')
const FIXTURE_B = join(ROOT, 'fixtures', 'transcript-sync-b.pdf')

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dpr-transcript-fresh-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const pdfPath = join(dir, 'paper.pdf')
  copyFileSync(FIXTURE_A, pdfPath)
  const base = join(dir, 'paper')
  const ref = resolvePaper(dir, { path: pdfPath })
  return {
    dir,
    ref,
    pdfPath,
    setPdf(which, mtimeMs) {
      copyFileSync(which === 'B' ? FIXTURE_B : FIXTURE_A, pdfPath)
      if (mtimeMs !== undefined) utimesSync(pdfPath, new Date(mtimeMs), new Date(mtimeMs))
    },
    setCacheMtime(mtimeMs) {
      for (const p of [base + '.txt', base + '.pages.json', base + '.transcript.json']) {
        if (existsSync(p)) utimesSync(p, new Date(mtimeMs), new Date(mtimeMs))
      }
    },
  }
}

test('新缓存：源 PDF 替换后 readTranscript 返回 null，transcribePaper 自动重转录并更新指纹', async (t) => {
  const s = setup(t)
  const t0 = Date.now() - 60_000
  s.setPdf('A', t0)

  const first = await transcribePaper(s.ref, { source: 'auto', mineru: OFF })
  assert.equal(first.source, 'local')
  assert.ok(first.text.includes('ALPHA') && !first.text.includes('BETA'))
  const meta1 = JSON.parse(readFileSync(s.ref.transcriptPath, 'utf8'))
  assert.deepEqual(meta1.pdf, { bytes: statSync(s.pdfPath).size, mtimeMs: Math.trunc(t0) })
  assert.ok((await readTranscript(s.ref)).text.includes('ALPHA'))
  assert.deepEqual(await readTranscriptMeta(s.ref), { producer: 'pdfjs', backend: null })

  const t1 = t0 + 10_000
  s.setPdf('B', t1)
  assert.equal(await readTranscript(s.ref), null, 'PDF 已变，旧转录不得再交给检索/引用')

  const second = await transcribePaper(s.ref, { source: 'auto', mineru: OFF })
  assert.equal(second.source, 'local', '缓存过期必须重解析，不能 source=cache')
  assert.ok(second.text.includes('BETA') && !second.text.includes('ALPHA'))
  const meta2 = JSON.parse(readFileSync(s.ref.transcriptPath, 'utf8'))
  assert.deepEqual(meta2.pdf, { bytes: statSync(s.pdfPath).size, mtimeMs: Math.trunc(t1) })
  assert.ok((await readTranscript(s.ref)).text.includes('BETA'))

  const third = await transcribePaper(s.ref, { source: 'auto', mineru: OFF })
  assert.equal(third.source, 'cache', '源未再变时必须继续命中缓存')
  assert.ok(third.text.includes('BETA'))
})

test('旧格式缓存（无 pdf 指纹）：缓存比 PDF 新时仍可用，PDF 更新后失效并在重转录时补写指纹', async (t) => {
  const s = setup(t)
  const t0 = Date.now() - 60_000
  s.setPdf('A', t0)
  await transcribePaper(s.ref, { source: 'auto', mineru: OFF })
  const legacy = JSON.parse(readFileSync(s.ref.transcriptPath, 'utf8'))
  delete legacy.pdf
  writeFileSync(s.ref.transcriptPath, JSON.stringify(legacy, null, 2))
  const cacheAt = t0 + 10_000
  s.setCacheMtime(cacheAt)

  assert.ok((await readTranscript(s.ref)).text.includes('ALPHA'), '源 PDF 更旧：旧缓存兼容命中')
  const reused = await transcribePaper(s.ref, { source: 'auto', mineru: OFF })
  assert.equal(reused.source, 'cache')
  assert.ok(reused.text.includes('ALPHA'))

  s.setPdf('B', cacheAt + 10_000)
  assert.equal(await readTranscript(s.ref), null, 'PDF 比旧缓存更新：必须失效')
  const refreshed = await transcribePaper(s.ref, { source: 'auto', mineru: OFF })
  assert.equal(refreshed.source, 'local')
  assert.ok(refreshed.text.includes('BETA') && !refreshed.text.includes('ALPHA'))
  assert.ok(JSON.parse(readFileSync(s.ref.transcriptPath, 'utf8')).pdf, '重转录后新缓存应带指纹')
})

test('手工 .txt 旧缓存（无 transcript.json、无 pages.json）：按 mtime 兼容，PDF 更新后重转录', async (t) => {
  const s = setup(t)
  const t0 = Date.now() - 60_000
  s.setPdf('A', t0)
  const manual = 'A manually supplied transcript for ALPHA. '.repeat(50)
  writeFileSync(s.ref.txtPath, manual)
  utimesSync(s.ref.txtPath, new Date(t0 + 10_000), new Date(t0 + 10_000))

  const cached = await readTranscript(s.ref)
  assert.equal(cached.text, manual)
  assert.equal(cached.pages, null)
  assert.equal((await transcribePaper(s.ref, { source: 'auto', mineru: OFF })).source, 'cache')

  s.setPdf('B', t0 + 20_000)
  assert.equal(await readTranscript(s.ref), null)
  const fresh = await transcribePaper(s.ref, { source: 'auto', mineru: OFF })
  assert.equal(fresh.source, 'local')
  assert.ok(fresh.text.includes('BETA'))
})

test('损坏缓存与暂不可读的源 PDF：前者拒绝，后者保留离线可读', async (t) => {
  const s = setup(t)
  s.setPdf('A', Date.now() - 60_000)
  await transcribePaper(s.ref, { source: 'auto', mineru: OFF })

  const bad = JSON.parse(readFileSync(s.ref.transcriptPath, 'utf8'))
  bad.text.bytes += 1
  writeFileSync(s.ref.transcriptPath, JSON.stringify(bad))
  assert.equal(await readTranscript(s.ref), null, 'bytes 对不上 → 损坏，拒绝')
  assert.equal((await transcribePaper(s.ref, { source: 'auto', mineru: OFF })).source, 'local')

  rmSync(s.pdfPath)
  const offline = await readTranscript(s.ref)
  assert.ok(offline && offline.text.includes('ALPHA'), '引用模式离线：源文件 stat 不到时不据此判失效')
})
