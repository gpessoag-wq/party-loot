import {DEFAULT_RULES,validateRules,tierForRoll,rulePercent} from './quality.mjs';
/* Pure, deterministic guided-roll state machine. No dice are rolled here.
 * The GM performs exactly one Foundry Roll per call to advanceGuided().
 */
const TIERS = ["Minor", "Medium", "Major"];
const CATEGORIES = ["Random", "Armor and Shields", "Weapons", "Potions", "Rings", "Rods", "Scrolls", "Staves", "Wands", "Wondrous Items"];
const BASES = {
  Weapons: {Melee:["Longsword","Shortsword","Dagger","Greatsword","Rapier","Battleaxe","Warhammer","Greataxe","Scimitar","Spear","Quarterstaff","Morningstar","Kukri","Flail"],Ranged:["Longbow","Shortbow","Light Crossbow","Heavy Crossbow","Sling","Composite Longbow","Composite Shortbow"]},
  "Armor and Shields": {Armor:["Chain Shirt","Breastplate","Full Plate","Chainmail","Leather Armor","Studded Leather Armor","Scale Mail","Half-Plate","Banded Mail","Hide Armor","Padded Armor"],Shield:["Heavy Steel Shield","Light Steel Shield","Buckler","Heavy Wooden Shield","Light Wooden Shield","Tower Shield"]}
};
const MATERIALS=["Adamantine","Mithral","Darkwood","Cold Iron","Alchemical Silver"];
const WONDROUS_SLOTS={Belts:"Belt",Eyes:"Eye",Hands:"Hand"};
const genKeys={Potions:"POTIONSOILS",Scrolls:"SCROLLS",Wands:"WANDS"};
const norm=s=>String(s??"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/[^a-z0-9]+/g,"");
const match=(xs,n)=>(xs||[]).filter(x=>x.min<=n&&x.max>=n);
const event=(s,text,n=null)=>s.events.push({id:s.events.length+1,roll:n,text});
const stage=(s,kind,prompt,faces=100,extra={})=>{s.awaiting={kind,prompt,faces,...extra};s.step+=1;};
const sectionById=(d,id)=>d.sections.find(x=>x.id===id);
const sectionFor=(d,cat,grade,slot)=>d.sections.find(x=>x.category===cat&&norm(x.grade)===norm(grade)&&(cat!=="Wondrous Items"||norm(x.slot)===norm(slot))&&/magic/i.test(x.name))??d.sections.find(x=>x.category===cat&&norm(x.grade)===norm(grade)&&(cat!=="Wondrous Items"||norm(x.slot)===norm(slot)));
const specialSection=(d,cat,grade)=>d.sections.find(x=>x.category===cat&&norm(x.grade)===norm(grade)&&/specific/i.test(x.name));
const gradeInText=(s)=>["Lesser Minor","Greater Minor","Lesser Medium","Greater Medium","Lesser Major","Greater Major"].find(g=>norm(s).includes(norm(g)));
const isGeneric=s=>/^(?:weapon|armor or shield|armor|shield)\s*\+\d/i.test(s);
export {BASES,MATERIALS};
export function startGuided(opts,data,userId,userName,worldRules=DEFAULT_RULES){
 const rules=validateRules(worldRules);
 const full=opts.mode==="full";
 const category=full?"Random":(CATEGORIES.includes(opts.category)?opts.category:"Random"),tier=full?null:(TIERS.includes(opts.tier)?opts.tier:"Minor");
 const grade=opts.grade!=="Auto"&&String(opts.grade||"").endsWith(tier)?opts.grade:null;
 const sectionId=opts.sectionId && sectionById(data,opts.sectionId)?.id;
 if(!full && !sectionId && tier==="Minor" && ["Rods","Staves"].includes(category))throw new Error(`${category} has no Minor distribution in the original worksheet. Select Medium or Major.`);
 const s={id:`${Date.now()}-${Math.random().toString(36).slice(2,9)}`,ownerId:userId,ownerName:userName,rollerId:userId,rollerName:userName,createdAt:new Date().toISOString(),status:"active",step:0,logOffset:0,
  rules,options:{mode:full?"full":"custom",category,tier,grade:full?"Auto":(opts.grade||"Auto"),weaponMode:full?null:(opts.weaponMode==="Ranged"?"Ranged":"Melee"),armorMode:full?null:(opts.armorMode==="Shield"?"Shield":"Armor"),add:opts.add!==false,sectionId:sectionId||null},
  events:[],part:{category:sectionId?sectionById(data,sectionId).category:(category==="Random"?null:category),tier,grade:sectionId?sectionById(data,sectionId).grade:grade,abilities:[],materials:[],extra:[]},pendingAbilities:[],currentSectionId:null,phase:"main",awaiting:null,result:null};
 if(sectionId){event(s,`Selected roll table: ${sectionById(data,sectionId).name}.`);enterSection(s,data,sectionById(data,sectionId));}
 else if(!s.part.tier){const total=rules.tiers.reduce((a,b)=>a+b,0);stage(s,"tier",`Determine treasure power: roll 1d${total}. Tier weights: Minor ${rules.tiers[0]}, Medium ${rules.tiers[1]}, Major ${rules.tiers[2]}. Module setting, not from the spreadsheet.`,total);}
 else if(!s.part.category)stage(s,"category",`Treasure category (${tier}): roll 1d100.`);
 else if(genKeys[s.part.category]){s.part.grade=tier;afterGrade(s,data);}
 else if(!s.part.grade)stage(s,"grade",`Determine Lesser/Greater for ${tier} (01–${rules.lesserChance} Lesser, otherwise Greater; module distribution).`);
 else afterGrade(s,data);
 return s;
}
function afterGrade(s,data){
 const p=s.part;
 if(s.options.mode==="full"&&p.category==="Weapons"&&!s.options.weaponMode)return stage(s,"weaponKind",`Choose weapon type: roll 1d100 (${s.rules.rangedChance}% Ranged, otherwise Melee). Supplemental module rule.`,100);
 if(s.options.mode==="full"&&p.category==="Armor and Shields"&&!s.options.armorMode)return stage(s,"armorKind",`Choose equipment type: roll 1d100 (${s.rules.shieldChance}% Shield, otherwise Armor). Supplemental module rule.`,100);
 if(["Armor and Shields","Weapons"].includes(p.category))return stage(s,"material",`Equipment material: roll 1d100 (${s.rules.specialMaterialChance}% special material; otherwise standard). Supplemental module rule.`);
 if(p.category==="Wondrous Items")return stage(s,"slot","Wondrous item equipment slot: roll 1d100.");
 if(genKeys[p.category])return stage(s,"spellLevel",`Roll for the spell level of ${p.category.toLowerCase()} — 1d100.`);
 enterMainSection(s,data);
}
function enterMainSection(s,data){
 let target=sectionFor(data,s.part.category,s.part.grade,s.part.slot);
 if(!target&&s.options.grade==="Auto"){
   const other=s.part.grade.startsWith("Lesser")?`Greater ${s.part.tier}`:`Lesser ${s.part.tier}`;
   target=sectionFor(data,s.part.category,other,s.part.slot);
   if(target){s.part.grade=other;event(s,`No dedicated table for the selected subtier; using ${other}.`);}
 }
 if(!target){s.status="blocked";s.awaiting=null;event(s,`No table matches ${s.part.category} / ${s.part.grade}${s.part.slot?` / ${s.part.slot}`:""}.`);return;}
 enterSection(s,data,target);
}
function enterSection(s,data,section){
 s.currentSectionId=section.id;
 event(s,`Current table: ${section.name}.`);
 if(section.buckets.length>1){
  if(!section.selection?.length){s.status="blocked";s.awaiting=null;event(s,`Missing result-group distribution in ${section.name}.`);return;}
  stage(s,"bucket",`Roll to select the result group for ${section.name}: 1d100.`,100,{sectionId:section.id});
 }else stage(s,"entry",`Roll 1d100 on ${section.name} / ${section.buckets[0].name}.`,100,{sectionId:section.id,bucket:section.buckets[0].name});
}
function afterEntry(s,data,entry,section){
 const p=s.part;
 if(s.phase==="ability"){
  p.abilities.push({name:entry.name,url:entry.url||"",source:section.name});
  event(s,`Special ability added: ${entry.name}.`);
  s.pendingAbilities.shift();
  if(s.pendingAbilities.length)return enterNextAbility(s,data);
  return toBaseOrDone(s);
 }
 const nestedGrade=gradeInText(entry.name);
 const nested=nestedGrade&&/specific/i.test(entry.name)?specialSection(data,p.category,nestedGrade):null;
 if(nested)return enterSection(s,data,nested);
 p.entry={name:entry.name,url:entry.url||"",price:entry.price||"",cell:entry.cell||"",section:section.name,sheet:section.sheet};
 p.generic=isGeneric(entry.name);
 if(p.generic){
  const re=/(one|two|three|four|[1-4])\s*\+(\d+)\s*special abilit/gi;
  const nums={one:1,two:2,three:3,four:4};
  // Several original rows list TWO mutually exclusive alternatives: armor OR shield.
  // Apply only the chosen base-equipment branch, never both ability counts.
  let abilityText=entry.name;
  if(p.category==="Armor and Shields" && /\s+or\s+\+\d+\s+shield\b/i.test(entry.name)){
   const parts=entry.name.split(/\s+or\s+(?=\+\d+\s+shield\b)/i);
   abilityText=s.options.armorMode==="Shield"?`shield ${parts[1]||parts[0]}`:parts[0];
  }
  for(const m of abilityText.matchAll(re)){
   const count=nums[m[1].toLowerCase()]||Number(m[1]);
   for(let i=0;i<count;i++)s.pendingAbilities.push({bonus:Number(m[2])});
  }
  if(s.pendingAbilities.length)return enterNextAbility(s,data);
  return toBaseOrDone(s);
 }
 return complete(s);
}
function enterNextAbility(s,data){
 const p=s.part,next=s.pendingAbilities[0],mode=p.category==="Weapons"?s.options.weaponMode:(s.options.armorMode==="Shield"?"shield":"armor");
 const targetName=p.category==="Weapons"?`Special abilities (${mode} +${next.bonus})`:`Special abilities (+${next.bonus} ${mode})`;
 const target=data.sections.find(x=>x.name===targetName&&x.category===p.category);
 if(!target){event(s,`Table ${targetName} not found; ability requires GM review.`);p.abilities.push({name:`[Pending ability +${next.bonus} ]`,url:""});s.pendingAbilities.shift();return s.pendingAbilities.length?enterNextAbility(s,data):toBaseOrDone(s);}
 s.phase="ability";enterSection(s,data,target);
}
function toBaseOrDone(s){
 if(!s.part.generic)return complete(s);
 const p=s.part,cat=p.category;
 const mode=cat==="Weapons"?s.options.weaponMode:s.options.armorMode;
 const options=BASES[cat]?.[mode]||[];
 if(!options.length)return complete(s);
 s.part.baseOptions=options;
 stage(s,"base",`Choose the base equipment (${mode}) or roll 1d${options.length} to select one randomly.`,options.length,{options});
}
function complete(s){
 const p=s.part;
 if(p.generic&&p.baseName){
  const bonus=String(p.entry?.name||"").match(/\+(\d+)/)?.[1]||"";
  p.entry.name=`${p.baseName}${bonus?` +${bonus}`:""}${p.abilities.length?` — ${p.abilities.map(x=>x.name).join(", ")}`:""}${p.specialMaterial?` (${p.specialMaterial})`:""}`;
 }
 s.status="complete";s.awaiting=null;
 s.result={entry:{...p.entry},section:{name:p.entry?.section||p.category,category:p.category,sheet:p.entry?.sheet||""},category:p.category,grade:p.grade,tier:p.tier,trace:s.events.map(e=>e.roll===null?e.text:`${e.text} [${e.roll}]`),generic:!!p.generic,notes:[...(p.extra||[])],generated:{...p}};
 if(p.generic&&p.abilities?.length)s.result.notes.push("Special abilities are recorded in the item description. Verify effects and prices in PF1e before use.");
 event(s,`Final result: ${p.entry?.name||"no item"}.`);
 return s;
}
export function advanceGuided(original,value,data,extra={}){
 const s=structuredClone(original);
 if(s.status!=="active"||!s.awaiting)throw new Error("No step is pending.");
 const w=s.awaiting,n=Number(value);
 if(w.faces&&(!Number.isInteger(n)||n<1||n>w.faces))throw new Error(`Result is outside 1–${w.faces}.`);
 s.awaiting=null;
 const p=s.part;
 if(w.kind==="tier"){
  p.tier=tierForRoll(n,s.rules.tiers);event(s,`Treasure power: ${p.tier} (module weights ${s.rules.tiers.join('/')}).`,n);
  stage(s,"category",`Treasure category (${p.tier}): roll 1d100 using the original treasure-type distribution.`);
 }else if(w.kind==="category"){
  const row=data.categoryTable.find(r=>r[p.tier.toLowerCase()]?.min<=n&&r[p.tier.toLowerCase()]?.max>=n);
  if(!row)throw new Error("The category table does not cover this result.");
  p.category=({"Armor and shields":"Armor and Shields","Wondrous items":"Wondrous Items"})[row.name]||row.name;
  event(s,`Category: ${p.category}.`,n);
  if(genKeys[p.category]){p.grade=p.tier;afterGrade(s,data);}
  else if(!p.grade)stage(s,"grade",`Determine Lesser/Greater for ${p.tier} (${s.rules.lesserChance}% Lesser; remaining Greater).`);else afterGrade(s,data);
 }else if(w.kind==="grade"){
  p.grade=`${rulePercent(n,s.rules.lesserChance)?"Lesser":"Greater"} ${p.tier}`;event(s,`Subtier: ${p.grade} (${s.rules.lesserChance}% Lesser / module distribution).`,n);afterGrade(s,data);
 }else if(w.kind==="weaponKind"){
  s.options.weaponMode=rulePercent(n,s.rules.rangedChance)?"Ranged":"Melee";event(s,`Weapon type: ${s.options.weaponMode} (supplemental percentile roll).`,n);afterGrade(s,data);
 }else if(w.kind==="armorKind"){
  s.options.armorMode=rulePercent(n,s.rules.shieldChance)?"Shield":"Armor";event(s,`Equipment type: ${s.options.armorMode} (supplemental percentile roll).`,n);afterGrade(s,data);
 }else if(w.kind==="material"){
  p.specialMaterial=n<=s.rules.specialMaterialChance?"[special material to select]":null;
  event(s,n<=s.rules.specialMaterialChance?"Special material: choose the material (not specified by the original table).":"Standard material.",n);
  if(n<=s.rules.specialMaterialChance)stage(s,"materialChoice","Select a special material (supplemental table; not distributed in the original worksheet).",MATERIALS.length,{options:MATERIALS});
  else if(p.category==="Weapons")enterQuality(s,data);else enterMainSection(s,data);
 }else if(w.kind==="materialChoice"){
  p.specialMaterial=extra.choice||MATERIALS[n-1];
  event(s,`Material selected: ${p.specialMaterial}.`,n);
  if(p.category==="Weapons")enterQuality(s,data);else enterMainSection(s,data);
 }else if(w.kind==="quality"){
  const entry=sectionById(data,w.sectionId)?.buckets[0]?.entries.find(x=>x.min<=n&&x.max>=n);
  if(!entry)throw new Error("Result is not covered by the quality table.");
  if(!/^no special qualities/i.test(entry.name))p.extra.push(`Additional quality: ${entry.name}`);
  event(s,`Additional quality: ${entry.name}.`,n);
  enterMainSection(s,data);
 }else if(w.kind==="slot"){
  const row=data.wondrousSlots.find(x=>x.min<=n&&x.max>=n);
  if(!row)throw new Error("Result has no slot in the original worksheet.");
  p.slot=WONDROUS_SLOTS[row.name]||row.name;event(s,`Equipment slot: ${p.slot}.`,n);enterMainSection(s,data);
 }else if(w.kind==="spellLevel"){
  const gen=data.generators[genKeys[p.category]],row=gen.rows.find(x=>x[p.tier.toLowerCase()]?.min<=n&&x[p.tier.toLowerCase()]?.max>=n);
  if(!row)throw new Error("No spell level for this result in the original sheet.");
  p.spellLevel=Number(String(row.level).match(/\d+/)?.[0]||0);p.casterLevel=Number(String(row.caster).match(/\d+/)?.[0]||1);
  p.generatorUrl=gen.url;p.spellType=p.category==="Potions"?"potion":p.category==="Scrolls"?"scroll":"wand";
  event(s,`Spell level ${p.spellLevel}, CL ${p.casterLevel}; next step: specific spell.`,n);
  stage(s,"spell","Roll for a compendium spell or select one manually. The spell is revealed before the item is generated.",0);
 }else if(w.kind==="bucket"){
  const section=sectionById(data,w.sectionId),b=section?.selection.find(x=>x.min<=n&&x.max>=n);
  if(!b)throw new Error("Result is outside the group ranges.");
  const bucket=section.buckets.find(x=>x.name===b.name);if(!bucket)throw new Error("Result group not found.");
  event(s,`Group ${bucket.name}: ${section.name}.`,n);
  stage(s,"entry",`Roll 1d100 on ${section.name} / ${bucket.name}.`,100,{sectionId:section.id,bucket:bucket.name});
 }else if(w.kind==="entry"){
  const sec=sectionById(data,w.sectionId),bucket=sec?.buckets.find(b=>b.name===w.bucket),matched=match(bucket?.entries,n);
  if(!matched.length||/^roll again$/i.test(matched[0].name)){
   event(s,matched.length?`The table requires another roll on ${sec.name}.`:`Missing range in original table ${sec.name}: reroll only this d100.`,n);
   stage(s,"entry",`Repeat 1d100 on ${sec.name} / ${bucket.name}.`,100,{sectionId:sec.id,bucket:bucket.name});
  }else{
   event(s,`Result: ${matched[0].name}${matched.length>1?" (overlapping range in original worksheet)":""}.`,n);
   afterEntry(s,data,matched[0],sec);
  }
 }else if(w.kind==="base"){
  p.baseName=String(extra.choice||w.options[n-1]||"").slice(0,100);
  event(s,`Base equipment: ${p.baseName}.`,n);complete(s);
 }else if(w.kind==="spell"){
  if(!extra.name)throw new Error("Choose a spell for this step.");
  p.spellName=String(extra.name).slice(0,140);p.spellUuid=String(extra.uuid||"");p.verified=!!extra.uuid;
  const label={Potions:"Potion",Scrolls:"Scroll",Wands:"Wand"}[p.category];
  p.entry={name:`${label} of ${p.spellName} (CL ${p.casterLevel})`,url:p.generatorUrl,price:"",section:p.category};
  p.generic=!p.verified;event(s,`Spell selected: ${p.spellName} (${p.verified?"PF1e compendium":"manual entry"}).`,w.faces?n:null);
  if(p.generic)p.extra.push("Spell entered manually: verify conditions and configure mechanics before use.");
  complete(s);
 }else throw new Error(`Unknown step: ${w.kind}`);
 return s;
}
function enterQuality(s,data){
 const q=data.sections.find(x=>x.name==="Special Qualities"&&x.category==="Weapons");
 if(q)stage(s,"quality","Weapon special quality: roll 1d100.",100,{sectionId:q.id});else enterMainSection(s,data);
}
