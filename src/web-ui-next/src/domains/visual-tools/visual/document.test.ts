import {describe,expect,it} from 'vitest';
import {parseVisualDocument,filterVisualTable} from './document';
function markup(value: unknown) {
  return (
    '<figure data-openbitfun-visualize><figcaption>Samples</figcaption><script type="application/json">' +
    JSON.stringify(value) +
    '</script></figure>'
  );
}

describe('visual answer contract', () => {
  it('preserves missing and zero values and hides only the filter dimension', () => {
    const parsed = parseVisualDocument(
      markup({
        version: 1,
        kind: 'line',
        columns: ['sample', 'n', 'group'],
        filterColumn: 'group',
        rows: [
          ['day 1', 0, 'a'],
          ['day 2', null, 'a'],
          ['day 1', 42, 'b'],
        ],
      }),
    );
    expect(parsed.kind).toBe('visual');
    if (parsed.kind !== 'visual') throw Error('Missing document');
    expect(filterVisualTable(parsed.spec, 'a')).toEqual({
      columns: ['sample', 'n'],
      rows: [
        ['day 1', 0],
        ['day 2', null],
      ],
    });
  });
  it.each([
    { version: 2, kind: 'tabs', panels: [{ title: 'Run', variants: [{ label: 'A' }, { label: 'B' }] }] },
    { version: 2, kind: 'table', columns: ['name'], rows: [['a']] },
    { version: 1, kind: 'line', columns: ['x', 'y'], rows: [[1]] },
    {
      version: 1,
      kind: 'sankey',
      columns: ['from', 'to', 'value'],
      rows: [
        ['a', 'b', 1],
        ['b', 'a', 1],
      ],
    },
    {
      version: 1,
      kind: 'box-plot',
      columns: ['x', 'min', 'q1', 'median', 'q3', 'max'],
      rows: [['a', 0, 2, 1, 3, 4]],
    },
    { version: 1, kind: 'line', columns: ['x', 'y'], rows: [[1, 42]], formatter: 'arbitrary script' },
  ])('rejects unavailable contracts and invalid data', (spec) => {
    expect(parseVisualDocument(markup(spec))).toEqual({ kind: 'invalid' });
  });
  it('keeps unrelated HTML in the static sandbox path', () => {
    expect(parseVisualDocument('<script>draw()</script>')).toEqual({ kind: 'invalid' });
    expect(parseVisualDocument('<h2>A</h2>')).toEqual({ kind: 'static', html: '<h2>A</h2>', hasControls: false });
  });
  it('replays marked HTML figures with native controls and no chart specification', () => {
    const html = '<figure data-openbitfun-visualize><figcaption>Layers</figcaption><details><summary>Services</summary>Storage</details></figure>';
    expect(parseVisualDocument(html)).toEqual({ kind: 'static', html, hasControls: true });
    expect(parseVisualDocument(html + '<script>draw()</script>')).toEqual({ kind: 'invalid' });
    expect(parseVisualDocument(html.replace('</figure>', '<script type="application/json">{</script></figure>'))).toEqual({ kind: 'invalid' });
  });
});

