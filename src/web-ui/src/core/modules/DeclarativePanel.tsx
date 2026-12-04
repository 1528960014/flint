import { useId, useState } from 'react';
import { Button, Input, Switch } from '@openbitfun/ui';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { panelFormValues, type FlintDeclarativePanelSpec, type FlintPanelAction } from './panelSpec';

interface DeclarativePanelProps {
  spec: FlintDeclarativePanelSpec;
  saved?: unknown;
  onAction: (action: FlintPanelAction) => void;
}

// Markdown never creates a link, image, iframe or HTML element. Preserve link text.
const markdownElements = ['p', 'em', 'strong', 'del', 'blockquote', 'ul', 'ol', 'li',
  'code', 'pre', 'hr', 'br', 'h3', 'h4', 'h5', 'h6', 'table', 'thead', 'tbody', 'tr', 'th', 'td'];

export function DeclarativePanel({ spec, saved, onAction }: DeclarativePanelProps) {
  const id = useId();
  const [edits, setEdits] = useState<Record<string, string | boolean>>({});
  const values = { ...panelFormValues(spec, saved), ...edits };
  return <article className="flint-panel" data-openbitfun-scene="extensions" data-openbitfun-part="panel" aria-labelledby={`${id}-title`}>
    <header>
      <h2 id={`${id}-title`}>{spec.title}</h2>
      {spec.summary && <p>{spec.summary}</p>}
    </header>
    <div className="flint-panel__blocks">
      {spec.blocks.map((block, index) => {
        switch (block.type) {
          case 'metrics': return <dl key={index} className="flint-panel__metrics">{block.entries.map((entry, i) => (
            <div key={i}><dt>{entry.label}</dt><dd>{entry.value}</dd></div>
          ))}</dl>;
          case 'markdown': return <div key={index} className="flint-panel__markdown">
            <Markdown skipHtml unwrapDisallowed allowedElements={markdownElements} remarkPlugins={[remarkGfm]}>{block.text}</Markdown>
          </div>;
          case 'code': return <pre key={index}><code aria-label={block.language}>{block.text}</code></pre>;
          case 'list': return <ul key={index}>{block.items.map((item, i) => <li key={i}>{item}</li>)}</ul>;
          case 'table': return <div key={index} className="flint-panel__table">
            <table><thead><tr>{block.columns.map((heading, i) => <th key={i} scope="col">{heading}</th>)}</tr></thead>
              <tbody>{block.rows.map((row, i) => <tr key={i}>{row.map((cell, j) => <td key={j}>{cell}</td>)}</tr>)}</tbody>
            </table>
          </div>;
          case 'status': return <span key={index} className="flint-panel__badge" data-tone={block.tone}>{block.label}</span>;
          case 'text': return <div key={block.id} className="flint-panel__field">
            <label htmlFor={`${id}-${block.id}`}>{block.label}</label>
            <Input id={`${id}-${block.id}`} maxLength={4_000} value={String(values[block.id])}
              onValueChange={value => setEdits(current => ({ ...current, [block.id]: value }))} />
          </div>;
          case 'toggle': return <div key={block.id} className="flint-panel__field flint-panel__field--toggle">
            <label htmlFor={`${id}-${block.id}`}>{block.label}</label>
            <Switch id={`${id}-${block.id}`} checked={values[block.id] === true}
              onCheckedChange={value => setEdits(current => ({ ...current, [block.id]: value }))} />
          </div>;
          case 'action': return <Button key={block.id} size="sm" variant="outline" onClick={() => {
            if (block.effect === 'reset-form') {
              const defaults = panelFormValues(spec, undefined);
              setEdits(defaults);
              onAction({ id: block.id, effect: block.effect, values: defaults });
            } else {
              onAction({ id: block.id, effect: block.effect, values });
            }
          }}>{block.label}</Button>;
        }
      })}
    </div>
  </article>;
}
