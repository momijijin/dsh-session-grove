import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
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

const FULL_LOCALES = [
  'ar', 'de', 'en', 'es', 'fr', 'hi', 'id', 'it', 'ja', 'ko',
  'nl', 'pl', 'pt', 'ru', 'th', 'tr', 'vi', 'zh', 'zh-Hant',
]
const REGIONAL_POINTER_LOCALES = ['zh-HK', 'zh-MO', 'zh-TW']

const isCoveredByPackageFiles = (relativePath, packageFiles) =>
  packageFiles.some((entry) => {
    const normalized = String(entry).replaceAll('\\', '/').replace(/\/+$/, '')
    return relativePath === normalized || relativePath.startsWith(`${normalized}/`)
  })

const assertValidPluginDetailPath = (fileLabel, detailPath, packageFiles) => {
  assert.equal(typeof detailPath, 'string', `${fileLabel}: meta.detail must be a string`)
  assert.notEqual(detailPath.trim(), '', `${fileLabel}: meta.detail must not be empty`)
  assert.equal(detailPath, detailPath.trim(), `${fileLabel}: meta.detail must not have leading/trailing whitespace`)
  assert.equal(detailPath.startsWith('/'), false, `${fileLabel}: meta.detail must be relative`)
  assert.equal(detailPath.includes('\\'), false, `${fileLabel}: meta.detail must use '/' separators only`)
  assert.equal(detailPath.includes('://'), false, `${fileLabel}: meta.detail must not be a URL`)
  assert.equal(/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(detailPath), false, `${fileLabel}: meta.detail must not include a URI scheme`)
  const segments = detailPath.split('/')
  assert.equal(
    segments.some((seg) => seg === '' || seg === '.' || seg === '..'),
    false,
    `${fileLabel}: meta.detail must not contain empty, '.', or '..' segments`,
  )
  assert.match(detailPath, /\.(?:md|markdown)$/i, `${fileLabel}: meta.detail must end with .md or .markdown`)
  const resolved = resolve(root, detailPath)
  assert.equal(existsSync(resolved), true, `${fileLabel}: meta.detail target "${detailPath}" must exist`)
  assert.equal(statSync(resolved).isFile(), true, `${fileLabel}: meta.detail target "${detailPath}" must be a file`)
  assert.ok(readFileSync(resolved, 'utf8').trim().length > 0, `${fileLabel}: meta.detail target "${detailPath}" must not be empty`)
  assert.equal(
    isCoveredByPackageFiles(detailPath, packageFiles),
    true,
    `${fileLabel}: meta.detail target "${detailPath}" must be covered by package.json.files`,
  )
}

test('all packaged locale dictionaries and regional pointers are complete, aligned and have valid meta.detail', () => {
  const pkg = json('package.json')
  const files = readdirSync(resolve(root, 'locale')).filter((name) => name.endsWith('.json')).sort()
  const expectedFiles = [...FULL_LOCALES, ...REGIONAL_POINTER_LOCALES].map((lang) => `${lang}.json`).sort()
  assert.equal(files.length, 22)
  assert.deepEqual(files, expectedFiles)

  const expectedReadmes = FULL_LOCALES.filter((lang) => lang !== 'en' && lang !== 'zh').map((lang) => `README.${lang}.md`).sort()
  const actualReadmes = readdirSync(resolve(root, 'docs', 'readme')).sort()
  assert.deepEqual(actualReadmes, expectedReadmes)

  const enJson = json('locale/en.json')
  const reference = Object.keys(enJson).filter((key) => key !== 'meta').sort()
  assert.equal(reference.length, 633)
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
  for (const lang of FULL_LOCALES) {
    const file = `${lang}.json`
    const dictionary = json(`locale/${file}`)
    assert.equal(typeof dictionary.meta, 'object', `${file}: missing meta object`)
    for (const field of ['title', 'description', 'detail']) {
      assert.equal(typeof dictionary.meta?.[field], 'string', `${file}: meta.${field} must be a string`)
      assert.notEqual(dictionary.meta[field].trim(), '', `${file}: meta.${field} must not be empty`)
    }
    const expectedDetail = lang === 'en' ? 'README.md' : lang === 'zh' ? 'README.zh.md' : `docs/readme/README.${lang}.md`
    assert.equal(dictionary.meta.detail, expectedDetail, `${file}: meta.detail`)
    assertValidPluginDetailPath(file, dictionary.meta.detail, pkg.files)

    const uiKeys = Object.keys(dictionary).filter((key) => key !== 'meta').sort()
    assert.deepEqual(uiKeys, reference, file)
    for (const [key, expected] of Object.entries(organizeParams)) {
      assert.deepEqual((dictionary[key].match(/\{\w+\}/g) ?? []).sort(), expected, `${file}: ${key}`)
    }
  }

  const zhHantMeta = json('locale/zh-Hant.json').meta
  for (const region of REGIONAL_POINTER_LOCALES) {
    const file = `${region}.json`
    const pointer = json(`locale/${file}`)
    assert.deepEqual(Object.keys(pointer), ['meta'], `${file}: regional pointer must contain only meta`)
    for (const field of ['title', 'description', 'detail']) {
      assert.equal(typeof pointer.meta?.[field], 'string', `${file}: meta.${field} must be a string`)
      assert.notEqual(pointer.meta[field].trim(), '', `${file}: meta.${field} must not be empty`)
    }
    assert.equal(pointer.meta.detail, 'docs/readme/README.zh-Hant.md', `${file}: meta.detail`)
    assert.deepEqual(pointer.meta, zhHantMeta, `${file}: meta must match zh-Hant.json meta`)
    assertValidPluginDetailPath(file, pointer.meta.detail, pkg.files)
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
