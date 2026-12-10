// @vitest-environment node
import {expect,it} from 'vitest';
import {pdfPoint,viewportPoints} from './pdfReviewGeometry';

it('reprojects actual PDF.js cropped mixed-size pages at all quarter turns and zoom limits',async()=>{
  const [{PDFDocument,degrees},reader]=await Promise.all([import('pdf-lib'),import('pdfjs-dist/legacy/build/pdf.mjs')]);
  const source=await PDFDocument.create(),first=source.addPage([320,240]),second=source.addPage([640,800]);
  first.setCropBox(7,11,88,105);first.setRotation(degrees(90));second.setCropBox(21,30,310,515);
  const task=reader.getDocument({data:await source.save(),isEvalSupported:false});
  try {
    const pdf=await task.promise;
    for(const n of [1,2]){
      const page=await pdf.getPage(n);
      for(const angle of [0,90,180,270])for(const scale of [.25,1,4]){
        const vp=page.getViewport({scale,rotation:(page.rotate+angle)%360});
        const original=[55,83], [x,y]=viewportPoints(original,vp)[0]!;
        const rect={left:17,top:32,width:vp.width*.75,height:vp.height*.75};
        const stored=pdfPoint(17+x!*.75,32+y!*.75,rect,vp);
        expect(stored[0]).toBeCloseTo(55,9);expect(stored[1]).toBeCloseTo(83,9);
      }
      page.cleanup();
    }
  }finally{await task.destroy();}
});
