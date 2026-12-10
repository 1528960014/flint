import {act} from 'react';
import {expect,it,vi} from 'vitest';
import {MarkdownDocument} from '@/domains/document-tools/MarkdownDocument';
import {testHost} from '@/domains/document-tools/testHost';
import {viewHarness} from '../testView';
import {MEditor} from './MEditor';
vi.mock('./richRuntime',()=>({mountRich:async()=>{throw new Error('Schema initialization failed');}}));
const view=viewHarness();
it('falls back to an editable textarea containing the exact unsaved draft, not PM JSON or generated HTML',async()=>{
  const raw='---\r\nunknown: keep\r\n---\r\n\r\n<script>notExecuted()</script>\r\n',doc=new MarkdownDocument(testHost().port,'a.md','saved');
  doc.edit(raw);const v=await view(<MEditor document={doc}/>);
  await act(async()=>{await vi.dynamicImportSettled();});
  expect(v.el.querySelector('[role=alert]')?.textContent).toContain('Schema initialization failed');
  expect(v.el.querySelector('textarea')?.readOnly).toBe(false);
  expect(doc.getSnapshot()).toMatchObject({source:raw,dirty:true});expect(v.el.querySelector('script')).toBeNull();
});
