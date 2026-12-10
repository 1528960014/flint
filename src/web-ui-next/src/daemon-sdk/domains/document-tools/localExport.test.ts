import {afterEach,expect,it,vi} from 'vitest';
import {setDesktopHostBridgeOverrideForTests} from '../../hostBridge';
import type { DesktopHostBridge } from '../../types/common';
import {saveLocalPdf} from './localExport';
afterEach(()=>{setDesktopHostBridgeOverrideForTests(undefined);vi.restoreAllMocks();});
it('uses only the viewer-selected path, never the peer path or a workspace write on cancel',async()=>{
  const save=vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce('picked.pdf'),writeFile=vi.fn();
  setDesktopHostBridgeOverrideForTests({host:'electron',window:{label:'main',supportsNativeControls:true},dialog:{save},fs:{writeFile}} as unknown as DesktopHostBridge);
  const bytes=Uint8Array.of(1,2);
  expect(await saveLocalPdf('/peer/private/report.annotated.pdf',bytes)).toBe('cancelled');
  expect(writeFile).not.toHaveBeenCalled();expect(save.mock.calls[0]?.[0].defaultPath).toBe('report.annotated.pdf');
  expect(await saveLocalPdf('/peer/private/report.annotated.pdf',bytes)).toBe('saved');
  expect(writeFile).toHaveBeenCalledWith('picked.pdf',bytes);
});
