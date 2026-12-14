// tests/client/icons.test.js
//
// Structural and behavioral invariants for the inline SVG icon renderers
// (`renderHeaderIcon`, `renderIcon`, `renderGlyph`, `iconName`).
import test from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULT_ICON, GROUP_ICONS } from '../../src/shared/constants.js'
import {
  HEADER_ICON_ARTWORK,
  ICON_PATHS,
  UI_GLYPHS,
  iconName,
  renderGlyph,
  renderHeaderIcon,
  renderIcon,
} from '../../src/client/icons.js'

const h = (type, props, ...children) => ({ type, props: props ?? {}, children })

const collect = (element, out = []) => {
  out.push(element)
  for (const child of element.children ?? []) collect(child, out)
  return out
}

const VALID_SVG_PATH_DATA = /^[Mm][\d\s.,+eE-]*([MmLlHhVvCcSsQqTtAaZz][\d\s.,+eE-]*)*$/
const VALID_VIEWBOX = /^\d+(?:\.\d+)? \d+(?:\.\d+)? \d+(?:\.\d+)? \d+(?:\.\d+)?$/

const assertValidPathData = (d, context) => {
  assert.equal(typeof d, 'string', `${context}: path d must be a string`)
  assert.ok(d.trim().length > 0, `${context}: path d must be non-empty`)
  assert.match(d, VALID_SVG_PATH_DATA, `${context}: path d must contain valid SVG path commands`)
  assert.match(d, /\d/, `${context}: path d must contain numeric coordinates`)
}

const geometryFingerprint = (svg) =>
  JSON.stringify(
    collect(svg)
      .slice(1)
      .map((child) => ({
        type: child.type,
        d: child.props.d ?? null,
        cx: child.props.cx ?? null,
        cy: child.props.cy ?? null,
        r: child.props.r ?? null,
        fill: child.props.fill ?? null,
        stroke: child.props.stroke ?? null,
      })),
  )

test('every registered header icon renders a valid, accessible, distinct SVG', () => {
  const keys = Object.keys(HEADER_ICON_ARTWORK)
  assert.deepEqual([...keys].sort(), ['project-add', 'search', 'view-options'])

  const fingerprints = new Map()
  for (const name of keys) {
    const svg = renderHeaderIcon(h, name)
    assert.equal(svg.type, 'svg')
    assert.equal(svg.props.width, 16)
    assert.equal(svg.props.height, 16)
    assert.match(svg.props.viewBox, VALID_VIEWBOX)
    assert.equal(svg.props.viewBox, '0 0 16 16')
    assert.equal(svg.props.xmlns, 'http://www.w3.org/2000/svg')
    assert.equal(svg.props['aria-hidden'], 'true')
    assert.equal(svg.props.focusable, 'false')
    assert.equal(svg.props['data-icon'], name)
    assert.equal(svg.props.class, 'dsg-glyph dsg-glyph-official')

    const children = collect(svg).slice(1)
    assert.ok(children.length > 0, `${name}: header icon must render at least one geometry child`)
    const seenKeys = new Set()
    for (const child of children) {
      assert.ok(child.type === 'path' || child.type === 'circle', `${name}: unexpected SVG child <${child.type}>`)
      assert.ok(child.props.key && !seenKeys.has(child.props.key), `${name}: child keys must be non-empty and unique`)
      seenKeys.add(child.props.key)
      if (child.type === 'path') {
        assertValidPathData(child.props.d, `header:${name}`)
        const isFilled = child.props.fill === 'currentColor' && child.props.stroke === 'none'
        const isStroked =
          child.props.fill === 'none' &&
          child.props.stroke === 'currentColor' &&
          Number(child.props['stroke-width']) > 0
        assert.ok(isFilled || isStroked, `${name}: path must be either currentColor fill or currentColor stroke`)
      } else {
        assert.ok(Number.isFinite(Number(child.props.cx)), `${name}: circle cx must be finite`)
        assert.ok(Number.isFinite(Number(child.props.cy)), `${name}: circle cy must be finite`)
        assert.ok(Number(child.props.r) > 0, `${name}: circle r must be positive`)
        assert.equal(child.props.fill, 'none')
        assert.equal(child.props.stroke, 'currentColor')
        assert.ok(Number(child.props['stroke-width']) > 0)
      }
    }

    const fp = geometryFingerprint(svg)
    assert.equal(
      fingerprints.has(fp),
      false,
      `${name}: geometry duplicates ${fingerprints.get(fp)}`,
    )
    fingerprints.set(fp, name)
  }

  // Structural distinctions across the three header controls.
  const slidersChildren = collect(renderHeaderIcon(h, 'view-options')).slice(1)
  assert.ok(slidersChildren.some((child) => child.type === 'circle'), 'view-options renders slider knob circles')
  assert.ok(
    slidersChildren.every((child) => child.props['stroke-linecap'] === 'round'),
    'view-options strokes use round linecaps',
  )
  const addChildren = collect(renderHeaderIcon(h, 'project-add')).slice(1)
  assert.ok(addChildren.some((child) => child.props.fill === 'currentColor'), 'project-add includes a filled contour')
  assert.ok(addChildren.some((child) => child.props.stroke === 'currentColor'), 'project-add includes a stroked plus')
})

