/* Pure helpers for the v0.5 inventory and distribution controls. */
export const DEFAULT_RULES = Object.freeze({tiers:[1,1,1],lesserChance:50,rangedChance:50,shieldChance:50,specialMaterialChance:5});
export const DEFAULT_PERMISSIONS = Object.freeze({deposit:true,withdraw:true,claim:true,claimMode:'approval',showPartyInventory:false});
export function validateRules(input={}) {
 const tiers=(Array.isArray(input.tiers)?input.tiers:[1,1,1]).map(Number);
 if(tiers.length!==3||tiers.some(n=>!Number.isInteger(n)||n<0||n>1000)||tiers.reduce((a,b)=>a+b,0)<1||tiers.reduce((a,b)=>a+b,0)>1000)throw new Error('Tier weights must be three nonnegative integers totaling 1–1000.');
 const result={tiers};
 for(const k of ['lesserChance','rangedChance','shieldChance','specialMaterialChance']){
  const n=Number(input[k]??DEFAULT_RULES[k]);
  if(!Number.isInteger(n)||n<0||n>100)throw new Error(`${k} must be an integer from 0–100.`);
  result[k]=n;
 }
 return result;
}
export function tierForRoll(n,weights){if(!Number.isInteger(n)||n<1||n>weights.reduce((a,b)=>a+b,0))throw new Error('Invalid tier die.');return n<=weights[0]?'Minor':n<=weights[0]+weights[1]?'Medium':'Major';}
export function rulePercent(n,chance){return n<=chance;}
export function validatePermissions(input){
 const r={...DEFAULT_PERMISSIONS};for(const k of ['deposit','withdraw','claim','showPartyInventory'])r[k]=input?.[k]===true;
 r.claimMode=['free','approval'].includes(input?.claimMode)?input.claimMode:'approval';return r;
}
export function reviewStatus(flags={}){
 if(['ready','partial','needs-review'].includes(flags.reviewStatus))return flags.reviewStatus;
 return flags.nativeMatch && flags.enhancementReviewed!==false && flags.placeholder!==true?'ready':flags.nativeMatch?'partial':'needs-review';
}
export function categoryForItem(item){
 const t=String(item.type||'').toLowerCase(), name=String(item.name||'').toLowerCase();
 const sub=String(item.system?.subType||'').toLowerCase();
 if(t==='weapon')return 'weapon';if(t==='equipment')return 'equipment';
 if(t==='consumable'||['potion','scroll','wand'].includes(sub))return 'consumable';
 if(/ring|rod|staff|wondrous/.test(name))return 'magic';return 'other';
}
export function signatureForUndo(doc){return JSON.stringify({name:doc.name,type:doc.type,img:doc.img,system:doc.system});}
export function filterHistory(hist,query='',action='all'){
 const q=String(query).trim().toLowerCase();return hist.filter(h=>(action==='all'||h.action===action)&&(!q||[h.action,h.who,h.detail,h.at,h.id].some(v=>String(v??'').toLowerCase().includes(q))));
}
export function sanitizeBackupShape(b){
 if(!b||b.schema!=='party-loot-backup-v1'||!Array.isArray(b.items)||b.items.length>750)throw new Error('Backup is not a supported Party Loot backup (maximum 750 items).');
 if(!b.items.every(it=>it&&typeof it.name==='string'&&it.name.length<=160&&typeof it.type==='string'&&typeof it.system==='object'))throw new Error('Backup has invalid item data.');
 if(!b.settings||typeof b.settings!=='object')throw new Error('Backup is missing settings.');
 return b;
}
