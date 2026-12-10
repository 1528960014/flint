import {guestBaseCss,readVisualPalette} from './palette';
import { KiB, withinBytes } from './scope';
/** Static is a separate trust level from executable Figure; the frame receives NO
 * script permission, no port, no base URL, no resource-bearing tags/attributes. */
export async function staticDocument(html:string, css='', palette=readVisualPalette(), readOnly=false) {
  if (!withinBytes(html, 1024*KiB) || !withinBytes(css,64*KiB)) throw Error('静态文档过大');
  const {default:purify}=await import('dompurify');
  let safe=purify.sanitize(html, {USE_PROFILES:{html:true,svg:true},
    FORBID_TAGS:['script','iframe','object','embed','base','meta','link','a','form','foreignObject','image','use','animate','animateMotion','animateTransform','set','video','audio','source','picture','img','feImage','input-image'],
    FORBID_ATTR:['src','srcset','srcdoc','href','xlink:href','action','formaction','poster','target','xml:base','autofocus','ping'],
    ADD_TAGS:['style'],
  });
  if(readOnly){
    const template=document.createElement('template');template.innerHTML=safe;
    for(const field of template.content.querySelectorAll('input,textarea,select,button'))field.setAttribute('disabled','');
    for(const field of template.content.querySelectorAll('[contenteditable]'))field.removeAttribute('contenteditable');
    safe=template.innerHTML;
  }
  // Only inert CSS in the guest; never interpolate style text into an HTML tag.
  const style=document.createElement('style');
  style.textContent=css.replace(/</g,'\\3c ');
  const policy="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-src 'none'";
  return '<!doctype html><html data-flint-reduced-motion="'+(palette.reduced?'reduce':'no-preference')+'"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="'+policy+
    '"><meta name="referrer" content="no-referrer"><style>'+guestBaseCss(palette)+'body{margin:12px}svg{max-width:100%}</style>'+style.outerHTML+safe;
}
