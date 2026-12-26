// test/paper-version-refresh.test.mjs — 阅读器发现磁盘 PDF 更新所依赖的版本探针。
//
// 服务端：/api/paper 与轻量 /api/paper/version 返回同一版本指纹（mtime+size），
//        文件替换后指纹变化；/api/paper.hasTranscript 在旧转录失效后立即变 false。
// 阅读器：页面里确实接线了低频版本探针、前台/获焦即时检查和带版本参数的 PDF URL。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readReaderScript } from './reader-script.mjs'

const ROOT = dirname(fileURLToPath(import.meta.url))
const dist = (m) => join(ROOT, '..', 'dist', m)
const { transcribePaper } = await import(pathToFileURL(dist('transcribe.js')).href)
const { resolvePaper } = await import(pathToFileURL(dist('library.js')).href)
const { MINERU_DEFAULTS } = await import(pathToFileURL(dist('mineru-config.js')).href)
const OFF = { config: MINERU_DEFAULTS, source: 'none' }
const FIXTURE_A = join(ROOT, 'fixtures', 'transcript-sync-a.pdf')
const FIXTURE_B = join(ROOT, 'fixtures', 'transcript-sync-b.pdf')

async function bootRoutes(dataDir) {
  let spec = null
  const ctx = {
    webServer: { register: (s) => { spec = s; return () => {} } },
    connection: { requestRejection: () => undefined },
    sessionController: { list: async () => ({ items: [] }) },
    workspaceController: {}, workspaceRegistry: {}, effect: (fn) => fn(),
  }
  const { registerRoutes } = await import(pathToFileURL(dist('host.js')).href)
  registerRoutes(ctx, { dataDir })
  const srv = createServer((req, res) => spec.handler(req, res))
  await new Promise((r) => srv.listen(0, '127.0.0.1', r))
  srv.unref?.()
  return { base: `http://127.0.0.1:${srv.address().port}`, close: () => srv.close() }
}

test('版本探针：PDF 替换后 pdfVersion 变化；/api/paper 的转录状态随旧缓存失效而更新', async (t) => {
  const D = mkdtempSync(join(tmpdir(), 'dpr-paper-version-'))
  t.after(() => rmSync(D, { recursive: true, force: true }))
  const lib = join(D, 'lib')
  const paperDir = join(lib, 'diag', 'Probe')
  mkdirSync(paperDir, { recursive: true })
  const pdf = join(paperDir, 'Probe.pdf')
  copyFileSync(FIXTURE_A, pdf)
  const t0 = Date.now() - 60_000
  utimesSync(pdf, new Date(t0), new Date(t0))

  const { base, close } = await bootRoutes(lib)
  t.after(close)
  const q = '?topic=diag&name=Probe'
  const getJson = async (path) => {
    const res = await fetch(base + '/paper-reader' + path)
    assert.equal(res.status, 200, path)
    return res.json()
  }

  const v1 = await getJson('/api/paper/version' + q)
  assert.match(v1.pdfVersion, /^[0-9a-z]+-[0-9a-z]+$/)
  assert.equal(v1.pdfBytes, 4364)
  const p1 = await getJson('/api/paper' + q)
  assert.equal(p1.pdfVersion, v1.pdfVersion, '两个路由的指纹来源必须一致')
  assert.equal(p1.pageCount, null)
  assert.equal(p1.hasTranscript, false, '未转录时 hasTranscript=false')

  const ref = resolvePaper(lib, { topic: 'diag', name: 'Probe' })
  const tr1 = await transcribePaper(ref, { source: 'auto', mineru: OFF })
  assert.equal(tr1.source, 'local')
  assert.ok(tr1.text.includes('ALPHA'))
  const p2 = await getJson('/api/paper' + q)
  assert.equal(p2.hasTranscript, true)
  assert.ok(p2.pageCount >= 1 && p2.chars > 1000)
  assert.equal(p2.pdfVersion, v1.pdfVersion)

  const t1 = t0 + 10_000
  copyFileSync(FIXTURE_B, pdf)
  utimesSync(pdf, new Date(t1), new Date(t1))
  const v2 = await getJson('/api/paper/version' + q)
  assert.equal(v2.pdfBytes, 4348)
  assert.notEqual(v2.pdfVersion, v1.pdfVersion, 'mtime/size 变化必须反映到版本指纹')
  const p3 = await getJson('/api/paper' + q)
  assert.equal(p3.pdfVersion, v2.pdfVersion)
  assert.equal(p3.hasTranscript, false, 'PDF 已更新而转录还是旧版：hasTranscript 必须立即为 false')

  const tr2 = await transcribePaper(ref, { source: 'auto', mineru: OFF })
  assert.equal(tr2.source, 'local')
  assert.ok(tr2.text.includes('BETA') && !tr2.text.includes('ALPHA'))
  const p4 = await getJson('/api/paper' + q)
  assert.equal(p4.hasTranscript, true, '重转录后恢复可检索')
})

test('阅读器接线：轮询 /api/paper/version（2s）、前台/获焦即时检查、保留位置重载、PDF URL 带版本参数', () => {
  const { script } = readReaderScript(join(ROOT, '..', 'reader', 'index.html'))
  const required = [
    'const PDF_WATCH_MS = 2000',
    'const meta = await api(`/paper/version?topic=${encodeURIComponent(topic)}&name=${encodeURIComponent(name)}`);',
    'if (next === currentPdfVersion || next === pdfWatchFailedVersion) return;',
    'localStorage.setItem(posKey(topic, name), JSON.stringify({ p, r: live.r, d: p, n: pdfDoc.numPages, u: Date.now() }));',
    'schedulePosSave(); // 让侧栏尽快拿到新版页数/进度',
    'setInterval(() => { void checkCurrentPdfVersion(); }, PDF_WATCH_MS);',
    "document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void checkCurrentPdfVersion(); });",
    "window.addEventListener('focus', () => { void checkCurrentPdfVersion(); });",
    'currentPdfVersion = typeof meta.pdfVersion === \'string\' ? meta.pdfVersion : null;',
    'const rev = currentPdfVersion ? `&v=${encodeURIComponent(currentPdfVersion)}` : \'\';',
  ]
  for (const needle of required) assert.ok(script.includes(needle), `reader/index.html 缺少：${needle}`)
})
