/** Locale follows the current renderer document, not the machine that produced the snapshot. */
const locale=()=>document.documentElement.lang || navigator.language;
export const visualFormat={
  formatNumber:(value:number,options:Intl.NumberFormatOptions)=>new Intl.NumberFormat(locale(),options).format(value),
  formatDate:(value:Date|number,options:Intl.DateTimeFormatOptions)=>new Intl.DateTimeFormat(locale(),options).format(value),
};
