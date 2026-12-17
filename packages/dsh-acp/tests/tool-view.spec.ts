import { describe, expect, it } from 'vitest'

import { parseToolArguments, toolKind, toolLocations } from '../src/tool-view.ts'

describe('harness tool presentation', () => {
  it('renders the external harness lsp tool as a search card', () => {
    expect(toolKind('lsp')).toBe('search')
  })

  it('keeps unknown tools honest instead of guessing by substring', () => {
    expect(toolKind('custom_lsp_wrapper')).toBe('other')
  })

  it('filters invalid line numbers and array inputs in toolLocations', () => {
    expect(toolLocations(['/repo/a.ts'])).toEqual([])
    expect(toolLocations({ file_path: '/repo/a.ts', line: 42 })).toEqual([
      { path: '/repo/a.ts', line: 42 },
    ])
    expect(toolLocations({ file_path: '/repo/a.ts', line: -5 })).toEqual([
      { path: '/repo/a.ts' },
    ])
    expect(toolLocations({ file_path: '/repo/a.ts', offset: Number.NaN })).toEqual([
      { path: '/repo/a.ts' },
    ])
    expect(toolLocations({ file_path: '/repo/a.ts', line: 12.5 })).toEqual([
      { path: '/repo/a.ts' },
    ])
    expect(parseToolArguments('')).toEqual({})
    expect(parseToolArguments('{truncated')).toBe('{truncated')
  })
})