test('renderHeaderIcon forwards custom size and safely falls back on unknown keys', () => {
  const resized = renderHeaderIcon(h, 'project-add', 22)
  assert.equal(resized.props.width, 22)
  assert.equal(resized.props.height, 22)
  assert.equal(resized.props['data-icon'], 'project-add')

  const fallbackGeometry = geometryFingerprint(renderHeaderIcon(h, 'search'))
  for (const unknown of ['non-existent-icon', '', undefined, null]) {
    const svg = renderHeaderIcon(h, unknown, 18)
    assert.equal(svg.type, 'svg')
    assert.equal(svg.props.width, 18)
    assert.equal(svg.props.height, 18)
    assert.equal(svg.props['aria-hidden'], 'true')
    assert.equal(svg.props.focusable, 'false')
    assert.equal(geometryFingerprint(svg), fallbackGeometry, `unknown key ${String(unknown)} degrades to search artwork`)
  }
})

test('renderIcon renders valid distinct SVGs for every group icon and falls back via iconName', () => {
  const fingerprints = new Map()
  for (const name of GROUP_ICONS) {
    assert.equal(iconName(name), name)
    assert.ok(Array.isArray(ICON_PATHS[name]) && ICON_PATHS[name].length > 0, `${name} must define SVG paths`)
    const svg = renderIcon(h, name)
    assert.equal(svg.type, 'svg')
    assert.equal(svg.props.width, 16)
    assert.equal(svg.props.height, 16)
    assert.equal(svg.props.viewBox, '0 0 16 16')
    assert.equal(svg.props['aria-hidden'], 'true')
    assert.equal(svg.props.focusable, 'false')
    assert.equal(svg.props.class, 'dsg-icon')
    const paths = collect(svg).slice(1)
    assert.equal(paths.length, ICON_PATHS[name].length)
    for (const path of paths) {
      assert.equal(path.type, 'path')
      assertValidPathData(path.props.d, `icon:${name}`)
      assert.equal(path.props.fill, 'none')
      assert.equal(path.props.stroke, 'currentColor')
    }
    const fp = geometryFingerprint(svg)
    assert.equal(fingerprints.has(fp), false, `group icon ${name} duplicates ${fingerprints.get(fp)}`)
    fingerprints.set(fp, name)
  }

  assert.equal(iconName('does-not-exist'), DEFAULT_ICON)
  const fallback = renderIcon(h, 'does-not-exist', 20)
  assert.equal(fallback.props.width, 20)
  assert.equal(fallback.props.height, 20)
  assert.equal(geometryFingerprint(fallback), geometryFingerprint(renderIcon(h, DEFAULT_ICON)))
})

test('renderGlyph renders valid distinct SVGs for every UI glyph and safely falls back on unknown keys', () => {
  const fingerprints = new Map()
  for (const name of Object.keys(UI_GLYPHS)) {
    const svg = renderGlyph(h, name, 14)
    assert.equal(svg.type, 'svg')
    assert.equal(svg.props.width, 14)
    assert.equal(svg.props.height, 14)
    assert.equal(svg.props.viewBox, '0 0 16 16')
    assert.equal(svg.props['aria-hidden'], 'true')
    assert.equal(svg.props.focusable, 'false')
    assert.equal(svg.props.class, 'dsg-glyph')
    const paths = collect(svg).slice(1)
    assert.equal(paths.length, 1)
    assertValidPathData(paths[0].props.d, `glyph:${name}`)
    assert.equal(paths[0].props.fill, 'none')
    assert.equal(paths[0].props.stroke, 'currentColor')
    const fp = geometryFingerprint(svg)
    assert.equal(fingerprints.has(fp), false, `UI glyph ${name} duplicates ${fingerprints.get(fp)}`)
    fingerprints.set(fp, name)
  }

  const fallback = renderGlyph(h, 'unknown-glyph')
  assert.equal(fallback.props.width, 16)
  assert.equal(fallback.props.height, 16)
  assert.equal(geometryFingerprint(fallback), geometryFingerprint(renderGlyph(h, 'close')))
})

test('VALID_SVG_PATH_DATA rejects invalid SVG path strings', () => {
  for (const invalid of ['M0 INVALID_PATH???@', 'B1 2']) {
    assert.doesNotMatch(invalid, VALID_SVG_PATH_DATA)
  }
})
