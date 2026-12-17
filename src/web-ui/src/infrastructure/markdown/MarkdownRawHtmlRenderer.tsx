import React, { useMemo } from 'react';
import ReactMarkdown from 'react-markdown';
import type { Components } from 'react-markdown';
import type { PluggableList } from 'unified';
import { rehypeRawIfNeeded } from './rehypeRawIfNeeded';

interface MarkdownRawHtmlRendererProps {
  markdownContent: string;
  remarkPlugins: PluggableList;
  rehypePlugins: PluggableList;
  urlTransform: (value: string, key?: string) => string;
  components: Components;
}

/**
 * Lazy raw-HTML Markdown renderer.
 * Keeps `rehype-raw` (`hast-util-raw` + `parse5`, ~185 kB) out of the default
 * plain-Markdown path so standard messages never parse or execute the HTML5
 * fragment parser unless raw HTML syntax is actually present.
 */
export const MarkdownRawHtmlRenderer: React.FC<MarkdownRawHtmlRendererProps> = ({
  markdownContent,
  remarkPlugins,
  rehypePlugins,
  urlTransform,
  components,
}) => {
  const mergedRehypePlugins = useMemo<PluggableList>(
    () => [rehypeRawIfNeeded, ...rehypePlugins],
    [rehypePlugins],
  );

  return (
    <ReactMarkdown
      remarkPlugins={remarkPlugins}
      rehypePlugins={mergedRehypePlugins}
      urlTransform={urlTransform}
      components={components}
    >
      {markdownContent}
    </ReactMarkdown>
  );
};

export default MarkdownRawHtmlRenderer;
