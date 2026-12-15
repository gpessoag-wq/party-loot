import {startGuided, advanceGuided, BASES} from './guided.mjs';
import {DEFAULT_RULES, DEFAULT_PERMISSIONS, validateRules, validatePermissions, reviewStatus, categoryForItem, signatureForUndo, filterHistory, sanitizeBackupShape} from './quality.mjs';
import {inspectPhysicalItem, safePhysicalItem, prepareForCreate, strictQuantity, assertTransferCount, validateWithFoundry} from './item-safety.mjs';
import {guardedMove} from './inventory-ops.mjs';
/* Party Loot for Foundry VTT 11 / PF1e 10.8
 * Data: user-provided THE TRUE TABLES OF RANDOM LOOT.xlsx
 * All authoritative document mutations are executed by one active GM client.
 */
const MODULE = "party-loot";
const SOCKET = `module.${MODULE}`;
const PACK = `modules/${MODULE}`;
const GRADES = ["Lesser Minor", "Greater Minor", "Lesser Medium", "Greater Medium", "Lesser Major", "Greater Major"];
const CATEGORIES = ["Random", "Armor and Shields", "Weapons", "Potions", "Rings", "Rods", "Scrolls", "Staves", "Wands", "Wondrous Items"];
let catalog = null;
let app = null;
let taskQueue = Promise.resolve();
const pending = new Map();
const compendiumCache = new Map();
const CARD_ICON = "icons/containers/chest/chest-wooden-brown.webp";

