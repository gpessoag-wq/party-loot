import {assertTransferCount,prepareForCreate,strictQuantity,validateWithFoundry} from './item-safety.mjs';
import {signatureForUndo} from './quality.mjs';
/*
 * All mutations are serialized by the active GM's Party Loot task queue.
 * Detect writes that succeeded before a Foundry hook/operation threw; never
 * silently report a successful transfer if any validation or rollback failed.
 */
export async function guardedMove(sourceActor,destActor,itemId,requested){
 if(!sourceActor||!destActor||sourceActor.id===destActor.id)throw new Error('Source and destination must be different Actors.');
 const source=sourceActor.items.get(itemId);if(!source)throw new Error('Source item not found.');
 const available=strictQuantity(source.system?.quantity??1);
 const qty=assertTransferCount(Number(requested),available);
 const original=source.toObject();
 const data=prepareForCreate(original);
 data.system.quantity=qty;
 const opId=globalThis.foundry?.utils?.randomID?.(16) ?? `${Date.now()}-${Math.random()}`;
 data.flags??={};data.flags['party-loot']={...data.flags['party-loot'],transferOperation:opId};
 validateWithFoundry(data,destActor);
 let created=null,sourceMutationAttempted=false;
 try{
  created=await destActor.createEmbeddedDocuments('Item',[data]);
  if(!Array.isArray(created)||created.length!==1||!created[0]?.id)throw new Error('Destination creation returned no Item.');
  sourceMutationAttempted=true;
  if(qty===available)await sourceActor.deleteEmbeddedDocuments('Item',[itemId]);
  else await sourceActor.updateEmbeddedDocuments('Item',[{_id:itemId,'system.quantity':available-qty}]);
 }catch(error){
  const rollbackErrors=[];
  // The destination may have been saved even if createEmbeddedDocuments threw.
  // The unique operation marker identifies our own Item, not another actor's changes.
  const destinationCopies=(destActor.items?.contents||[]).filter(i=>i.flags?.['party-loot']?.transferOperation===opId);
  for(const item of destinationCopies){
   try{await destActor.deleteEmbeddedDocuments('Item',[item.id]);}catch(rb){rollbackErrors.push(`destination ${item.id}: ${rb.message}`);}
  }
  // If source mutation threw after committing, restore the original stack.
  if(sourceMutationAttempted){
   try{
    const after=sourceActor.items.get(itemId);
    if(after){
     if(strictQuantity(after.system?.quantity)!==available)await sourceActor.updateEmbeddedDocuments('Item',[{_id:itemId,'system.quantity':available}]);
    }else{
     // Source deletion committed before an error was reported. New embedded ID may differ.
     const restored=await sourceActor.createEmbeddedDocuments('Item',[prepareForCreate(original)]);
     if(restored?.length!==1)throw new Error('Source item could not be restored.');
    }
   }catch(rb){rollbackErrors.push(`source: ${rb.message}`);}
  }
  if(rollbackErrors.length)throw new Error(`Transfer failed and compensation was incomplete. DO NOT RETRY until the GM checks both inventories. Original error: ${error.message}. Recovery errors: ${rollbackErrors.join('; ')}`);
  throw new Error(`Transfer did not complete; the inventory was returned to its prior state. Reason: ${error.message}`);
 }
 return {name:source.name,quantity:qty,sourceId:itemId,destinationId:created[0].id,fromId:sourceActor.id,toId:destActor.id,guard:signatureForUndo(created[0].toObject()),sourceBefore:available,sourceAfterGuard:sourceActor.items.get(itemId)?signatureForUndo(sourceActor.items.get(itemId).toObject()):null};
}
