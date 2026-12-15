/*
 * Party Loot 0.6 — PF1e v10.8 physical item boundary checks.
 * No character or stash is mutated by this module; callers must explicitly
 * perform Foundry document writes after validation.
 */
export const PHYSICAL_TYPES = Object.freeze(['loot','equipment','weapon','consumable','container']);
export const MAX_STACK = 99999;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const finiteNonnegative = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
function copy(input) { return structuredClone(input); }
function quantity(value) {
  if (typeof value === 'string' && /^\d{1,5}$/.test(value.trim())) value = Number(value.trim());
  return Number.isInteger(value) && value > 0 && value <= MAX_STACK ? value : null;
}
export function strictQuantity(value){return quantity(value);}
export function inspectPhysicalItem(source,{repair=true}={}) {
 const errors=[], fixes=[], warnings=[];
 if (!isObject(source)) return {ok:false,data:null,errors:['Item data must be an object.'],fixes,warnings};
 let data;
 try { data=copy(source); } catch {return {ok:false,data:null,errors:['Item data cannot be safely cloned.'],fixes,warnings};}
 if (!PHYSICAL_TYPES.includes(data.type)) errors.push(`Unsupported inventory Item type: ${String(data.type||'(missing)')}.`);
 if (typeof data.name !== 'string' || !data.name.trim() || data.name.length>300) errors.push('Item name is missing or invalid.');
 if (!isObject(data.system)) errors.push('PF1e physical Item system data must be an object.');
 if (!errors.length) {
  const sys=data.system;
  const qty=quantity(sys.quantity ?? 1);
  if (qty===null) errors.push('Quantity must be a whole number between 1 and 99999.');
  else if (sys.quantity!==qty) {if(repair){sys.quantity=qty;fixes.push('quantity');}else errors.push('Quantity needs normalization.');}
  const w=sys.weight;
  if (w===undefined || w===null) {
   if (repair){sys.weight={value:0};fixes.push('weight.value (missing)');}else errors.push('Weight object missing.');
  } else if (finiteNonnegative(w)) {
   if(repair){sys.weight={value:w};fixes.push('weight number → weight.value');}else errors.push('Weight is a number, not an object.');
  } else if(isObject(w)) {
   if (!finiteNonnegative(w.value)){
    if(w.value===undefined || w.value===null){if(repair){sys.weight={...w,value:0};fixes.push('weight.value (missing)');}else errors.push('Weight value missing.');}
    else errors.push('Weight value must be a finite nonnegative number.');
   }
  } else errors.push('Weight must be {value: number} or a repairable nonnegative number.');
  const price=sys.price;
  if(price===undefined || price===null){if(repair){sys.price=0;fixes.push('price (missing)');}else errors.push('Item price missing.');}
  else if(!finiteNonnegative(price)){
   if(typeof price==='string'&&/^(?:\d+)(?:\.\d+)?$/.test(price.trim()) && Number.isFinite(Number(price))){if(repair){sys.price=Number(price);fixes.push('price string → number');}else errors.push('Price needs normalization.');}
   else errors.push('Price must be a finite nonnegative number.');
  }
  if(sys.description===undefined||sys.description===null){if(repair){sys.description={value:''};fixes.push('description (missing)');}else errors.push('Description object missing.');}
  else if(typeof sys.description==='string') {if(repair){sys.description={value:sys.description};fixes.push('description string → object');}else errors.push('Description needs normalization.');}
  else if(!isObject(sys.description)) errors.push('Description must be a PF1e description object.');
  else if(sys.description.value===undefined){if(repair){sys.description.value='';fixes.push('description.value (missing)');}else errors.push('Description.value missing.');}
  else if(typeof sys.description.value!=='string') errors.push('Description.value must be text.');
  if(sys.uses!==undefined && sys.uses!==null && !isObject(sys.uses))errors.push('Uses must be a PF1e resource object.');
  if(sys.enh!==undefined && sys.enh!==null && (!Number.isInteger(sys.enh)||sys.enh<0||sys.enh>10))errors.push('Enhancement must be a whole number from 0 to 10.');
  if(sys.cl!==undefined && sys.cl!==null && (!Number.isFinite(sys.cl)||sys.cl<0))errors.push('Caster level must be a nonnegative number.');
  if(sys.identified!==undefined && typeof sys.identified!=='boolean')errors.push('Identified must be a boolean.');
  if(data.type==='container' && isObject(sys.contents) && Object.keys(sys.contents).length)warnings.push('Container references may require manual review after moving.');
 }
 return {ok:!errors.length,data,errors,fixes,warnings};
}
export function safePhysicalItem(source,options={}){
 const result=inspectPhysicalItem(source,options);
 if(!result.ok)throw new Error(`Unsafe PF1e Item ${typeof source?.name==='string'?`"${source.name}"`:''}: ${result.errors.join(' ')}`);
 return result.data;
}
export function prepareForCreate(source,options={}){
 const data=safePhysicalItem(source,options);
 delete data._id;delete data.id;
 return data;
}
export function assertTransferCount(count,available){
 const max=quantity(available);
 if(max===null)throw new Error('The source item has an invalid stack quantity; transfer stopped.');
 if(!Number.isInteger(count) || count<1 || count>max)throw new Error(`Transfer quantity must be an integer between 1 and ${max}.`);
 return count;
}
/* Foundry/PF1e document-level preflight when available (no database mutation). */
export function validateWithFoundry(data,parent){
 const Constructor=globalThis.CONFIG?.Item?.documentClass;
 if(typeof Constructor!=='function')return {checked:false};
 let doc;
 try{
  doc=new Constructor(data,{parent});
  if(typeof doc.validate==='function' && doc.validate({strict:true})===false)throw new Error('Foundry validation returned false.');
 }catch(error){throw new Error(`PF1e rejected item "${data.name}": ${error.message}`);}
 return {checked:true};
}