function clean(value) { return String(value ?? "").replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function safeUrl(url) { try { const u = new URL(String(url)); return ["https:","http:"].includes(u.protocol) ? u.href : ""; } catch {return "";} }
function normalized(s) { return String(s??"").normalize('NFD').replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, ""); }
function roll100() { return Math.floor(Math.random()*100)+1; }
function chooseRange(entries, n) { return (entries??[]).find(e => e.min<=n && e.max>=n); }
function oneGM() { return game.users?.filter?.(u=>u.active && u.isGM)?.sort((a,b)=>a.id.localeCompare(b.id))?.[0] ?? null; }
function stash() { const id=game.settings.get(MODULE,"stashActorId");return id ? game.actors?.get(id) : null; }
function numberQuantity(item) { return strictQuantity(item?.system?.quantity ?? 1) ?? 0; }
function formatGP(value) { const t=String(value??"");const m=t.match(/([\d,.]+)\s*(gp|sp|cp|pp)\b/i);if(!m)return 0;let str=m[1];if(str.includes(',')&&str.includes('.'))str=str.replace(/,/g,'');else if(str.includes(','))str=str.replace(/,/g,'');let n=Number(str)||0;return n*({gp:1,sp:.1,cp:.01,pp:10}[m[2].toLowerCase()]??1); }
function message(text, level="info") { ui.notifications[level](`[Party Loot] ${text}`); }
function uuid() { return foundry.utils.randomID(16); }
function state() { return stash()?.getFlag(MODULE,"history") ?? []; }
function isGM() { return !!game.user?.isGM; }
function canRoll() { return isGM() || game.settings.get(MODULE,"playerRolls"); }
function permissions(){return {...DEFAULT_PERMISSIONS,...game.settings.get(MODULE,"partyPermissions")};}
function rules(){return validateRules(game.settings.get(MODULE,"treasureRules")||DEFAULT_RULES);}
function canWithdraw() { return isGM() || (game.settings.get(MODULE,"playerWithdraw") && permissions().withdraw); }
function userOwnsActor(user,actor) { return !!(user&&actor&&(user.isGM || actor.testUserPermission(user,"OWNER"))); }
function isPlaceholder(name) { return /\bwith\b|\broll\b|special abilit|^armor or shield|^weapon\s*\+|^armor\s*\+|^shield\s*\+|^wondrous item|^potion\s*\(|^scroll\s*\(|^wand\s*\(/i.test(name); }

async function loadCatalog() {
  if (catalog) return catalog;
  const response=await fetch(`${PACK}/data/catalog.json`);
  if (!response.ok) throw new Error(`Could not load catalog: ${response.status}`);
  catalog=await response.json();return catalog;
}
function findSection(sectionId) { return catalog?.sections.find(s=>s.id===sectionId); }
function sectionFor(category, grade, slot=null) {
  const xs=catalog.sections.filter(s=>s.category===category && s.grade.toLowerCase()===grade.toLowerCase());
  if (category!=="Wondrous Items") return xs.find(s=> /magic/i.test(s.name)) || xs[0];
  const choices=xs.filter(s=> normalized(s.slot).startsWith(normalized(slot)) || normalized(slot).startsWith(normalized(s.slot)));
  return choices[0]??null;
}
function selectedBucket(section, trace) {
  if (section.buckets.length===1)return section.buckets[0];
  const percentile=roll100();
  // A/B/C split probabilities are explicitly recorded in the original XLSX.
  const b=chooseRange(section.selection,percentile);
  if (!b) throw new Error(`Table ${section.name}: result group distribution does not cover ${percentile}.`);
  trace.push(`${section.name}: bucket ${b.name} [d100=${percentile}]`);
  const picked=section.buckets.find(x=>x.name===b.name);
  if (!picked) throw new Error(`Bucket ${b.name} not found in ${section.name}.`);
  return picked;
}
function drawFromSection(section,trace) {
  if (!section)throw new Error("Roll table not found.");
  const bucket=selectedBucket(section,trace);
  let n=roll100(),matches=bucket.entries.filter(e=>e.min<=n&&e.max>=n),tries=0;
  while((!matches.length || /^roll again$/i.test(matches[0].name)) && tries++<40){
    trace.push(`${section.name} / ${bucket.name} [d100=${n}] → ${matches.length?"Roll again in original sheet":"range missing in original sheet"}; rerolling this d100.`);
    n=roll100();matches=bucket.entries.filter(e=>e.min<=n&&e.max>=n);
  }
  const entry=matches[0];
  if (!entry)throw new Error(`Table ${section.name}: no valid result after repeated d100 rolls. Check the original worksheet.`);
  trace.push(`${section.name} / ${bucket.name} [d100=${n}] → ${entry.name}`+(matches.length>1?" (warning: overlapping range in original sheet)":""));
  return {entry,section};
}
function directRoll(sectionId) {
  const section=findSection(sectionId),trace=[];
  const initial=drawFromSection(section,trace);
  const expanded=followEntry(initial,trace);
  if(/^Special abilities/i.test(section.name)){
    expanded.generic=true;
    expanded.notes=[...(expanded.notes??[]),"Standalone special ability: apply manually to the appropriate equipment."];
  }
  return {...expanded,category:section.category,grade:section.grade};
}
function matchSpecificSection(category,text) {
  const t=normalized(text);
  const words=["lesser minor","greater minor","lesser medium","greater medium","lesser major","greater major"];
  const grade=words.find(x=>t.includes(normalized(x)));if(!grade)return null;
  return catalog.sections.find(s=>s.category===category && normalized(s.grade)===normalized(grade) && /specific/i.test(s.name))??null;
}
function isGenericWeaponOrArmor(s) {return /^(?:weapon|armor or shield|armor|shield)\s*\+\d/i.test(s);}
function followEntry(first,trace,options={}) {
 let chosen=first.entry, section=first.section, depth=0, generic=false, notes=[];
 while(depth++<6) {
  const nested=matchSpecificSection(section.category,chosen.name);
  if(nested){const found=drawFromSection(nested,trace);chosen=found.entry;section=found.section;continue;}
  if(isGenericWeaponOrArmor(chosen.name)) {
   generic=true;
   const weaponMode=options.weaponMode==="Ranged"?"Ranged":"Melee";
   const armorMode=options.armorMode==="Shield"?"shield":"armor";
   notes.push(`This is a generic item: select the base equipment. Ability type: ${section.sheet==="WEAPONS"?weaponMode:armorMode}.`);
   const firstPart=chosen.name.split(/\s+or\s+\+?\d+\s+shield\b/i)[0];
   const abilityPattern=/(one|two|three|four|[1-4])\s*\+(\d+)\s*special abilit/gi;
   const numberByWord={one:1,two:2,three:3,four:4};
   const abilityRolls=[];
   for(const m of firstPart.matchAll(abilityPattern)){
    const count=numberByWord[m[1].toLowerCase()] ?? Number(m[1]);
    const level=m[2];
    const targetName=section.sheet==="WEAPONS"?`Special abilities (${weaponMode} +${level})`:`Special abilities (+${level} ${armorMode})`;
    const target=catalog.sections.find(s=>s.sheet===section.sheet&&s.name===targetName);
    if(!target){notes.push(`Table ${targetName} not found; complete this manually.`);continue;}
    for(let i=0;i<count;i++)abilityRolls.push(drawFromSection(target,trace).entry.name);
   }
   if(abilityRolls.length)chosen={...chosen,name:`${chosen.name} — ${abilityRolls.join("; ")}`};
  }
  break;
 }
 if(depth>=6)notes.push("Roll table depth limit reached; finish manually.");
 return {entry:chosen,section,trace,generic,notes};
}
function generation(category,tier,gradeMode="Auto",options={}) {
 const trace=[];let cat=category;
 if(cat==="Random"){
  const n=roll100();const m=chooseRange(catalog.categoryTable.map(x=>({...x,...x[tier.toLowerCase()]})).filter(x=>x.min),n);
  if(!m)throw new Error(`Treasure category table has no result for ${tier}: ${n}`);
  cat=({"Armor and shields":"Armor and Shields","Wondrous items":"Wondrous Items"})[m.name]??m.name;
  trace.push(`Category (${tier}) [d100=${n}] → ${cat}`);
 }
 let grade=gradeMode!=="Auto"?gradeMode:`${roll100()<=50?"Lesser":"Greater"} ${tier}`;
 if (gradeMode==="Auto")trace.push(`Subtier ${grade}: equal lesser/greater probability (module option).`);
 if(["Potions","Scrolls","Wands"].includes(cat)){
  const mapping={Potions:"POTIONSOILS",Scrolls:"SCROLLS",Wands:"WANDS"};const gen=catalog.generators[mapping[cat]];
  const n=roll100();const result=gen.rows.find(x=>{const r=x[tier.toLowerCase()];return r&&r.min<=n&&r.max>=n;});
  if(!result)throw new Error(`Table ${cat}/${tier} does not cover d100=${n}`);
  const label={Potions:"Potion/Oil",Scrolls:"Scroll",Wands:"Wand"}[cat];
  trace.push(`${cat} [d100=${n}] → spell level ${result.level}, caster level ${result.caster}`);
  const item={name:`${label} (spell level ${result.level}; CL ${result.caster})`,url:gen.url,cell:""};
  return {entry:item,section:{name:cat,category:cat,grade,tier},category:cat,grade,trace,generic:true,notes:["The original sheet does not specify a spell; consult the external generator and update the item before use."]};
 }
 let slot=null;
 if(cat==="Wondrous Items"){
  const n=roll100(),r=chooseRange(catalog.wondrousSlots,n);
  if(!r)throw new Error("Wondrous item slot table is incomplete.");
  slot=({Belts:"Belt",Eyes:"Eye",Hands:"Hand"})[r.name]??r.name;
  trace.push(`Wondrous item slot [d100=${n}] → ${r.name}`);
 }
 let section=sectionFor(cat,grade,slot);
 if(!section && gradeMode==="Auto"){
  // Some rarities have only one published subtype for a selected category.
  const other=`${grade.startsWith("Lesser")?"Greater":"Lesser"} ${tier}`;
  section=sectionFor(cat,other,slot);
  if(section){grade=other;trace.push(`Using available roll table: ${grade}.`);}
 }
 if(!section)throw new Error(`Original spreadsheet does not contain a table for ${cat} / ${grade}${slot?` / ${slot}`:''}. Choose a roll table directly.`);
 const start=drawFromSection(section,trace);
 return {...followEntry(start,trace,options),category:cat,grade,slot};
}


/* ===== Shared progressive rolls and player-facing configuration ===== */
const THEME_DEFAULT={bg:"#141d25",panel:"#202d37",deep:"#0f1b26",text:"#e9e8e4",muted:"#b5c2c9",accent:"#e9b96e",border:"#43515b",stripe:"#24323e",buttonText:"#121b22"};
const THEMES={
 midnight:THEME_DEFAULT,
 parchment:{bg:"#eee6d6",panel:"#faf6ed",deep:"#e9dfcb",text:"#302923",muted:"#675c50",accent:"#89602e",border:"#b8a98e",stripe:"#f0e9db",buttonText:"#ffffff"},
 forest:{bg:"#14251d",panel:"#24382c",deep:"#102017",text:"#e5efdf",muted:"#bed2c0",accent:"#b0d58e",border:"#50705a",stripe:"#304235",buttonText:"#12221a"},
 arcane:{bg:"#211b32",panel:"#30293f",deep:"#191426",text:"#eee4ff",muted:"#c6b8de",accent:"#dfb7ff",border:"#5e4e74",stripe:"#3d3350",buttonText:"#191426"}
};
function themePalette(){
 const key=game.settings.get(MODULE,"themePreset");const base=THEMES[key]||THEMES.midnight;
 if(key!=="custom")return {...base};
 const custom=game.settings.get(MODULE,"customColors")||{};return Object.fromEntries(Object.entries(THEME_DEFAULT).map(([k,v])=>[k,/^#[0-9a-fA-F]{6}$/.test(custom[k])?custom[k]:v]));
}
// World-scoped session array. The active GM serializes updates so distinct games do not overwrite one another.
function guidedSessions(){return game.settings.get(MODULE,"guidedSessions")||[];}
function guidedState(id){return guidedSessions().find(s=>s.id===id)||null;}
async function saveGuidedSession(next){
 const xs=guidedSessions().filter(s=>s.id!==next.id);
 xs.unshift(next);
 // Keep active sessions and up to 35 finished sessions; never silently discard an active one.
 const active=xs.filter(s=>s.status==="active");
 const finished=xs.filter(s=>s.status!=="active").slice(0,35);
 await game.settings.set(MODULE,"guidedSessions",[...active,...finished].sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt))));
}
function canDriveSession(user,s){return !!(user&&s&&user.id===s.rollerId);}
function canManageSession(user,s){return !!(user&&s&&(user.isGM||user.id===s.ownerId));}
function partyIds(){return game.settings.get(MODULE,"partyActorIds")||[];}
function inParty(actor){return !!actor&&partyIds().includes(actor.id);}
function allowedActors(user){return game.actors.filter(a=>a.id!==stash()?.id && inParty(a) && userOwnsActor(user,a));}
function getWizardStep(id){return guidedState(id)?.awaiting;}
const SPELL_CACHE=new Map();
async function getSpellCandidates(level,kind="scroll") {
 const key=`${level}/${kind}`;
 if(SPELL_CACHE.has(key))return SPELL_CACHE.get(key);
 const results=[];
 for(const pack of game.packs.filter(x=>x.documentName==="Item" && (x.metadata.packageName==="pf1"||x.metadata.packageType==="world"||x.metadata.packageType==="system"))){
  try{
   const index=await pack.getIndex({fields:["system.level","system.range.units","system.target.value","system.school","system.components","system.materials"]});
   for(const i of index){
    if(i.type!=="spell" || Number(i.system?.level)!==Number(level))continue;
    if(kind==="potion" && (i.system?.range?.units==="personal"||/\bpersonal\b/i.test(String(i.system?.target?.value||""))))continue;
    results.push({name:i.name,uuid:`Compendium.${pack.collection}.${i._id}`,level,school:i.system?.school||"",pack:pack.metadata.label||pack.collection});
   }
  }catch(err){console.warn(`${MODULE} spell compendium could not be indexed`,pack.collection,err);}
 }
 results.sort((a,b)=>a.name.localeCompare(b.name)||a.uuid.localeCompare(b.uuid));
 const dedup=new Set();const unique=results.filter(x=>{const k=normalized(x.name);if(dedup.has(k))return false;dedup.add(k);return true;});
 SPELL_CACHE.set(key,unique);
 return unique;
}
async function wizardRollRequest(data,user){
 if(!user.isGM && !game.settings.get(MODULE,"playerRolls"))throw new Error("The GM has disabled player rolls.");
 const s=guidedState(data.sessionId);if(!s||s.status!=="active"||!s.awaiting)throw new Error("There is no active guided session.");
 if(!canDriveSession(user,s))throw new Error(`Only ${s.rollerName||"the chosen roller"} can roll this step. Use Take the Dice to become the roller.`);
 if(s.id!==data.sessionId||s.step!==data.step)throw new Error("This step was already resolved. Refresh the window.");
 const awaiting=s.awaiting;
 let count=awaiting.faces,chosen=null,rollValue=null;
 if(awaiting.kind==="spell"){
  const available=await getSpellCandidates(s.part.spellLevel,s.part.spellType);
  const manual=String(data.spellName||"").trim().slice(0,140);
  if(data.spellUuid){chosen=available.find(x=>x.uuid===data.spellUuid);if(!chosen)throw new Error("The selected spell is not in a matching-level compendium.");}
  else if(manual){chosen={name:manual,uuid:""};}
  else if(available.length){count=available.length;}
  else chosen={name:`Unresolved level ${s.part.spellLevel} spell`,uuid:""}; // The table can finish without a PF1e spell compendium. This item requires review.
 }
 else if(awaiting.kind==="base" && data.baseName){
  if(!user.isGM)throw new Error("Only the GM can specify base weapons or armor manually.");
  const val=String(data.baseName).trim().slice(0,100);if(!val)throw new Error("Base item name cannot be empty.");chosen={name:val};
 }
 let number=1;
 if(!chosen){
  if(data.manual!==undefined&&data.manual!==null&&data.manual!==""){
   if(!user.isGM)throw new Error("Only the GM can enter die results manually.");
   number=Number(data.manual);if(!Number.isInteger(number)||number<1||number>count)throw new Error(`Invalid die result: enter a value from 1 to ${count}.`);
  }else{
   const roll=await new Roll(`1d${count}`).evaluate({async:true});number=roll.total;
   await roll.toMessage({speaker:{alias:"Party Loot"},flavor:`${clean(user.name)} · ${clean(awaiting.prompt)}`});
  }
  rollValue=number;
 }
 if(awaiting.kind==="spell"){
  if(!chosen){
   const available=await getSpellCandidates(s.part.spellLevel,s.part.spellType);
   chosen=available[number-1];
  }
 }
 const next=advanceGuided(s,number,catalog,awaiting.kind==="spell"?chosen?{name:chosen.name,uuid:chosen.uuid}:{ } :awaiting.kind==="base"?{choice:chosen?.name}:{});
 if(rollValue!==null && !data.manual && awaiting.kind==="spell"){
  // The die result is kept in the shared narrative trace for the spell lottery.
  next.events[next.events.length-2] && (next.events[next.events.length-2].roll=rollValue);
 }
 if(next.status==="complete"){
  let doc=null;
  if(s.options.add)doc=await addItem(next.result);
  await saveGuidedSession(next);
  await publicRoll(next.result,doc?.id);
  await record("Guided Roll",user.name,`${next.result.entry.name} · ${next.events.length} steps`);
  return {notice:`Loot complete: ${next.result.entry.name}`};
 }
 await saveGuidedSession(next);
 if(next.status==="blocked")return {notice:"No valid next table: check the catalog data."};
 return {notice:next.events.at(-1)?.text||"The next step is ready."};
}
function previewGuided(s){
 if(!s)return null;
 const stages={tier:"TREASURE POWER",weaponKind:"WEAPON TYPE",armorKind:"ARMOR / SHIELD",category:"TREASURE CATEGORY",grade:"POWER SUBTIER",material:"EQUIPMENT MATERIAL",materialChoice:"SPECIAL MATERIAL",quality:"SPECIAL QUALITY",slot:"EQUIPMENT SLOT",spellLevel:"SPELL LEVEL",spell:"SPELL SELECTION",bucket:"RESULT GROUP",entry:"TABLE RESULT",base:"BASE EQUIPMENT"};
 const events=(s.events||[]).slice(s.logOffset||0).slice(-70).map((e,i,all)=>({
  ...e,
  text:String(e.text||"").replace(/^(Subtabela escolhida|Tabela atual|Categoria|Subgrau|Material selecionado|Resultado final|Resultado|Grupo|Equipamento-base|Habilidade especial adicionada|Magia escolhida|Próxima etapa):/i,m=>({"Subtabela escolhida:":"Selected table:","Tabela atual:":"Current table:","Categoria:":"Category:","Subgrau:":"Subtier:","Material selecionado:":"Material selected:","Resultado final:":"Final result:","Resultado:":"Result:","Grupo:":"Group:","Equipamento-base:":"Base equipment:","Habilidade especial adicionada:":"Special ability added:","Magia escolhida:":"Spell selected:","Próxima etapa:":"Next step:"})[m]||m),
  hasRoll:e.roll!==null&&e.roll!==undefined&&e.roll!=="",latest:i===all.length-1
 }));
 const latestRoll=[...events].reverse().find(e=>e.hasRoll)||null;
 const kind=s.awaiting?.kind||"";
 const faces=s.awaiting?.faces||0;
 const diceLabel=kind==="spell"?"SPELL PICK":faces>0?`1d${faces}`:"CHOOSE";
 return {id:s.id,ownerName:s.ownerName,rollerId:s.rollerId||s.ownerId,rollerName:s.rollerName||s.ownerName,mode:s.options?.mode||"custom",status:s.status,step:s.step,waiting:!!s.awaiting,prompt:s.awaiting?.prompt||"",kind,faces,diceLabel,phaseLabel:stages[kind]||"NEXT RESULT",
  events,lastRoll:latestRoll?{roll:latestRoll.roll,label:latestRoll.text}:null,result:s.result?.entry?.name||"",complete:s.status==="complete",active:s.status==="active",blocked:s.status==="blocked",cancelled:s.status==="cancelled",
  isSpell:kind==="spell",isBase:kind==="base",isMaterialChoice:kind==="materialChoice",grade:s.part?.grade||"",category:s.part?.category||"",
  tableId:s.awaiting?.sectionId||s.currentSectionId||"",tableName:findSection(s.awaiting?.sectionId||s.currentSectionId)?.name||""};
}
async function loadItemMatch(name){
 const key=normalized(name);if(!key)return null;
 const mappedUuid=savedMappings()[key];
 if(mappedUuid){
  const mapped=await fromUuid(mappedUuid).catch(()=>null);
  if(mapped?.documentName==="Item")return mapped.toObject();
 }
 if(isPlaceholder(name))return null;
 if(compendiumCache.has(key))return compendiumCache.get(key);
 const packs=game.packs.filter(p=>p.documentName==="Item" && (["system","world"].includes(p.metadata.packageType)||p.metadata.packageName==="pf1"));
 for(const pack of packs){
  try{
   const index=await pack.getIndex();const exact=index.find(e=>normalized(e.name)===key);
   if(exact){const source=await pack.getDocument(exact._id);if(source){const obj=source.toObject();compendiumCache.set(key,obj);return obj;}}
  }catch(err){console.warn(`${MODULE} compendium could not be indexed`,pack.collection,err);}
 }
 compendiumCache.set(key,null);return null;
}
function savedMappings(){return game.settings.get(MODULE,"itemMappings")||{};}
function transactions(){return stash()?.getFlag(MODULE,"transactions")||[];}
function requestsForClaims(){return game.settings.get(MODULE,"claims")||[];}
function auditDate(){return new Date().toISOString();}
function itemMeta(result) {
 const e=result.entry;
 return {url:safeUrl(e.url),origin:`${result.section?.name??result.category}${e.cell?` · ${e.cell}`:""}`,priceText:e.price??"",trace:result.trace??[],placeholder:!!result.generic,sourceSheet:result.section?.sheet??"",addedBy:game.user.id};
}
async function sourceItem(result,{lookup=true,quantity=1}={}) {
 const e=result.entry;let matched=null;
 const magic=result.generated||{};
 if(magic.spellUuid && ["potion","scroll","wand"].includes(magic.spellType)){
  const spell=await fromUuid(magic.spellUuid).catch(()=>null);
  if(spell?.type==="spell"){
   const cls=globalThis.pf1?.documents?.item?.ItemSpellPF ?? CONFIG.Item.documentClasses?.spell;
   if(typeof cls?.toConsumable==="function"){
    try{
     const converted=await cls.toConsumable(spell.toObject(),magic.spellType,{cl:magic.casterLevel,sl:magic.spellLevel,uses:magic.spellType==="wand"?50:1,identified:true});
     const raw=converted?.toObject?.()||converted;
     if(raw?.type==="consumable")matched=foundry.utils.deepClone(raw);
    }catch(err){console.warn(`${MODULE} PF1e native conversion unavailable`,err);}
   }
  }
 }
 if(!matched && magic.baseName){
  const base=await loadItemMatch(magic.baseName);
  if(base && (base.type==="weapon"||base.type==="equipment")){
   matched=foundry.utils.deepClone(base);
   const enhancement=Number(String(magic.entry?.name||"").match(/\+(\d+)/)?.[1]||0);
   if(enhancement>0){matched.system??={};matched.system.enh=enhancement;
    // The PF1e system recalculates derived weapon/armor properties from `enh`.
    matched.system.masterwork=true;
    // Price includes only the base enhancement; special abilities and materials remain GM-reviewed.
    const basePrice=Number(matched.system.price);
    if(Number.isFinite(basePrice))matched.system.price=basePrice+(enhancement**2)*(base.type==="weapon"?2000:1000)+(base.type==="weapon"?300:150);
   }
  }
 }
 if(!matched && lookup)matched=await loadItemMatch(e.name);
 const data=matched ? foundry.utils.deepClone(matched):{
  name:e.name, type:"loot", img:"icons/containers/bags/sack-cloth-tan.webp",
  system:{subType:"misc",quantity:1,weight:{value:0},price:formatGP(e.price),description:{value:""}}
 };
 delete data._id;delete data.id;
 if(!matched && magic.spellType){
  data.type="consumable";
  data.img=({potion:"icons/consumables/potions/potion-red-round.webp",scroll:"icons/sundries/scrolls/scroll-bound-black-brown.webp",wand:"icons/weapons/wands/wand-carved-stone-shard.webp"})[magic.spellType];
  data.system.subType=magic.spellType;data.system.cl=magic.casterLevel;
  const spellPrice=(Number(magic.spellLevel)===0?0.5:Number(magic.spellLevel)||1)*(Number(magic.casterLevel)||1)*({potion:50,scroll:25,wand:750}[magic.spellType]||0);
  data.system.price=spellPrice; // Base-price estimate; expensive spell components are not included.
  data.system.uses={value:magic.spellType==="wand"?50:1,maxFormula:magic.spellType==="wand"?"50":"1",per:"single"};
 }
 data.name=e.name;data.system??={};data.system.quantity=quantity;
 data.flags??={};data.flags[MODULE]={...itemMeta(result),spellUuid:magic.spellUuid||"",spellLevel:magic.spellLevel??null,casterLevel:magic.casterLevel??null,spellType:magic.spellType||"",placeholder:!matched || !!(magic.spellType&&!matched),nativeMatch:!!matched,autoGenerated:!!magic.spellType||!!magic.baseName,enhancementReviewed:!magic.abilities?.length,reviewStatus: matched && !magic.abilities?.length && !magic.specialMaterial ? "ready" : matched ? "partial" : "needs-review"};
 if(matched && (magic.abilities?.length||magic.specialMaterial||magic.extra?.length)){
  const notes=[...(magic.abilities||[]).map(a=>a.name),...(magic.specialMaterial?[`Material: ${magic.specialMaterial}`]:[]),...(magic.extra||[])];
  data.system.description??={value:""};data.system.description.value=(data.system.description.value||"")+`<hr/><p><strong>Party Loot: properties requiring GM review</strong></p><p>${notes.map(clean).join("; ")}</p>`;
 }
 if(!matched){
  const url=safeUrl(e.url),desc=["<p>Imported from the loot table. Full mechanical effects are not configured.</p>"];
  if(e.price)desc.push(`<p>Original value: ${clean(e.price)}</p>`);
  if(url)desc.push(`<p>Reference: <a href="${clean(url)}" target="_blank" rel="noopener noreferrer">Open source</a></p>`);
  if(result.notes?.length)desc.push(`<p>${result.notes.map(clean).join(" ")}</p>`);
  if(magic.spellType)desc.push("<p><strong>To review:</strong> the spell was recorded without automation. Review targets, components, price, and PF1e actions.</p>");
  data.system.description={value:desc.join("")};
 }
 return safePhysicalItem(data);
}

function checkPreparedItem(input,actor){
 const data=prepareForCreate(input);
 validateWithFoundry(data,actor);
 return data;
}

async function ensureStash(){
 let actor=stash();if(actor)return actor;
 if(!isGM())throw new Error("Only the GM can create the Party Stash.");
 actor=await Actor.create({name:"Party Stash",type:"npc",img:CARD_ICON,ownership:{default:2},flags:{[MODULE]:{stash:true,history:[]}}});
 if(!actor)throw new Error("Could not create the stash Actor.");
 await game.settings.set(MODULE,"stashActorId",actor.id);
 return actor;
}
async function record(action,who,detail,meta={}){
 const actor=stash();if(!actor)return;
 const current=state();
 current.unshift({id:uuid(),who,action,detail,at:auditDate(),meta});
 await actor.setFlag(MODULE,"history",current.slice(0,120));
}
async function addItem(result){
 const actor=await ensureStash();const data=await sourceItem(result,{lookup:true});
 const docs=await actor.createEmbeddedDocuments("Item",[checkPreparedItem(data,actor)]);
 if(!docs?.length)throw new Error("The item was rolled but could not be added to the stash.");
 return docs[0];
}
async function publicRoll(result,actorId){
 const e=result.entry,link=safeUrl(e.url);
 const parts=[`<div class="pl-chat"><header><strong>Shared Loot — ${clean(result.grade)}</strong></header>`,
 `<p><strong>${clean(e.name)}</strong>${link?` <a href="${clean(link)}" target="_blank" rel="noopener noreferrer" title="Open source">↗ Source</a>`:""}</p>`,
 e.price?`<p>Listed value: ${clean(e.price)}</p>`:"",
 result.generic?`<p><em>Reference-only result: complete item properties manually.</em></p>`:"",
 result.notes?.length?`<p>${result.notes.map(clean).join(" ")}</p>`:"",
 `<details><summary>Roll steps</summary><ol>${result.trace.map(t=>`<li>${clean(t)}</li>`).join("")}</ol></details>`,
 actorId?`<footer>Added to Party Stash.</footer>`:"<footer>Not added to Party Stash.</footer>","</div>"];
 await ChatMessage.create({user:game.user.id,speaker:{alias:"Party Loot"},content:parts.join(""),style:CONST.CHAT_MESSAGE_STYLES.OTHER});
}
async function moveDocument(sourceActor,destActor,itemId,requested){
 return guardedMove(sourceActor,destActor,itemId,requested);
}

async function saveTransfer(done,who,action="Transfer") {
 const store=stash();if(!store)return;
 const current=transactions();const tx={id:uuid(),who,action,...done,status:"done",at:auditDate()};
 current.unshift(tx);await store.setFlag(MODULE,"transactions",current.slice(0,150));return tx;
}
async function restoreTransfer(tx) {
 const src=game.actors.get(tx.fromId),dest=game.actors.get(tx.toId);
 if(!src||!dest)throw new Error("One of the transfer Actors was deleted; cannot undo safely.");
 const item=dest.items.get(tx.destinationId);
 if(!item||numberQuantity(item)!==tx.quantity||signatureForUndo(item.toObject())!==tx.guard)throw new Error("The destination item has changed or moved. Undo is blocked to protect inventory data.");
 let result;
 // Partial stack: restore the ORIGINAL stack instead of creating an extra pile.
 if(tx.sourceBefore>tx.quantity){
  const original=src.items.get(tx.sourceId);
  if(!original||numberQuantity(original)!==tx.sourceBefore-tx.quantity||signatureForUndo(original.toObject())!==tx.sourceAfterGuard)throw new Error("The original stack has changed; undo is blocked to avoid losing edits.");
  await src.updateEmbeddedDocuments("Item",[{_id:original.id,"system.quantity":tx.sourceBefore}]);
  try{await dest.deleteEmbeddedDocuments("Item",[item.id]);}
  catch(error){
   try{await src.updateEmbeddedDocuments("Item",[{_id:original.id,"system.quantity":tx.sourceBefore-tx.quantity}]);}catch(rollback){console.error(`${MODULE} undo rollback failed`,rollback);}
   throw new Error(`Undo failed while removing the destination item: ${error.message}`);
  }
  result={name:item.name,quantity:tx.quantity};
 }else result=await moveDocument(dest,src,item.id,tx.quantity);
 const store=stash();const ledger=transactions().map(t=>t.id===tx.id?{...t,status:"undone",undoneAt:auditDate()}:t);
 await store.setFlag(MODULE,"transactions",ledger);
 return result;
}
function textCSV(v){return `"${String(v??"").replace(/"/g,'""')}"`;}
function inventoryBackup(){
 const actor=stash();return {schema:"party-loot-backup-v1",createdAt:auditDate(),moduleVersion:"0.6.0",settings:{partyActorIds:partyIds(),partyPermissions:permissions(),treasureRules:rules(),itemMappings:savedMappings(),rollPresets:game.settings.get(MODULE,"rollPresets")||[]},items:(actor?.items?.contents||[]).map(i=>{const d=i.toObject();delete d._id;delete d.id;return d;}),history:state(),transactions:transactions(),claims:requestsForClaims(),sessions:guidedSessions()};
}
async function performRequest(data){
 const u=game.users.get(data.userId);if(!u?.active)throw new Error("User is disconnected.");
 const me=isGM(),isMaster=u.isGM;
 if(data.kind==="init"){
  if(!isMaster)throw new Error("Only the GM can create the stash.");
  await ensureStash();return {notice:"Party Stash created."};
 }
 if(data.kind==="auditInventories"){
  if(!isMaster)throw new Error("Only the GM can audit Actor inventories.");
  const scope=data.scope==="party"?"party":"stash";
  const actors=scope==="party"?partyIds().map(id=>game.actors.get(id)).filter(Boolean):[stash()].filter(Boolean);
  const result={scope,actors:actors.length,checked:0,clean:0,repairable:0,blocked:0,findings:[]};
  for(const actor of actors){
   for(const item of actor.items.contents){
    // Spells, feats and classes are not physical inventory items; they are ignored.
    if(!["loot","equipment","weapon","consumable","container"].includes(item.type)){
     if(scope==="stash"){
      result.checked++;result.blocked++;
      if(result.findings.length<40)result.findings.push({actor:actor.name,item:item.name,id:item.id,level:"blocked",details:`Unsupported stash Item type: ${item.type}. Remove or configure manually before transfer.`});
     }
     continue;
    }
    result.checked++;
    const inspection=inspectPhysicalItem(item.toObject());
    const level=!inspection.ok?"blocked":inspection.fixes.length?"repairable":"clean";
    result[level]++;
    if(level!=="clean" && result.findings.length<40)result.findings.push({actor:actor.name,item:item.name,id:item.id,level,details:inspection.errors.concat(inspection.fixes).join("; ")});
   }
  }
  return {audit:result,notice:`${scope==="party"?"Party":"Stash"} audit: ${result.checked} physical items; ${result.clean} ready, ${result.repairable} legacy data repairable, ${result.blocked} blocked. No data was changed.`};
 }
 if(data.kind==="repairStash"){
  if(!isMaster)throw new Error("Only the GM can repair legacy stash items.");
  const actor=stash();if(!actor)throw new Error("Create the Party Stash first.");
  const report=[];let fixed=0,blocked=0;
  for(const item of actor.items.contents){
   if(!["loot","equipment","weapon","consumable","container"].includes(item.type))continue;
   const check=inspectPhysicalItem(item.toObject());
   if(!check.ok){blocked++;report.push(`${item.name}: ${check.errors.join('; ')}`);continue;}
   if(!check.fixes.length)continue;
   try{
    const correct=checkPreparedItem(check.data,actor);
    // Patch only the fields that actually need repair, never overwrite other PF1e data.
    const patch={_id:item.id};
    for(const key of ["weight","quantity","price","description"]){
     if(JSON.stringify(item.system?.[key])!==JSON.stringify(correct.system?.[key]))patch[`system.${key}`]=correct.system[key];
    }
    if(Object.keys(patch).length>1){await actor.updateEmbeddedDocuments("Item",[patch]);fixed++;}
   }catch(error){blocked++;report.push(`${item.name}: ${error.message}`);}
  }
  return {notice:`Legacy stash repair: ${fixed} repaired, ${blocked} blocked. Party character sheets were not modified.`,report};
 }
 if(data.kind==="clearPartyHistory"){
  if(!isMaster)throw new Error("Only the GM can clear Party History.");
  const store=stash();
  if(!store)throw new Error("Create the Party Stash first.");
  const count=state().length;
  if(!count)return {notice:"Party History is already empty."};
  // This is deliberately NOT recorded in the same flag being cleared.
  // Guided session traces, stash items and Foundry chat are separate.
  await store.setFlag(MODULE,"history",[]);
  return {notice:`Party History cleared (${count} operation${count===1?"":"s"}). Roll sessions, chat, and stash items were not changed.`};
 }
 if(data.kind==="wizardStart"){
  if(!isMaster&&!game.settings.get(MODULE,"playerRolls"))throw new Error("Player rolls are disabled.");
  const next=startGuided(data,catalog,u.id,u.name,rules());
  await saveGuidedSession(next);
  return {notice:"New roll session started. You are rolling; everyone can follow.",sessionId:next.id};
 }
 if(data.kind==="wizardClaim"){
  if(!isMaster&&!game.settings.get(MODULE,"playerRolls"))throw new Error("Player rolls are disabled.");
  const s=guidedState(data.sessionId);
  if(!s||s.status!=="active")throw new Error("This session is no longer active.");
  if(s.rollerId===u.id)return {notice:"You already have the dice.",sessionId:s.id};
  const next=foundry.utils.deepClone(s);
  next.rollerId=u.id;next.rollerName=u.name;
  next.events.push({id:next.events.length+1,roll:null,text:`${u.name} took the dice. Next roll belongs to ${u.name}.`});
  await saveGuidedSession(next);
  return {notice:`You are now rolling for this session.`,sessionId:next.id};
 }
 if(data.kind==="wizardNext")return await wizardRollRequest(data,u);
 if(data.kind==="wizardClearLog"){
  const s=guidedState(data.sessionId);
  if(!s)throw new Error("Session not found.");
  if(!canManageSession(u,s))throw new Error("Only the session creator or GM can clear the shared live log.");
  const next=foundry.utils.deepClone(s);
  next.logOffset=next.events.length;
  await saveGuidedSession(next);
  return {notice:"Live log cleared for this session. The original roll trace is preserved.",sessionId:next.id};
 }
 if(data.kind==="wizardCancel"){
  const s=guidedState(data.sessionId);
  if(!s)throw new Error("Session not found.");
  if(!canManageSession(u,s))throw new Error("Only the session creator or GM can close this session.");
  const next=foundry.utils.deepClone(s);next.status="cancelled";next.awaiting=null;
  await saveGuidedSession(next);return {notice:"Roll session closed.",sessionId:next.id};
 }
 if(data.kind==="wizardArchive"){
  const s=guidedState(data.sessionId);
  if(!s)throw new Error("Session not found.");
  if(!canManageSession(u,s))throw new Error("Only the session creator or GM can remove this session.");
  await game.settings.set(MODULE,"guidedSessions",guidedSessions().filter(x=>x.id!==s.id));
  return {notice:"Session removed from the session selector.",removedId:s.id};
 }
 if(data.kind==="openAll"){
  if(!isMaster)throw new Error("Only the GM can open this window for everyone.");
  game.socket.emit(SOCKET,{action:"open-all",issuedBy:game.user.id,sessionId:uuid()});
  open();return {notice:"Open-window request sent to connected players."};
 }
 if(data.kind==="partySave"){
  if(!isMaster)throw new Error("Only the GM can configure party membership.");
  const ids=[...new Set((Array.isArray(data.ids)?data.ids:[]).filter(x=>typeof x==="string"&&game.actors.get(x)&&x!==stash()?.id))];
  await game.settings.set(MODULE,"partyActorIds",ids);return {notice:`Party membership saved: ${ids.length} Actor(s).`};
 }
 if(data.kind==="roll"){
  // Legacy API compatibility: never bypass the progressive multi-player flow.
  return performRequest({...data,kind:"wizardStart"});
 }
 if(data.kind==="setRules"){
  if(!isMaster)throw new Error("Only the GM can change treasure distributions.");
  await game.settings.set(MODULE,"treasureRules",validateRules(data.rules));
  return {notice:"Treasure probabilities updated for future sessions."};
 }
 if(data.kind==="setPermissions"){
  if(!isMaster)throw new Error("Only the GM can change party permissions.");
  await game.settings.set(MODULE,"partyPermissions",validatePermissions(data.permissions));
  return {notice:"Party permissions saved."};
 }
 if(data.kind==="savePreset"){
  if(!isMaster)throw new Error("Only the GM can save shared rolling presets.");
  const name=String(data.name||"").trim().slice(0,64);if(!name)throw new Error("Enter a preset name.");
  const preset={id:uuid(),name,mode:data.options?.mode==="custom"?"custom":"full",tier:["Minor","Medium","Major"].includes(data.options?.tier)?data.options.tier:"Minor",category:CATEGORIES.includes(data.options?.category)?data.options.category:"Random",grade:GRADES.includes(data.options?.grade)?data.options.grade:"Auto",weaponMode:data.options?.weaponMode==="Ranged"?"Ranged":"Melee",armorMode:data.options?.armorMode==="Shield"?"Shield":"Armor",add:data.options?.add!==false};
  const xs=game.settings.get(MODULE,"rollPresets")||[];
  if(xs.length>=15)throw new Error("Maximum 15 presets. Remove one before adding another.");
  await game.settings.set(MODULE,"rollPresets",[...xs,preset]);return {notice:`Preset ${name} saved.`};
 }
 if(data.kind==="removePreset"){
  if(!isMaster)throw new Error("Only the GM can remove presets.");
  const xs=game.settings.get(MODULE,"rollPresets")||[];
  await game.settings.set(MODULE,"rollPresets",xs.filter(p=>p.id!==data.id));return {notice:"Preset removed."};
 }
 if(data.kind==="mapItem"){
  if(!isMaster)throw new Error("Only the GM can map compendium items.");
  const key=normalized(data.name);if(!key||key.length>160)throw new Error("Invalid loot name.");
  const doc=await fromUuid(String(data.uuid||"")).catch(()=>null);
  if(doc?.documentName!=="Item"||doc?.parent?.documentName==="Actor")throw new Error("Mapping must reference a world Item or compendium Item, not an Actor inventory item.");
  if(!["loot","weapon","equipment","consumable","container"].includes(doc.type))throw new Error("Mapping must reference a PF1e physical inventory item, not a spell, feat, attack, class or effect.");
  const xs={...savedMappings(),[key]:doc.uuid};
  await game.settings.set(MODULE,"itemMappings",xs);
  // Clear the stale exact-match cache so subsequent rolls use the mapped entry.
  compendiumCache.delete(key);
  return {notice:`${data.name} mapped to ${doc.name}. Future rolls will reuse this item.`};
 }
 if(data.kind==="restoreBackup"){
  if(!isMaster)throw new Error("Only the GM can restore a world backup.");
  const b=sanitizeBackupShape(data.backup);
  // Validate all items before creating even the new backup Actor.
  b.items.forEach((item,index)=>{
   try{safePhysicalItem(item);}catch(error){throw new Error(`Backup item #${index+1}: ${error.message}`);}
  });
  const restoreKeys=["stashActorId","partyActorIds","partyPermissions","treasureRules","itemMappings","rollPresets","claims","guidedSessions"];
  const previous=Object.fromEntries(restoreKeys.map(k=>[k,foundry.utils.deepClone(game.settings.get(MODULE,k))]));
  // Create a NEW stash instead of overwriting the old one. The old Actor remains available for rollback.
  const actor=await Actor.create({name:`Party Stash (restored ${new Date().toLocaleDateString('en-US')})`,type:"npc",img:CARD_ICON,ownership:{default:2},flags:{[MODULE]:{stash:true,history:Array.isArray(b.history)?b.history.slice(0,120):[],transactions:Array.isArray(b.transactions)?b.transactions.slice(0,150).map(t=>({...t,status:"archived",restoreNote:"Archived during restore: item and Actor IDs may differ."})):[]}}});
  if(!actor)throw new Error("Could not create the restored stash Actor.");
  try{
   const restoreItems=b.items.map(item=>checkPreparedItem(item,actor));
   for(let i=0;i<restoreItems.length;i+=35){
    const created=await actor.createEmbeddedDocuments("Item",restoreItems.slice(i,i+35));
    if(created?.length!==restoreItems.slice(i,i+35).length)throw new Error("Some backup items could not be restored; rolled back to previous stash.");
   }
   const newIds=(b.settings.partyActorIds||[]).filter(id=>game.actors.get(id)&&id!==actor.id);
   await game.settings.set(MODULE,"stashActorId",actor.id);
   await game.settings.set(MODULE,"partyActorIds",newIds);
   await game.settings.set(MODULE,"partyPermissions",validatePermissions(b.settings.partyPermissions||DEFAULT_PERMISSIONS));
   await game.settings.set(MODULE,"treasureRules",validateRules(b.settings.treasureRules||DEFAULT_RULES));
   await game.settings.set(MODULE,"itemMappings",b.settings.itemMappings||{});
   await game.settings.set(MODULE,"rollPresets",Array.isArray(b.settings.rollPresets)?b.settings.rollPresets.slice(0,15):[]);
   await game.settings.set(MODULE,"claims",Array.isArray(b.claims)?b.claims.slice(0,100).map(c=>c.status==="pending"?{...c,status:"expired",restoreNote:"Expired during stash restoration."}:c):[]);
   if(Array.isArray(b.sessions))await game.settings.set(MODULE,"guidedSessions",b.sessions.slice(0,50));
  }catch(err){
   for(const key of restoreKeys){try{await game.settings.set(MODULE,key,previous[key]);}catch(rollback){console.error(`${MODULE} restore rollback failed for ${key}`,rollback);}}
   await actor.delete().catch(()=>{});throw err;
  }
  return {notice:`Backup restored into a NEW stash (${b.items.length} items). The previous stash Actor was kept for recovery.`};
 }
 const store=stash();if(!store)throw new Error("Create the Party Stash first.");
 if(data.kind==="claim"){
  if(!isMaster&&!permissions().claim)throw new Error("Item claims are disabled.");
  const actor=game.actors.get(data.actorId),item=store.items.get(data.itemId);
  if(!actor||!inParty(actor)||!userOwnsActor(u,actor)||!item)throw new Error("Invalid claim or Actor permissions.");
  const qty=Number(data.quantity);
  if(!Number.isInteger(qty)||qty<1||qty>numberQuantity(item))throw new Error("Invalid claim quantity.");
  const req={id:uuid(),itemId:item.id,itemName:item.name,actorId:actor.id,actorName:actor.name,quantity:qty,userId:u.id,who:u.name,status:"pending",at:auditDate()};
  if(permissions().claimMode==="free"){
   if(!isMaster&&(!game.settings.get(MODULE,"playerWithdraw")||!permissions().withdraw))throw new Error("Player withdrawals are disabled.");
   const done=await moveDocument(store,actor,item.id,qty);const tx=await saveTransfer(done,u.name,"Claim");
   await record("Claim",u.name,`${qty}× ${item.name} → ${actor.name}`,{transactionId:tx.id});
   req.status="approved";req.resolvedAt=auditDate();
  }
  await game.settings.set(MODULE,"claims",[req,...requestsForClaims()].slice(0,100));
  return {notice:req.status==="pending"?`Claim request queued for ${actor.name}.`:`${qty}× ${item.name} claimed by ${actor.name}.`};
 }
 if(data.kind==="resolveClaim"){
  if(!isMaster)throw new Error("Only the GM can approve or reject claims.");
  const xs=requestsForClaims(),req=xs.find(x=>x.id===data.claimId);
  if(!req||req.status!=="pending")throw new Error("Claim was already resolved.");
  if(data.approve){
   const target=game.actors.get(req.actorId),source=store.items.get(req.itemId);
   if(!target||!inParty(target)||!source||numberQuantity(source)<req.quantity)throw new Error("Claim cannot be approved: item unavailable or Actor no longer linked.");
   const done=await moveDocument(store,target,source.id,req.quantity);const tx=await saveTransfer(done,u.name,"Claim approval");
   await record("Claim Approved",u.name,`${req.quantity}× ${req.itemName} → ${req.actorName}`,{transactionId:tx.id,requestId:req.id});
  }
  req.status=data.approve?"approved":"denied";req.resolvedAt=auditDate();req.resolvedBy=u.name;
  await game.settings.set(MODULE,"claims",xs);
  return {notice:`Claim ${req.status}.`};
 }
 if(data.kind==="undoTransfer"){
  if(!isMaster)throw new Error("Only the GM can undo transfers.");
  const tx=transactions().find(x=>x.status==="done");
  if(!tx)throw new Error("No recent transfer to undo.");
  const undone=await restoreTransfer(tx);
  await record("Undo Transfer",u.name,`${undone.quantity}× ${undone.name}: ${game.actors.get(tx.toId)?.name} → ${game.actors.get(tx.fromId)?.name}`,{transactionId:tx.id});
  return {notice:`Transfer undone: ${undone.quantity}× ${undone.name}.`};
 }
 if(data.kind==="editItem"){
  if(!isMaster)throw new Error("Only the GM can edit item details.");
  const it=store.items.get(data.itemId);if(!it)throw new Error("Item not found.");
  const name=String(data.name||"").trim().slice(0,160);if(!name)throw new Error("Item name is required.");
  const qty=Number(data.quantity),price=Number(data.price),weight=Number(data.weight),enh=Number(data.enh);
  if(!Number.isInteger(qty)||qty<1||qty>99999||!Number.isFinite(price)||price<0||!Number.isFinite(weight)||weight<0||!Number.isInteger(enh)||enh<0||enh>10)throw new Error("Invalid item quantity, price, weight, or enhancement.");
  const old=it.flags?.[MODULE]||{};
  const review=['ready','partial','needs-review'].includes(data.reviewStatus)?data.reviewStatus:reviewStatus(old);
  const candidate=it.toObject();candidate.name=name;
 candidate.system.quantity=qty;candidate.system.price=price;
 candidate.system.weight={...(candidate.system.weight && typeof candidate.system.weight==="object"&&!Array.isArray(candidate.system.weight)?candidate.system.weight:{}),value:weight};
 candidate.system.identified=data.identified===true;
 if(['weapon','equipment'].includes(it.type))candidate.system.enh=enh;
 checkPreparedItem(candidate,store);
 const patch={_id:it.id,name,'system.quantity':qty,'system.price':price,'system.weight':candidate.system.weight,'system.identified':data.identified===true, [`flags.${MODULE}.reviewStatus`]:review,[`flags.${MODULE}.reviewNotes`]:String(data.notes||"").slice(0,1000)};
  if(['weapon','equipment'].includes(it.type))patch['system.enh']=enh;
  await store.updateEmbeddedDocuments("Item",[patch]);await record("Item Edited",u.name,`Updated ${name}`);
  return {notice:`${name} updated.`};
 }
 if(data.kind==="transfer"){
  const a=game.actors.get(data.fromId),b=game.actors.get(data.toId);
  if(!a||!b)throw new Error("Source or destination Actor does not exist.");
  const fromStash=a.id===store.id,toStash=b.id===store.id;
  if(fromStash===toStash)throw new Error("Transfers must involve the Party Stash.");
  if(!inParty(fromStash?b:a))throw new Error("This Actor is not part of the GM-defined party.");
  if(fromStash){
   if(!isMaster&&(!game.settings.get(MODULE,"playerWithdraw")||!permissions().withdraw))throw new Error("Player withdrawals are disabled.");
   if(!userOwnsActor(u,b))throw new Error("You cannot withdraw items to this Actor.");
  }else if(!userOwnsActor(u,a))throw new Error("You do not own the source Actor.");
  if(!fromStash&&!isMaster&&!permissions().deposit)throw new Error("Deposits are disabled.");
  const done=await moveDocument(a,b,data.itemId,data.quantity);
  const tx=await saveTransfer(done,u.name,fromStash?"Withdrawal":"Deposit");
  await record(fromStash?"Withdrawal":"Deposit",u.name,`${done.quantity}× ${done.name} · ${a.name} → ${b.name}`,{transactionId:tx.id,fromId:a.id,toId:b.id,itemId:done.destinationId,quantity:done.quantity});
  return {notice:`${done.quantity}× ${done.name} transferred.`};
 }
 if(data.kind==="copy"){
  // A world item or compendium source may be copied to stash, not moved.
  const src=await fromUuid(data.uuid);
  if(!src||src.documentName!=="Item")throw new Error("Only Foundry Items can be copied.");
  if(src.parent?.documentName==="Actor")throw new Error("Items belonging to an Actor must be transferred, not copied.");
  if(!isMaster && !src.testUserPermission(u,"OBSERVER"))throw new Error("You do not have access to the source item.");
  if(!isMaster&&!permissions().deposit)throw new Error("Deposits are disabled.");
  const dat=checkPreparedItem(src.toObject(),store);
  await store.createEmbeddedDocuments("Item",[dat]);
  await record("Import",u.name,src.name);
  return {notice:`${src.name} copied to the stash.`};
 }
 if(data.kind==="delete"){
  if(!isMaster)throw new Error("Only the GM can delete items from the stash.");
  const it=store.items.get(data.itemId);if(!it)throw new Error("Item not found.");
  await store.deleteEmbeddedDocuments("Item",[it.id]);await record("Deletion",u.name,it.name);
  return {notice:`${it.name} removed.`};
 }
 if(data.kind==="custom"){
  if(!isMaster)throw new Error("Only the GM can create manual stash entries.");
  const name=String(data.name||"").trim().slice(0,160);if(!name)throw new Error("Name is required.");
  const n=Math.max(1,Math.min(99999,Math.floor(Number(data.quantity)||1)));
  const e={name,price:String(data.price||"").slice(0,80),url:safeUrl(data.url)};
  const result={entry:e,section:{name:"Manual",category:"Other"},trace:["Created manually"],generic:true,notes:[]};
  const doc=await sourceItem(result,{lookup:false,quantity:n});
  const manualWeight=Number(data.weight);
  if(!Number.isFinite(manualWeight)||manualWeight<0)throw new Error("Weight must be a finite nonnegative number.");
  doc.system.weight={value:manualWeight};
  await store.createEmbeddedDocuments("Item",[checkPreparedItem(doc,store)]);await record("Manual Creation",u.name,`${n}× ${name}`);
  return {notice:`${name} added.`};
 }
 if(data.kind==="link"){
  if(!isMaster)throw new Error("Only the GM can link native items.");
  const original=store.items.get(data.itemId);if(!original)throw new Error("Item not found.");
  const source=await loadItemMatch(original.name);if(!source)throw new Error("No exact-name match was found in accessible compendiums.");
  const details=foundry.utils.deepClone(source);delete details._id;delete details.id;
  details.system??={};details.system.quantity=numberQuantity(original);
  details.flags??={};details.flags[MODULE]={...original.flags?.[MODULE],nativeMatch:true,placeholder:false,reviewStatus:"partial"};
  const created=await store.createEmbeddedDocuments("Item",[checkPreparedItem(details,store)]);
  if(!created?.length)throw new Error("Could not link the item.");
  try {await store.deleteEmbeddedDocuments("Item",[original.id]);}
  catch(err){await store.deleteEmbeddedDocuments("Item",[created[0].id]);throw err;}
  await record("Compendium",u.name,`${original.name} linked`);
  return {notice:`${original.name} linked to the compendium.`};
 }
 throw new Error("Unknown action.");
}

function request(data) {
 const gm=oneGM();if(!gm){message("A GM must be online for rolls and transfers.","warn");return Promise.reject(new Error("GM offline."));}
 const payload={...data,userId:game.user.id};
 if(gm.id===game.user.id){
  taskQueue=taskQueue.catch(()=>{}).then(()=>performRequest(payload));
  return taskQueue.then(x=>{if(x?.notice)message(x.notice);return x;});
 }
 return new Promise((resolve,reject)=>{
  const id=uuid();const timer=setTimeout(()=>{pending.delete(id);reject(new Error("The GM did not respond. Check the connection."));},20000);
  pending.set(id,{resolve,reject,timer});
  game.socket.emit(SOCKET,{action:"request",id,payload,target:gm.id});
 });
}
async function socketMessage(data) {
 if(data.action==="open-all"){
  if(!game.users.get(data.issuedBy)?.isGM)return;
  await open();return;
 }
 if(data.action==="response"){
  if(data.target!==game.user.id)return;
  const p=pending.get(data.id);if(!p)return;pending.delete(data.id);clearTimeout(p.timer);
  if(data.ok){if(data.result?.notice)message(data.result.notice);p.resolve(data.result);}
  else{message(data.error??"GM error.","error");p.reject(new Error(data.error??"Error."));}
  return;
 }
 if(data.action!=="request"||!isGM()||oneGM()?.id!==game.user.id||data.target!==game.user.id)return;
 taskQueue=taskQueue.catch(()=>{}).then(async()=>{
  try{
   const result=await performRequest(data.payload);
   game.socket.emit(SOCKET,{action:"response",id:data.id,target:data.payload.userId,ok:true,result});
  }catch(error){console.error(`${MODULE} request`,error);game.socket.emit(SOCKET,{action:"response",id:data.id,target:data.payload.userId,ok:false,error:error.message});}
 });
}

class LootWindow extends Application {
 constructor(options={}) {super(options);this.tab="roll";this.mode="full";this.sessionId="";this.showNewSession=false;this.showRosterEditor=false;this.tier="Minor";this.category="Random";this.grade="Auto";this.weaponMode="Melee";this.armorMode="Armor";this.add=true;this.sectionId="";this.tableSearch="";this.tablePage=0;this.rawSheet="ITEM TYPE";this.rawSearch="";this.rawPage=0;this.stashSearch="";this.stashType="all";this.stashReview="all";this.stashSort="name";this.historySearch="";this.historyAction="all";this.historyPage=0;this.presetId="";this.selectedItemId="";this.targetId="";this.busy=false;this.themePreset=game.settings.get(MODULE,"themePreset");this.customColors=themePalette();this.spellName="";this.baseName="";this.manualDice="";}
 static get defaultOptions() {
  return foundry.utils.mergeObject(super.defaultOptions,{id:"party-loot-window",title:"Party Loot | PF1e",template:`${PACK}/templates/window.hbs`,width:970,height:740,resizable:true,classes:["party-loot-window"],dragDrop:[{dragSelector:".pl-draggable",dropSelector:".party-loot-app"}]});
 }
 async getData(){
  await loadCatalog();const store=stash(),hist=state();
  const actors=allowedActors(game.user).map(a=>({id:a.id,name:a.name,selected:a.id===this.targetId}));
  if(this.targetId&&!actors.some(a=>a.id===this.targetId))this.targetId="";
  const partyOptions=isGM()?game.actors.filter(a=>a.id!==store?.id).map(a=>({id:a.id,name:a.name,type:a.type,checked:inParty(a)})).sort((a,b)=>a.name.localeCompare(b.name)):[];
  const allSessions=guidedSessions();
  const current=guidedState(this.sessionId) || allSessions[0] || null;
  if(current)this.sessionId=current.id;else this.sessionId="";
  const wizard=previewGuided(current);
  const canDrive=!!(current && canDriveSession(game.user,current));
  const canManage=!!(current && canManageSession(game.user,current));
  const partyMembers=partyIds().map(id=>game.actors.get(id)).filter(Boolean).map(a=>({id:a.id,name:a.name,img:a.img||"icons/svg/mystery-man.svg",type:a.type,canOpen:a.testUserPermission(game.user,"LIMITED")}));
  const sessionChoices=allSessions.map(s=>({id:s.id,name:`${s.ownerName} · ${s.options?.mode==="full"?"Fully Guided":"Custom"} · ${s.status=== "active"?`Step ${s.step}`:s.status}`,selected:s.id===this.sessionId,active:s.status==="active"}));
  const spellChoices=wizard?.isSpell && canDrive ?await getSpellCandidates(current.part.spellLevel,current.part.spellType):[];
  if(!this.targetId&&actors.length){this.targetId=actors[0].id;actors[0].selected=true;}
  const allsecs=catalog.sections.filter(s=>s.name.toLowerCase().includes(this.tableSearch.toLowerCase())||s.category.toLowerCase().includes(this.tableSearch.toLowerCase()));
  let selected=allsecs.find(s=>s.id===this.sectionId)||allsecs[0]||null;
  if(!selected && !this.tableSearch)selected=catalog.sections[0];
  if(selected && this.sectionId!==selected.id){this.sectionId=selected.id;this.tablePage=0;}
  const displayBucket=selected?.buckets.flatMap(b=>b.entries.map(e=>({...e,bucket:b.name,range:e.min===e.max?`${e.min}`:`${e.min}–${e.max}`,external:safeUrl(e.url)})))??[];
  const tableRows=displayBucket.slice(this.tablePage*35,(this.tablePage+1)*35);
  const raw=catalog.rawSheets[this.rawSheet]??[];
  const filtered=raw.filter(r=>!this.rawSearch || r.cells.some(c=>String(c.v??"").toLowerCase().includes(this.rawSearch.toLowerCase())));
  const shownRaw=filtered.slice(this.rawPage*17,(this.rawPage+1)*17).map(r=>({r:r.r,cells:r.cells.map(c=>({...c,url:safeUrl(c.url),text:String(c.v??"").slice(0,130)}))}));
  const storeItems=(store?.items?.contents??[]).filter(i=>(!this.stashSearch||i.name.toLowerCase().includes(this.stashSearch.toLowerCase()))&&(this.stashType==="all"||categoryForItem(i)===this.stashType)&&(this.stashReview==="all"||reviewStatus(i.flags?.[MODULE]||{})===this.stashReview)).sort((a,b)=>{
   if(this.stashSort==="quantity")return numberQuantity(b)-numberQuantity(a)||a.name.localeCompare(b.name);
   if(this.stashSort==="price")return Number(b.system?.price||0)-Number(a.system?.price||0)||a.name.localeCompare(b.name);
   if(this.stashSort==="review")return reviewStatus(a.flags?.[MODULE]||{}).localeCompare(reviewStatus(b.flags?.[MODULE]||{}))||a.name.localeCompare(b.name);
   return a.name.localeCompare(b.name);
  });
  const hfiltered=filterHistory(hist,this.historySearch,this.historyAction);
  const hpages=Math.max(1,Math.ceil(hfiltered.length/30));this.historyPage=Math.min(this.historyPage,hpages-1);
  const lastTransfer=transactions().find(x=>x.status==="done")||null;
  const activeSessions=allSessions.filter(s=>s.status==="active").map(s=>({id:s.id,owner:s.ownerName,roller:s.rollerName||s.ownerName,step:s.step,phase:s.awaiting?.prompt||"",watched:s.id===this.sessionId,canTake:canRoll()&&s.rollerId!==game.user.id}));
  const partyInventory=partyIds().map(id=>game.actors.get(id)).filter(a=>a&&(isGM()||a.testUserPermission(game.user,"OBSERVER")&&(permissions().showPartyInventory||userOwnsActor(game.user,a)))).map(a=>({id:a.id,name:a.name,img:a.img||"icons/svg/mystery-man.svg",count:a.items?.size??a.items?.contents?.length??0,owned:userOwnsActor(game.user,a),items:(a.items?.contents||[]).slice(0,25).map(i=>({id:i.id,name:i.name,qty:numberQuantity(i),img:i.img}))}));
  const currentClaims=requestsForClaims().filter(x=>x.status==="pending").map(x=>({...x,isRequester:x.userId===game.user.id}));
  const policy=permissions(),treasureRules=rules();
  const presets=game.settings.get(MODULE,"rollPresets")||[];
  const historyActions=[...new Set(hist.map(x=>x.action))].sort();
  return {
   isGM:isGM(),canRoll:canRoll(),canWithdraw:canWithdraw(),canClaim:isGM()||policy.claim,gmActive:!!oneGM(),storeName:store?.name,storeId:store?.id,hasStash:!!store,
   onRoll:this.tab==="roll",onTables:this.tab==="tables",onRaw:this.tab==="raw",onStash:this.tab==="stash",onHistory:this.tab==="history",onParty:this.tab==="party",onTheme:this.tab==="theme",busy:this.busy,
   wizard,spellChoices,hasSpellChoices:spellChoices.length>0,partyOptions,partyCount:partyIds().length,partyMembers,hasParty:partyMembers.length>0,
   activeSessions,hasActiveSessions:activeSessions.length>0,partyInventory,hasPartyInventory:partyInventory.length>0,currentClaims,hasPendingClaims:currentClaims.length>0,claimApproval:policy.claimMode==="approval",canUndo:!!lastTransfer,lastTransferLabel:lastTransfer?`${lastTransfer.quantity}× ${lastTransfer.name}`:"",
   policy,treasureRules,tierMinor:treasureRules.tiers[0],tierMedium:treasureRules.tiers[1],tierMajor:treasureRules.tiers[2],rollAnimations:game.settings.get(MODULE,"rollAnimations"),presets,hasPresets:presets.length>0,selectedPreset:this.presetId,
   showRosterEditor:this.showRosterEditor,showSetup:this.showNewSession||!wizard?.active,sessionChoices,hasSessions:sessionChoices.length>0,canDrive,canManage,isRoller:canDrive,
   modeFull:this.mode==="full",modeCustom:this.mode==="custom",
   themePreset:game.settings.get(MODULE,"themePreset"),themeStyles:Object.entries(themePalette()).map(([k,v])=>`--pl-${k}:${v}`).join(";"),themeChoices:[{id:"midnight",name:"Midnight"},{id:"parchment",name:"Light Parchment"},{id:"forest",name:"Forest"},{id:"arcane",name:"Arcane"},{id:"custom",name:"Custom"}].map(x=>({...x,selected:x.id===game.settings.get(MODULE,"themePreset")})),themeColors:Object.entries(themePalette()).map(([key,value])=>({key,value,label:({bg:"Background",panel:"Panels",deep:"Inputs",text:"Text",muted:"Secondary text",accent:"Accent",border:"Borders",stripe:"Table rows",buttonText:"Button text"})[key]})),
   tiers:["Minor","Medium","Major"].map(s=>({value:s,selected:this.tier===s})),categories:CATEGORIES.map(s=>({value:s,selected:this.category===s})),weaponModes:["Melee","Ranged"].map(s=>({value:s,selected:this.weaponMode===s})),armorModes:["Armor","Shield"].map(s=>({value:s,selected:this.armorMode===s})),grades:["Auto",...GRADES].map(s=>({value:s,selected:this.grade===s})),add:this.add,
   stats:{total:catalog.sections.length,entries:catalog.sections.reduce((n,s)=>n+s.buckets.reduce((m,b)=>m+b.entries.length,0),0),links:4347},
   allSections:allsecs.map(s=>({id:s.id,name:`${s.category} | ${s.name}`,selected:s.id===this.sectionId})),
   selected,tableRows,tablePage:this.tablePage+1,tablePages:Math.max(1,Math.ceil(displayBucket.length/35)),tableHasPrev:this.tablePage>0,tableHasNext:this.tablePage+1<Math.ceil(displayBucket.length/35),tableSearch:this.tableSearch,
   rawSheets:Object.keys(catalog.rawSheets).map(name=>({name,selected:this.rawSheet===name})),rawRows:shownRaw,rawPage:this.rawPage+1,rawPages:Math.max(1,Math.ceil(filtered.length/17)),rawHasPrev:this.rawPage>0,rawHasNext:this.rawPage+1<Math.ceil(filtered.length/17),rawSearch:this.rawSearch,
   stashItems:storeItems.map(i=>({id:i.id,name:i.name,img:i.img,quantity:numberQuantity(i),price:i.getFlag(MODULE,"priceText") || i.system?.price || "—",url:safeUrl(i.getFlag(MODULE,"url")),native:i.getFlag(MODULE,"nativeMatch"),origin:i.getFlag(MODULE,"origin"),placeholder:!!i.getFlag(MODULE,"placeholder"),review:reviewStatus(i.flags?.[MODULE]||{}),kind:categoryForItem(i),selected:this.selectedItemId===i.id})),
   stashTypes:["all","weapon","equipment","consumable","magic","other"].map(v=>({value:v,label:v==="all"?"All categories":v.charAt(0).toUpperCase()+v.slice(1),selected:this.stashType===v})),stashReviews:["all","ready","partial","needs-review"].map(v=>({value:v,label:v==="all"?"All review statuses":v,selected:this.stashReview===v})),stashSorts:[{value:"name",label:"Name"},{value:"quantity",label:"Quantity"},{value:"price",label:"Price"},{value:"review",label:"Review status"}].map(x=>({...x,selected:this.stashSort===x.value})),selectedItemName:store?.items?.get(this.selectedItemId)?.name||"",
   stashSearch:this.stashSearch, actors,hasActors:actors.length>0,historyCount:hist.length,hasHistory:hist.length>0,historyFilteredCount:hfiltered.length,history:hfiltered.slice(this.historyPage*30,(this.historyPage+1)*30).map(h=>({...h,action:({"Rolagem guiada":"Guided Roll","Retirada":"Withdrawal","Depósito":"Deposit","Importação":"Import","Exclusão":"Deletion","Criação manual":"Manual Creation","Compêndio":"Compendium"})[h.action]||h.action,hasMeta:!!h.meta&&Object.keys(h.meta).length>0,meta:JSON.stringify(h.meta||{})})),
   historySearch:this.historySearch,historyActions:[{value:"all",name:"All actions",selected:this.historyAction==="all"},...historyActions.map(v=>({value:v,name:v,selected:v===this.historyAction}))],historyPage:this.historyPage+1,historyPages:hpages,historyPrev:this.historyPage>0,historyNext:this.historyPage<hpages-1,
   categoryTable:catalog.categoryTable,hasIssues:catalog.sections.some(s=>s.buckets.some(b=>b.coverage!==100))
  };
 }
 activateListeners(html){
  super.activateListeners(html);
  const feed=html.find('.pl-roll-timeline').get(0);
  if(feed)feed.scrollTop=feed.scrollHeight;
  const $=(sel)=>html.find(sel);
  $('[data-tab]').on('click',ev=>{this.tab=ev.currentTarget.dataset.tab;this.render();});
  $('[data-action="new-session"]').on('click',()=>{this.showNewSession=!this.showNewSession;this.render();});
  $('[data-control="session"]').on('change',ev=>{this.sessionId=ev.target.value;this.showNewSession=false;this.render();});
  $('[data-control="mode"]').on('change',ev=>{this.mode=ev.target.value;this.render();});
  $('[data-action="audit-stash"]').on('click',async()=>{try{const r=await this.exec({kind:"auditInventories",scope:"stash"});if(r?.audit)await Dialog.prompt({title:"Party Loot — Inventory Safety Audit",content:`<p>${clean(r.notice||"")}</p><ul>${r.audit.findings.map(f=>`<li><strong>${clean(f.item)}</strong> (${clean(f.level)}): ${clean(f.details)}</li>`).join("")}</ul>`,callback:()=>true,rejectClose:false});}catch(err){console.warn(MODULE,err);}});
  $('[data-action="audit-party"]').on('click',async()=>{try{const r=await this.exec({kind:"auditInventories",scope:"party"});if(r?.audit)await Dialog.prompt({title:"Party Loot — Linked Character Audit",content:`<p>${clean(r.notice||"")}</p><ul>${r.audit.findings.map(f=>`<li><strong>${clean(f.actor)} / ${clean(f.item)}</strong>: ${clean(f.details)}</li>`).join("")}</ul><p>Character inventories were not changed.</p>`,callback:()=>true,rejectClose:false});}catch(err){console.warn(MODULE,err);}});
  $('[data-action="repair-stash"]').on('click',async()=>{const ok=await Dialog.confirm({title:"Repair legacy stash items",content:"<p>Normalize repairable PF1e fields in the Party Stash only (for example, legacy numeric weight). Unsupported items are skipped. Back up your world first. No character inventory will be changed.</p>"});if(ok)try{await this.exec({kind:"repairStash"});}catch(err){console.warn(MODULE,err);}});
  $('[data-action="party-editor"]').on('click',()=>{this.showRosterEditor=!this.showRosterEditor;this.render();});
  $('[data-action="party-open"]').on('click',ev=>{const a=game.actors.get(ev.currentTarget.dataset.id);if(a?.testUserPermission(game.user,"LIMITED"))a.sheet?.render(true);});
  $('[data-action="party-tab"]').on('click',()=>{this.tab="party";this.render();});
  $('[data-control="tier"]').on('change',ev=>{this.tier=ev.target.value;if(this.grade!=="Auto"&&!this.grade.endsWith(this.tier))this.grade="Auto";this.render();});
  $('[data-control="category"]').on('change',ev=>{this.category=ev.target.value;this.render();});
  $('[data-control="grade"]').on('change',ev=>{this.grade=ev.target.value;});
  $('[data-control="weaponMode"]').on('change',ev=>{this.weaponMode=ev.target.value;});
  $('[data-control="armorMode"]').on('change',ev=>{this.armorMode=ev.target.value;});
  $('[data-control="add"]').on('change',ev=>{this.add=ev.target.checked;});
  $('[data-control="section"]').on('change',ev=>{this.sectionId=ev.target.value;this.tablePage=0;this.render();});
  $('[data-control="rawSheet"]').on('change',ev=>{this.rawSheet=ev.target.value;this.rawPage=0;this.rawSearch="";this.render();});
  $('[data-control="target"]').on('change',ev=>{this.targetId=ev.target.value;});
  for(const [name,prop] of [["tablesSearch","tableSearch"],["rawSearch","rawSearch"],["stashSearch","stashSearch"]]){
   $(`[data-control="${name}"]`).on('change',ev=>{this[prop]=ev.target.value;this.tablePage=0;this.rawPage=0;this.render();});
  }
  for(const [name,prop] of [["stashType","stashType"],["stashReview","stashReview"],["stashSort","stashSort"],["historyAction","historyAction"]]){
   $(`[data-control="${name}"]`).on('change',ev=>{this[prop]=ev.target.value;this.historyPage=0;this.render();});
  }
  $('[data-control="historySearch"]').on('change',ev=>{this.historySearch=ev.target.value;this.historyPage=0;this.render();});
  $('[data-action="history-prev"]').on('click',()=>{this.historyPage=Math.max(0,this.historyPage-1);this.render();});
  $('[data-action="history-next"]').on('click',()=>{this.historyPage++;this.render();});
  $('[data-control="preset"]').on('change',ev=>{this.presetId=ev.target.value;});
  $('[data-action="apply-preset"]').on('click',()=>{
   const pr=(game.settings.get(MODULE,"rollPresets")||[]).find(x=>x.id===this.presetId);if(!pr)return message("Select a preset first.","warn");
   for(const k of ["mode","tier","category","grade","weaponMode","armorMode","add"])this[k]=pr[k];this.showNewSession=true;this.render();
  });
  $('[data-action="save-preset"]').on('click',async()=>{
   const name=await Dialog.prompt({title:"Save Roll Preset",content:'<label>Preset name<input name="name" maxlength="64" placeholder="e.g. Major Dungeon Treasure" /></label>',callback:el=>el.find('[name="name"]').val(),rejectClose:false});
   if(name)await this.exec({kind:"savePreset",name,options:{mode:this.mode,tier:this.tier,category:this.category,grade:this.grade,weaponMode:this.weaponMode,armorMode:this.armorMode,add:this.add}});
  });
  $('[data-action="remove-preset"]').on('click',async()=>{if(this.presetId&&await Dialog.confirm({title:"Remove Preset",content:"Remove the selected shared roll preset?"}))await this.exec({kind:"removePreset",id:this.presetId});});
  $('[data-action="dashboard-watch"]').on('click',ev=>{this.sessionId=ev.currentTarget.dataset.id;this.tab="roll";this.showNewSession=false;this.render();});
  $('[data-action="export-history"]').on('click',()=>this.downloadJSONorCSV('history'));
  $('[data-action="export-backup"]').on('click',()=>this.downloadJSONorCSV('backup'));
  $('[data-action="restore-backup"]').on('click',()=>this.restorePrompt());
  $('[data-action="save-rules"]').on('click',()=>{
   const form=Object.fromEntries($('[data-rule]').toArray().map(e=>[e.dataset.rule,e.value]));
   return this.exec({kind:"setRules",rules:{tiers:[form.minor,form.medium,form.major].map(Number),lesserChance:Number(form.lesserChance),rangedChance:Number(form.rangedChance),shieldChance:Number(form.shieldChance),specialMaterialChance:Number(form.specialMaterialChance)}});
  });
  $('[data-action="save-permissions"]').on('click',()=>{
   const vals={};$('[data-policy]').each((_n,e)=>{vals[e.dataset.policy]=e.type==="checkbox"?e.checked:e.value;});
   return this.exec({kind:"setPermissions",permissions:vals});
  });
  $('[data-action="undo-transfer"]').on('click',async()=>{if(await Dialog.confirm({title:"Undo Last Transfer",content:"Reverse the latest unchanged transfer? This is blocked if the destination item has been edited or moved."}))await this.exec({kind:"undoTransfer"});});
  $('[data-action="claim-item"]').on('click',async ev=>{
   const item=stash()?.items.get(ev.currentTarget.dataset.id),target=game.actors.get(this.targetId);if(!item||!target)return message("Select an owned party character first.","warn");
   const qty=await this.askQuantity(item);if(qty!==null)await this.exec({kind:"claim",itemId:item.id,actorId:target.id,quantity:qty});
  });
  for(const [action,approve] of [["approve-claim",true],["deny-claim",false]])$(`[data-action="${action}"]`).on('click',ev=>this.exec({kind:"resolveClaim",claimId:ev.currentTarget.dataset.id,approve}));
  $('[data-action="edit-item"]').on('click',ev=>this.editItemPrompt(ev.currentTarget.dataset.id));
  $('[data-action="map-item"]').on('click',ev=>this.mapItemPrompt(ev.currentTarget.dataset.id));
  $('[data-action="quick-target"]').on('click',ev=>{this.targetId=ev.currentTarget.dataset.id;this.tab="stash";this.render();});
  $('[data-action="quick-item"]').on('click',ev=>{this.selectedItemId=ev.currentTarget.dataset.id;this.render();});
  $('[data-action="quick-send"]').on('click',async ev=>{
   const actor=game.actors.get(ev.currentTarget.dataset.id),item=stash()?.items.get(this.selectedItemId);
   if(!actor||!item)return message("Select a stash item before sending it to a party member.","warn");
   if(!userOwnsActor(game.user,actor))return message("You do not own this Actor.","warn");
   const q=await this.askQuantity(item);if(q!==null)await this.exec({kind:"transfer",fromId:stash().id,toId:actor.id,itemId:item.id,quantity:q});
  });
  $('[data-control="rollAnimations"]').on('change',ev=>game.settings.set(MODULE,"rollAnimations",ev.target.checked));
  $('[data-action="wizard-start"]').on('click',()=>this.exec({kind:"wizardStart",mode:this.mode,tier:this.tier,category:this.category,grade:this.grade,weaponMode:this.weaponMode,armorMode:this.armorMode,add:this.add}));
  $('[data-action="roll-section"]').on('click',()=>this.exec({kind:"wizardStart",tier:this.tier,category:"Random",grade:"Auto",sectionId:this.sectionId,add:this.add}));
  $('[data-action="wizard-next"]').on('click',async ev=>{
   if(game.settings.get(MODULE,"rollAnimations")){
    $(ev.currentTarget).addClass("pl-dice-active");
    await new Promise(resolve=>setTimeout(resolve,320));
   }
   const current=guidedState(this.sessionId);if(!current?.awaiting)return;
   const spellUuid=$('[data-control="spellUuid"]').val();
   const spellName=$('[data-control="spellName"]').val();
   const baseName=$('[data-control="baseName"]').val();
   const manual=$('[data-control="manualDice"]').val();
   await this.exec({kind:"wizardNext",sessionId:current.id,step:current.step,spellUuid:spellName?"":spellUuid,spellName:spellName||"",baseName:baseName||"",manual:manual||""});
  });
  $('[data-action="wizard-claim"]').on('click',()=>this.exec({kind:"wizardClaim",sessionId:this.sessionId}));
  $('[data-action="wizard-clear-log"]').on('click',async()=>{
   if(await Dialog.confirm({title:"Clear Live Roll Log",content:"Clear the visible roll log for everyone in this session? The original rolls remain saved in the audit trace."}))await this.exec({kind:"wizardClearLog",sessionId:this.sessionId});
  });
  $('[data-action="wizard-cancel"]').on('click',()=>this.exec({kind:"wizardCancel",sessionId:this.sessionId}));
  $('[data-action="wizard-archive"]').on('click',async()=>{
   if(await Dialog.confirm({title:"Remove Roll Session",content:"Remove this completed session from the shared session selector?"}))await this.exec({kind:"wizardArchive",sessionId:this.sessionId});
  });
  $('[data-action="wizard-table"]').on('click',()=>{const w=guidedState(this.sessionId);this.sectionId=w?.awaiting?.sectionId||w?.currentSectionId||"";this.tab="tables";this.tableSearch="";this.tablePage=0;this.render();});
  $('[data-action="open-all"]').on('click',()=>this.exec({kind:"openAll"}));
  $('[data-action="save-party"]').on('click',()=>this.exec({kind:"partySave",ids:html.find('[data-party-actor]:checked').map((_i,x)=>x.value).get()}));
  $('[data-control="themePreset"]').on('change',async ev=>{await game.settings.set(MODULE,"themePreset",ev.target.value);this.render();});
  $('[data-action="save-theme"]').on('click',async()=>{
   const colors={};html.find('[data-theme-color]').each((_i,x)=>{colors[x.dataset.themeColor]=x.value;});
   await game.settings.set(MODULE,"customColors",colors);await game.settings.set(MODULE,"themePreset","custom");this.render();
  });
  $('[data-action="init"]').on('click',()=>this.exec({kind:"init"}));
  $('[data-action="manual"]').on('click',()=>this.manualItem());
  $('[data-action="take"]').on('click',async ev=>{
   const id=ev.currentTarget.dataset.id;if(!this.targetId)return message("Select a destination Actor.","warn");
   const from=stash(),it=from?.items.get(id);if(!it)return;
   const q=await this.askQuantity(it);if(q===null)return;
   await this.exec({kind:"transfer",fromId:from.id,toId:this.targetId,itemId:id,quantity:q});
  });
  $('[data-action="delete"]').on('click',async ev=>{
   const id=ev.currentTarget.dataset.id;if(!await Dialog.confirm({title:"Delete Item",content:"Permanently delete this item from the Party Stash?"}))return;
   await this.exec({kind:"delete",itemId:id});
  });
  $('[data-action="link"]').on('click',ev=>this.exec({kind:"link",itemId:ev.currentTarget.dataset.id}));
  $('[data-action="sheet"]').on('click',ev=>stash()?.items.get(ev.currentTarget.dataset.id)?.sheet?.render(true));
  $('[data-action="inspect"]').on('click',ev=>{
    ev.preventDefault();const it=stash()?.items.get(ev.currentTarget.dataset.id);if(!it)return;
    const url=safeUrl(it.getFlag(MODULE,"url"));
    if(it.getFlag(MODULE,"nativeMatch")||!url)it.sheet?.render(true);
    else window.open(url,"_blank","noopener,noreferrer");
  });
  $('[data-action="prev-table"]').on('click',()=>{this.tablePage=Math.max(0,this.tablePage-1);this.render();});
  $('[data-action="next-table"]').on('click',()=>{this.tablePage++;this.render();});
  $('[data-action="prev-raw"]').on('click',()=>{this.rawPage=Math.max(0,this.rawPage-1);this.render();});
  $('[data-action="next-raw"]').on('click',()=>{this.rawPage++;this.render();});
  $('[data-action="open-link"]').on('click',ev=>{const url=safeUrl(ev.currentTarget.dataset.url);if(url)window.open(url,"_blank","noopener,noreferrer");});
  $('[data-action="clear-party-history"]').on('click',async()=>{
   // Never clear automatically, and never offer this destructive action to players.
   if(!isGM()||!state().length)return;
   const confirmed=await Dialog.confirm({
    title:"Clear Party History",
    content:`<p>Delete all <strong>${state().length}</strong> stored Party History operations?</p><p><strong>This cannot be undone.</strong> Party Stash items, ongoing and completed roll sessions, live roll logs, and Foundry chat messages will not be deleted.</p>`,
    yes:()=>true,
    no:()=>false,
    defaultYes:false
   });
   if(confirmed)await this.exec({kind:"clearPartyHistory"});
  });
  $('[data-action="new-history"]').on('click',()=>this.render());
  $('[data-action="actor"]').on('click',()=>stash()?.sheet?.render(true));
  html.find('.pl-draggable').on('dragstart',ev=>{
   const itemId=ev.currentTarget.dataset.id,store=stash(),item=store?.items.get(itemId);if(!item)return;
   ev.originalEvent.dataTransfer.setData("text/plain",JSON.stringify({type:"Item",uuid:item.uuid,partyLoot:{stashItemId:itemId}}));
  });
 }
 async exec(payload){
  if(this.busy)return;this.busy=true;
  let response;
  try{response=await request(payload);if(response?.sessionId)this.sessionId=response.sessionId;if(response?.removedId===this.sessionId)this.sessionId="";if(payload.kind==="wizardStart")this.showNewSession=false;if(payload.kind==="partySave")this.showRosterEditor=false;}catch(err){if(err.message!=="GM offline.")console.warn(MODULE,err);}
  finally{this.busy=false;this.render();}
  return response;
 }
 async askQuantity(item){
  const count=numberQuantity(item);if(count<1){message("Invalid source quantity: check the item before transferring.","warn");return null;}if(count===1)return 1;
  const res=await Dialog.prompt({title:`Quantity: ${item.name}`,content:`<form><div class="form-group"><label>Quantity (1–${count})</label><input name="qty" type="number" min="1" max="${count}" value="${count}" step="1" /></div></form>`,callback:html=>Number(html.find('[name="qty"]').val()),rejectClose:false});
  if(res===null||res===undefined)return null;
  if(!Number.isInteger(res)||res<1||res>count){message("Invalid quantity.","warn");return null;}return res;
 }
 async manualItem(){
  const form=await Dialog.prompt({title:"Create Stash Item",content:`<form class="pl-manual"><div class="form-group"><label>Name</label><input name="name" required /></div><div class="form-group"><label>Quantity</label><input name="quantity" type="number" min="1" value="1" /></div><div class="form-group"><label>Price (e.g., 120 gp)</label><input name="price" /></div><div class="form-group"><label>Weight in pounds</label><input name="weight" type="number" min="0" step="0.01" value="0" /></div><div class="form-group"><label>Reference URL</label><input name="url" type="url" /></div></form>`,callback:el=>Object.fromEntries(el.find("input").toArray().map(x=>[x.name,x.value])),rejectClose:false});
  if(form)await this.exec({kind:"custom",...form});
 }
 downloadJSONorCSV(kind){
  if(!isGM())return;
  const now=new Date().toISOString().slice(0,10);
  const content=kind==="history"?["date,player,action,description,details",...filterHistory(state(),this.historySearch,this.historyAction).map(h=>[h.at,h.who,h.action,h.detail,JSON.stringify(h.meta||{})].map(textCSV).join(","))].join("\r\n"):JSON.stringify(inventoryBackup(),null,2);
  const blob=new Blob([content],{type:kind==="history"?"text/csv;charset=utf-8":"application/json"});
  const url=URL.createObjectURL(blob),a=document.createElement("a");a.href=url;a.download=`party-loot-${kind}-${now}.${kind==="history"?"csv":"json"}`;
  document.body.append(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
 }
 async restorePrompt(){
  if(!isGM())return;
  const html=await Dialog.prompt({title:"Restore Party Loot Backup",content:'<p>Choose a Party Loot JSON backup. A NEW stash Actor will be created; the existing stash will not be deleted.</p><input type="file" name="backup" accept="application/json,.json"/>',callback:el=>el.find('[name="backup"]').get(0)?.files?.[0]||null,rejectClose:false});
  if(!html)return;
  if(html.size>4*1024*1024)return message("Backup file exceeds 4 MB.","warn");
  let data;try{data=sanitizeBackupShape(JSON.parse(await html.text()));}catch(err){return message(err.message,"error");}
  const confirm=await Dialog.confirm({title:"Restore Into New Party Stash",content:`<p>Restore ${data.items.length} items and saved settings?</p><p>This will switch the module to a <strong>new</strong> stash Actor. The previous Actor remains in your world for manual recovery.</p>`,defaultYes:false});
  if(confirm)await this.exec({kind:"restoreBackup",backup:data});
 }
 async mapItemPrompt(id){
  if(!isGM())return;
  const item=stash()?.items.get(id);if(!item)return;
  const existing=await loadItemMatch(item.name);
  const html=await Dialog.prompt({title:"Compendium Item Mapping",content:`<p>Map <strong>${clean(item.name)}</strong> to a Foundry compendium/world Item UUID. Future rolls with the same name use this mapping.</p><p>Exact-name candidate: <strong>${clean(existing?.name||"none found")}</strong></p><label>Item UUID<input name="uuid" type="text" placeholder="Compendium.pf1.pack.ItemId" required/></label><p>Open the source Item and copy its UUID from Foundry. The item currently in the stash is not replaced automatically.</p>`,callback:el=>String(el.find('[name="uuid"]').val()||"").trim(),rejectClose:false});
  if(html)await this.exec({kind:"mapItem",name:item.name,uuid:html});
 }
 async editItemPrompt(id){
  if(!isGM())return;
  const it=stash()?.items.get(id);if(!it)return;
  const f=it.flags?.[MODULE]||{};
  const result=await Dialog.prompt({title:"Quick Item Editor — PF1e",content:`<form class="pl-quick-editor"><label>Name<input name="name" value="${clean(it.name)}" maxlength="160" /></label><label>Quantity<input type="number" name="quantity" min="1" max="99999" value="${numberQuantity(it)}"/></label><label>Price (gp)<input type="number" name="price" min="0" step="0.01" value="${Number(it.system?.price)||0}"/></label><label>Weight (lb)<input type="number" name="weight" min="0" step="0.01" value="${Number(it.system?.weight?.value??it.system?.weight??0)||0}"/></label><label>Enhancement (+)<input type="number" name="enh" min="0" max="10" value="${Number(it.system?.enh)||0}"/></label><label><input type="checkbox" name="identified" ${it.system?.identified?'checked':''}/> Identified</label><label>Review status<select name="reviewStatus">${['ready','partial','needs-review'].map(v=>`<option value="${v}" ${reviewStatus(f)===v?'selected':''}>${v}</option>`).join('')}</select></label><label>GM review notes<textarea name="notes" rows="3">${clean(f.reviewNotes||"")}</textarea></label><p>For more complex PF1e properties, use the native Item sheet.</p></form>`,callback:el=>{const form=el.find('form').get(0);return Object.fromEntries([...new FormData(form).entries()].concat([['identified',form.querySelector('[name="identified"]').checked]]));},rejectClose:false});
  if(result)await this.exec({kind:"editItem",itemId:id,...result});
 }
 async _onDrop(event){
  event.preventDefault();let data;
  try{data=(foundry.applications.ux?.TextEditor?.implementation ?? TextEditor).getDragEventData(event);}catch{return;}
  if(data.type!=="Item")return;
  if(!stash())return message("Ask the GM to create the stash first.","warn");
  if(data.partyLoot?.stashItemId)return;
  const source=await fromUuid(data.uuid).catch(()=>null);
  if(!source||source.documentName!=="Item")return;
  if(source.parent?.documentName==="Actor"){
   const owner=source.parent;if(owner.id===stash()?.id)return;
   const q=await this.askQuantity(source);if(q===null)return;
   await this.exec({kind:"transfer",fromId:owner.id,toId:stash().id,itemId:source.id,quantity:q});
  }else await this.exec({kind:"copy",uuid:source.uuid});
 }
}

function rerenderApp(){if(app?.rendered)app.render();}
async function open() {
 try {await loadCatalog();if(!app)app=new LootWindow();app.render(true);}catch(e){console.error(MODULE,e);message(e.message,"error");}
}
Hooks.once("init",()=>{
 game.settings.register(MODULE,"guidedState",{scope:"world",config:false,type:Object,default:{}}); // v0.3 legacy data for migration
 game.settings.register(MODULE,"guidedSessions",{scope:"world",config:false,type:Array,default:[]});
 game.settings.register(MODULE,"partyActorIds",{scope:"world",config:false,type:Array,default:[]});
 game.settings.register(MODULE,"treasureRules",{scope:"world",config:false,type:Object,default:DEFAULT_RULES});
 game.settings.register(MODULE,"partyPermissions",{scope:"world",config:false,type:Object,default:DEFAULT_PERMISSIONS});
 game.settings.register(MODULE,"rollPresets",{scope:"world",config:false,type:Array,default:[]});
 game.settings.register(MODULE,"itemMappings",{scope:"world",config:false,type:Object,default:{}});
 game.settings.register(MODULE,"claims",{scope:"world",config:false,type:Array,default:[]});
 game.settings.register(MODULE,"rollAnimations",{name:"Animate treasure die rolls",scope:"client",config:false,type:Boolean,default:true});
 game.settings.register(MODULE,"themePreset",{name:"Party Loot Theme",scope:"client",config:false,type:String,default:"midnight"});
 game.settings.register(MODULE,"customColors",{name:"Custom Colors",scope:"client",config:false,type:Object,default:THEME_DEFAULT});
 game.settings.register(MODULE,"stashActorId",{name:"Party Stash Actor ID",hint:"Automatic storage; configure using the module button.",scope:"world",config:false,type:String,default:""});
 game.settings.register(MODULE,"playerRolls",{name:"Players can roll loot",hint:"The connected GM executes and publishes player rolls.",scope:"world",config:true,type:Boolean,default:true});
 game.settings.register(MODULE,"playerWithdraw",{name:"Players can withdraw from the stash",hint:"Transfers are checked against destination Actor ownership. Disable for GM-only distribution.",scope:"world",config:true,type:Boolean,default:true});
});
Hooks.once("ready",async()=>{
 if(game.system.id!=="pf1")return message("This module requires the Pathfinder 1e system.","warn");
 game.socket.on(SOCKET,socketMessage);
 game.modules.get(MODULE).api={open,beginGuided:g=>request({kind:"wizardStart",mode:"full",tier:"Minor",category:"Random",grade:"Auto",add:true,...g}),getGuidedState:id=>guidedState(id)||guidedSessions()[0]||null,getGuidedSessions:guidedSessions,getCatalog:loadCatalog,getStash:stash,getPartyActors:()=>partyIds().map(id=>game.actors.get(id)).filter(Boolean),inspectPhysicalItem,safePhysicalItem};
 // One-time migration from v0.3's single shared wizard, executed by the active GM only.
 if(isGM() && oneGM()?.id===game.user.id && !guidedSessions().length){
  const legacy=game.settings.get(MODULE,"guidedState");
  if(legacy?.id){
   const imported=foundry.utils.deepClone(legacy);
   imported.rollerId??=imported.ownerId;imported.rollerName??=imported.ownerName;
   imported.logOffset??=0;imported.options??={};imported.options.mode??="custom";
   await game.settings.set(MODULE,"guidedSessions",[imported]);
  }
 }
 try{await loadCatalog();}catch(err){console.error(MODULE,err);message("Failed to load the catalog.","error");}
});
Hooks.on("getSceneControlButtons",controls=>{
 // v13+: controls is a Record and tools a Record keyed by name
 if(!Array.isArray(controls)){
  const token=controls.tokens??controls.token;if(!token)return;
  token.tools??={};
  if(token.tools["party-loot"])return;
  token.tools["party-loot"]={name:"party-loot",title:"Open Party Loot",icon:"fas fa-gem",button:true,order:Object.keys(token.tools).length,onChange:()=>open()};
  return;
 }
 const token=controls.find(c=>c.name==="token");if(!token)return;
 token.tools??=[];
 if(!token.tools.some(x=>x.name==="party-loot"))token.tools.push({name:"party-loot",title:"Open Party Loot",icon:"fas fa-gem",button:true,onClick:()=>open()});
});
Hooks.on("renderActorDirectory",(_app,element)=>{
 const html=element instanceof jQuery?element:$(element); // v13 passes an HTMLElement
 if(html.find('.party-loot-open').length)return;
 const button=$(`<button type="button" class="party-loot-open"><i class="fas fa-gem"></i> Party Loot</button>`);
 button.on("click",open);
 const target=html.find('.directory-header .header-actions');if(target.length)target.append(button);else html.find('.directory-header').append(button);
});
Hooks.on("dropActorSheetData",(actor,_sheet,data)=>{
 if(!data?.partyLoot?.stashItemId)return;
 const store=stash();  if(!store||!actor||actor.id===store.id)return false;
  if(!inParty(actor)){message("This Actor is not linked to the party.","warn");return false;}
 const it=store.items.get(data.partyLoot.stashItemId);if(!it)return false;
 (async()=>{
  if(!userOwnsActor(game.user,actor)){message("You must have OWNER permission on the destination Actor.","warn");return;}
  if(!canWithdraw()){message("Withdrawals are disabled.","warn");return;}
  const qty=app?await app.askQuantity(it):numberQuantity(it);if(qty===null)return;
  try{await request({kind:"transfer",fromId:store.id,toId:actor.id,itemId:it.id,quantity:qty});}catch(err){console.warn(MODULE,err);}
 })();
 return false; // Blocks the default Foundry copy action: this is a MOVE.
});
for(const hook of ["updateActor","createItem","deleteItem","updateItem","createActor","deleteActor"]){
 Hooks.on(hook,doc=>{const store=stash();if(doc?.id===store?.id || doc?.parent?.id===store?.id || hook==="createActor" || hook==="deleteActor")rerenderApp();});
}
Hooks.on("updateSetting",doc=>{if(["stashActorId","guidedState","guidedSessions","partyActorIds","themePreset","customColors","treasureRules","partyPermissions","rollPresets","itemMappings","claims","rollAnimations"].some(k=>doc?.key===`${MODULE}.${k}`))rerenderApp();});

Hooks.on("getApplicationHeaderButtons",(sheet,buttons)=>{
 if(sheet?.document?.documentName!=="Item")return;
 const url=safeUrl(sheet.document.getFlag(MODULE,"url"));if(!url)return;
 buttons.unshift({label:"Original Reference",class:"party-loot-reference",icon:"fas fa-external-link-alt",onclick:()=>window.open(url,"_blank","noopener,noreferrer")});
});
