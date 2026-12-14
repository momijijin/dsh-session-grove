import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..', '..')
const read = (file) => readFileSync(resolve(root, file), 'utf8')
const json = (file) => JSON.parse(read(file))

test('current version is consistent across package, manifest, constants and lockfile', () => {
  const version = json('package.json').version
  assert.equal(json('dsh.plugin.json').version, version)
  assert.equal(json('package-lock.json').version, version)
  assert.equal(json('package-lock.json').packages[''].version, version)
  assert.match(read('src/shared/constants.js'), new RegExp(`PLUGIN_VERSION = '${version.replaceAll('.', '\\.')}'`))
})

test('all packaged locale dictionaries are complete and aligned', () => {
  const files = readdirSync(resolve(root, 'locale')).filter((name) => name.endsWith('.json')).sort()
  assert.equal(files.length, 19)
  const reference = Object.keys(JSON.parse(readFileSync(resolve(root, 'locale', 'en.json'), 'utf8'))).sort()
  assert.equal(reference.length, 631)
  const organizeParams = {
    'organize.candidates.selected': ['{selected}', '{total}'],
    'organize.candidates.breakdown': ['{grouped}', '{selected}', '{total}', '{ungrouped}'],
    'organize.candidates.refresh': [],
    'organize.candidates.deselectMatched': [],
    'organize.candidates.noMatches': [],
    'organize.candidates.clearSearch': [],
    'organize.confirm.counts': ['{selected}', '{total}'],
    'organize.confirm.inlineHint': [],
    'organize.entry.checking': [],
    'organize.entry.busy': [],
    'organize.preview.mergeConfirm': [],
    'organize.preview.emptyFilter': [],
    'organize.run.processedSessions': ['{processed}', '{total}'],
    'organize.run.processedBatches': ['{processed}', '{total}'],
    'organize.run.inFlight': ['{count}'],
    'organize.run.tailWaiting': ['{remaining}'],
    'organize.run.tailWaitingSessions': ['{remaining}'],
    'organize.run.substepSummary': [],
    'organize.run.substepCluster': [],
    'organize.run.substepQuick': [],
    'organize.run.substepValidate': [],
    'organize.run.concurrency': ['{n}'],
    'organize.preview.newGroupName': ['{name}'],
    'organize.preview.sourceGroup': ['{path}'],
    'organize.preview.summary': ['{groups}', '{moves}', '{pending}', '{unchanged}'],
    'organize.first.body': [],
  }
  for (const file of files) {
    const dictionary = json(`locale/${file}`)
    const keys = Object.keys(dictionary).sort()
    assert.deepEqual(keys, reference, file)
    for (const [key, expected] of Object.entries(organizeParams)) {
      assert.deepEqual((dictionary[key].match(/\{\w+\}/g) ?? []).sort(), expected, `${file}: ${key}`)
    }
  }
})

test('release notices name the preview discard in every packaged locale', () => {
  const discardPreview = {
    ar: /تجاهل المعاينة/,
    de: /Vorschau verworfen/,
    en: /preview was discarded/,
    es: /descarte de la vista previa/,
    fr: /abandon de l’aperçu/,
    hi: /पूर्वावलोकन छोड़ने/,
    id: /pratinjau (?:telah )?dibuang/,
    it: /scarto dell’anteprima/,
    ja: /プレビューの破棄/,
    ko: /미리보기 폐기/,
    nl: /voorbeeld is verwijderd/,
    pl: /podgląd został odrzucony/,
    pt: /pré-visualização foi dispensada/,
    ru: /предпросмотр отброшен/,
    th: /ทิ้งตัวอย่าง/,
    tr: /önizlemenin atıldığı/i,
    vi: /bỏ bản xem trước/,
    'zh-Hant': /捨棄預覽/,
    zh: /丢弃预览/,
  }
  const mismatches = []
  for (const [locale, phrase] of Object.entries(discardPreview)) {
    const dictionary = json(`locale/${locale}.json`)
    for (const key of ['organize.run.stopPending', 'organize.run.releaseFailed']) {
      if (!phrase.test(dictionary[key] ?? '')) mismatches.push(`${locale} ${key}: ${dictionary[key]}`)
    }
  }
  assert.deepEqual(mismatches, [])
})

test('current release note exists and TEST-MATRIX/CHANGELOG/bundle name the current version', () => {
  const version = json('package.json').version
  const escaped = version.replaceAll('.', '\\.')
  assert.ok(readdirSync(resolve(root, 'docs/release-notes')).includes(`v${version}.md`))
  assert.match(read('docs/TEST-MATRIX.md'), new RegExp(`Status: \`${escaped}\``))
  assert.match(read('CHANGELOG.md'), new RegExp(`## ${escaped} `))
  assert.match(read('lib/client.js'), new RegExp(`PLUGIN_VERSION = "${escaped}"`))
})
