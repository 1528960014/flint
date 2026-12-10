import {expect,it} from 'vitest';
import {clampZoom,pdfPoint,selectionQuads,viewportPoints} from './pdfReviewGeometry';
import {pdfBounds} from './pdfReview';
const page=new DOMRect(120,70,300,500);
// Cropped, rotated, non-square page, displayed at half its CSS viewport dimensions.
const viewport={width:600,height:1000,convertToPdfPoint:(x:number,y:number)=>[20+y/2,40+x/2],
  convertToViewportPoint:(x:number,y:number)=>[2*(y-40),2*(x-20)]};
it('stores PDF user points under rotation, nonzero page origins and desktop scale',()=>{
  expect(pdfPoint(160,130,page,viewport)).toEqual([80,80]);
  const q=selectionQuads([new DOMRect(160,130,50,10),new DOMRect(0,0,10,10)],page,viewport);
  expect(q).toEqual([80,80,80,130,90,80,90,130]);expect(pdfBounds(q)).toEqual([80,80,90,130]);
  expect(viewportPoints(q,viewport)).toEqual([[80,120],[180,120],[80,140],[180,140]]);
});
it('clips selection rectangles to one page and clamps reader zoom',()=>{
  expect(selectionQuads([new DOMRect(100,60,30,30)],page,viewport)).toEqual([20,40,20,50,40,40,40,50]);
  expect([0,175,401].map(clampZoom)).toEqual([25,175,400]);
});
