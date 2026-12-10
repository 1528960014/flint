/** Native summary/disclosure gives mouse and keyboard the same control, with an
 * accessible name taken from the authored summary. No HTML from the file is mounted. */
export async function detailsExtensions() {
  const { Details, DetailsSummary, DetailsContent } = await import('@tiptap/extension-details');
  const DetailsNode = Details.extend({
    addNodeView() {
      return ({node, editor, getPos}) => {
        const dom = document.createElement('details');
        dom.dataset.slot = 'markdown-details';
        dom.open = node.attrs.open === true;
        function saveOpen() {
          if (editor.isDestroyed || !editor.isEditable) return;
          const pos = getPos();
          if (typeof pos !== 'number') return;
          const current = editor.state.doc.nodeAt(pos);
          if (current?.type === node.type && current.attrs.open !== dom.open) {
            editor.view.dispatch(editor.state.tr.setNodeMarkup(pos, undefined, {...current.attrs,open:dom.open}));
          }
        }
        dom.addEventListener('toggle', saveOpen);
        return {
          dom, contentDOM: dom,
          update(next) {
            if (next.type !== node.type) return false;
            dom.open = next.attrs.open === true; return true;
          },
          ignoreMutation(m) { return m.type === 'attributes' && m.target === dom && m.attributeName === 'open'; },
          destroy() { dom.removeEventListener('toggle',saveOpen); },
        };
      };
    },
  }).configure({persist:true});
  // Visibility is owned by the native <details>, not a second JS-only hidden flag.
  const Body = DetailsContent.extend({
    addNodeView() { return () => {
      const dom = document.createElement('div'); dom.dataset.type = 'detailsContent';
      return {dom,contentDOM:dom};
    }; },
  });
  return [DetailsNode,DetailsSummary,Body];
}
