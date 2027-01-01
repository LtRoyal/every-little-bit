"use strict";
window.ELBMarket=(()=>{
// Public ESI region IDs and exact NPC station location IDs. The regional
// order book is always filtered down to the chosen station.
const MARKET_HUBS=Object.freeze({
 jita:Object.freeze({key:'jita',label:'Jita 4-4',stationName:'Jita IV - Moon 4 - Caldari Navy Assembly Plant',stationId:60003760,regionId:10000002,regionName:'The Forge',corporation:'Caldari Navy',faction:'Caldari Faction'}),
 amarr:Object.freeze({key:'amarr',label:'Amarr VIII (Oris)',stationName:'Amarr VIII (Oris) - Emperor Family Academy',stationId:60008494,regionId:10000043,regionName:'Domain',corporation:'Emperor Family',faction:'Amarr Faction'}),
 dodixie:Object.freeze({key:'dodixie',label:'Dodixie IX-20',stationName:'Dodixie IX - Moon 20 - Federation Navy Assembly Plant',stationId:60011866,regionId:10000032,regionName:'Sinq Laison',corporation:'Federation Navy',faction:'Gallente Faction'}),
 hek:Object.freeze({key:'hek',label:'Hek VIII-12',stationName:'Hek VIII - Moon 12 - Boundless Creation Factory',stationId:60005686,regionId:10000042,regionName:'Metropolis',corporation:'Boundless Creation',faction:'Minmatar Faction'})
});
let activeMarketHubKey='jita',marketEpoch=0;
const isMarketHub=key=>typeof key==='string'&&Object.prototype.hasOwnProperty.call(MARKET_HUBS,key);
const marketHub=()=>MARKET_HUBS[activeMarketHubKey];
const marketContext=()=>({hub:marketHub(),epoch:marketEpoch});
const isCurrentMarket=context=>context.epoch===marketEpoch&&context.hub.key===activeMarketHubKey;
const MARKET_CACHE_TTL=300_000;
const isk=n=>Number(n).toLocaleString('en-GB',{maximumFractionDigits:0})+' ISK';
const sort=(a,b)=>a.name.localeCompare(b.name,'en',{sensitivity:'base'});
let dataset=null;
const ordersCache=new Map();
// ESI Date/HTTP Age describe the response, not a guaranteed market-price snapshot.
const marketInfo={lastFetched:null,esiDate:null,ageSeconds:null,requests:0,reused:0,recipeGenerated:null,frozen:false};
function resetMarketActivity(){
 marketEpoch++;
 Object.assign(marketInfo,{lastFetched:null,esiDate:null,ageSeconds:null,requests:0,reused:0,frozen:false});
 // Retain fresh station-specific entries, never stale entries across runs.
 const now=Date.now();
 for(const [key,entry] of ordersCache)if(!entry.pending&&entry.expiresAt<=now)ordersCache.delete(key);
}
function noteMarketFetchTime(when){
 if(when&&(!marketInfo.lastFetched||when>marketInfo.lastFetched))marketInfo.lastFetched=when;
}
let onMarketInfo=()=>{};
function updateMarketInfo(){onMarketInfo({...marketInfo,hub:marketHub(),loaded:!!dataset});}
function marketTime(date){if(!date)return 'Not yet retrieved';const d=new Date(date);if(Number.isNaN(d.getTime()))return 'Unknown';return d.toLocaleString('en-GB',{year:'numeric',month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit',timeZoneName:'short'});}
// Shared queue: no more than four ESI requests can be in flight, including
// material and item-name lookups. Keep the slot until JSON is read.
const ITEM_CONCURRENCY=4,ESI_CONCURRENCY=4;
const esiQueue=[];
let esiActive=0,esiBlockedUntil=0,marketInfoTimer=null;
function scheduleMarketInfo(){
 if(marketInfoTimer!==null)return;
 marketInfoTimer=setTimeout(()=>{marketInfoTimer=null;updateMarketInfo()},250);
}
function drainEsiQueue(){
 while(esiActive<ESI_CONCURRENCY&&esiQueue.length){
  const job=esiQueue.shift();
  if(Date.now()<esiBlockedUntil){job.reject(Error('ESI rate limit reached; please wait before calculating again.'));continue}
  esiActive++;
  Promise.resolve().then(job.run).then(job.resolve,job.reject).finally(()=>{esiActive--;drainEsiQueue()});
 }
}
function fetchEsi(url,options,onResponse){
 return new Promise((resolve,reject)=>{
  esiQueue.push({resolve,reject,run:async()=>{
   const response=await fetch(url,options);
   if(onResponse)onResponse(response);
   if(response.status===429||response.status===420){
    const retry=response.headers.get('retry-after');
    let wait=retry===null?NaN:Number(retry)*1000;
    if(!Number.isFinite(wait)&&retry)wait=Date.parse(retry)-Date.now();
    if(!Number.isFinite(wait)){
     const reset=response.headers.get('x-esi-error-limit-reset');
     wait=reset===null?60000:Number(reset)*1000;
    }
    esiBlockedUntil=Math.max(esiBlockedUntil,Date.now()+Math.max(1000,Number.isFinite(wait)?wait:60000));
   }
   const data=response.ok?await response.json():null;
   return {response,data};
  }});
  drainEsiQueue();
 });
}
function parseInventory(text){
 const map=new Map(),bad=[];
 text.split(/\r?\n/).forEach((line,i)=>{
  if(!line.trim())return;
  const parts=line.split('\t').map(s=>s.trim());let name='',qty=1;
  if(parts.length>=2){
   // Clipboard exports may contain a name followed by empty tab columns.
   // A missing quantity means one item, not an invalid inventory line.
   const nonempty=parts.filter(Boolean);
   const numeric=value=>/^\d[\d,]*$/.test(value);
   if(nonempty.length===1){name=nonempty[0]}
   else if(numeric(nonempty[1])){name=nonempty[0];qty=Number(nonempty[1].replaceAll(',',''))}
   else if(numeric(nonempty[0])){name=nonempty[1];qty=Number(nonempty[0].replaceAll(',',''))}
   else{bad.push(i+1);return}
  }else{
   const m=line.trim().match(/^(.*?)\s{2,}(\d[\d,]*)(?:\s{2,}.*)?$/);
   if(m){name=m[1].trim();qty=Number(m[2].replaceAll(',',''))}
   else{
    name=line.trim();
    // Single-space quantities are accepted only for a verified item name.
    // This avoids misreading legitimate EVE item names ending in numbers.
    const trailing=name.match(/^(.*?)\s+(\d[\d,]*)$/);
    if(trailing && dataset && Object.prototype.hasOwnProperty.call(dataset,trailing[1].trim().toLowerCase())){
     name=trailing[1].trim();qty=Number(trailing[2].replaceAll(',',''));
    }
   }
  }
  if(!name||!Number.isSafeInteger(qty)||qty<1){bad.push(i+1);return}
  const key=name.toLowerCase(),old=map.get(key);
  const combined=(old?.qty||0)+qty;if(!Number.isSafeInteger(combined)){bad.push(i+1);return} map.set(key,{name:old?.name||name,qty:combined});
 });return{items:[...map.values()].sort(sort),bad};
}
const typeIdCache=new Map();
async function resolveTypeId(name){
 const key=name.toLowerCase();
 if(typeIdCache.has(key))return typeIdCache.get(key);
 const job=(async()=>{
  const {response,data}=await fetchEsi('https://esi.evetech.net/latest/universe/ids/',{
   method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify([name])
  });
  if(!response.ok)throw Error(`ESI item-name lookup failed (${response.status})`);
  const found=(data.inventory_types||[]).find(x=>x.name.toLowerCase()===key);
  if(!found)throw Error('Item name not found in EVE item database');
  return found.id;
 })();
 typeIdCache.set(key,job);
 try{return await job}catch(e){typeIdCache.delete(key);throw e}
}
async function getOrders(typeId,context=marketContext()){
 const {hub,epoch}=context;
 // Each station has its own buy-order cache, even if an item exists everywhere.
 const key=hub.regionId+':'+hub.stationId+':'+typeId;
 const cached=ordersCache.get(key);
 if(cached&&(cached.pending||cached.epoch===epoch||cached.expiresAt>Date.now())){
  if(isCurrentMarket(context)){cached.epoch=epoch;marketInfo.reused++;scheduleMarketInfo()}
  const orders=await cached.promise;
  if(isCurrentMarket(context)){noteMarketFetchTime(cached.fetchedAt);scheduleMarketInfo()}
  return orders;
 }
 const entry={epoch,pending:true,expiresAt:Infinity,fetchedAt:null,promise:null};
 const job=(async()=>{let all=[];
  for(let page=1;page<=100;page++){
   const url=`https://esi.evetech.net/latest/markets/${hub.regionId}/orders/?order_type=buy&type_id=${typeId}&page=${page}`;
   const {response,data}=await fetchEsi(url,undefined,response=>{
    const now=Date.now();entry.fetchedAt=new Date(now).toISOString();
    // ESI caches market orders for up to five minutes. Honour an earlier
    // Expires header, when exposed, and never retain completed data indefinitely.
    const expires=Date.parse(response.headers.get('expires')||'');
    entry.expiresAt=Math.min(entry.expiresAt,now+MARKET_CACHE_TTL,Number.isFinite(expires)?expires:Infinity);
    // A previous hub's pending request must not alter this hub's UI/timestamp.
    if(!isCurrentMarket(context))return;
    noteMarketFetchTime(entry.fetchedAt);marketInfo.requests++;
    const dateHeader=response.headers.get('date'),ageHeader=response.headers.get('age');
    if(dateHeader&&!Number.isNaN(Date.parse(dateHeader)))marketInfo.esiDate=dateHeader;
    if(ageHeader!==null&&Number.isFinite(Number(ageHeader)))marketInfo.ageSeconds=Number(ageHeader);
    scheduleMarketInfo();
   });
   if(!response.ok)throw Error(`ESI error ${response.status} for type ${typeId} at ${hub.label}`);
   if(!Array.isArray(data))throw Error('Unexpected ESI response');
   all.push(...data.filter(o=>o.location_id===hub.stationId&&o.is_buy_order===true&&o.volume_remain>0));
   const pages=Number(response.headers.get('x-pages')||1);if(page>=pages)break;
   if(page===100)throw Error('Too many market pages; cannot verify full buy-order depth');
  }return all.sort((a,b)=>b.price-a.price);
 })();
 entry.promise=job;ordersCache.set(key,entry);
 try{return await job}catch(e){if(ordersCache.get(key)===entry)ordersCache.delete(key);throw e}
 finally{entry.pending=false}
}
function fillValue(orders,qty){let left=qty,total=0;for(const o of orders){if(left<=0)break;const take=Math.min(left,o.volume_remain);if(take<Math.min(o.min_volume||1,o.volume_remain))continue;total+=take*o.price;left-=take}return left===0?total:null}
async function price(typeId,qty,context=marketContext()){return fillValue(await getOrders(typeId,context),qty)}
async function buyOrderStatus(typeId,qty,context=marketContext()){const orders=await getOrders(typeId,context);const available=orders.reduce((sum,o)=>sum+o.volume_remain,0);return available===0?`No ${context.hub.label} buy orders available`:`Insufficient usable ${context.hub.label} buy-order volume (${available.toLocaleString('en-GB')} available for ${qty.toLocaleString('en-GB')} units)`;}
async function evaluateItem(item,y,t,context=marketContext()){
   const def=dataset[item.name.toLowerCase()];
    if(!def){
     try{
      const typeId=await resolveTypeId(item.name);
      const sell=await price(typeId,item.qty,context);
      if(sell!==null)return {...item,action:'SELL',sell,best:sell,sellOnly:true,meltValue:null,meltValuationComplete:false};
      else return {...item,action:'NO_BUY',sell:null,sellOnly:true,buyStatus:await buyOrderStatus(typeId,item.qty,context),meltValue:null,meltValuationComplete:false};
     }catch(e){return {...item,action:'REVIEW',meltValue:null,meltValuationComplete:false,reason:'Missing recipe; item/market lookup failed: '+e.message}}
    }
   try{
    // A missing full-stack item buy order does not prevent valuation of recovered materials.
    const portion=Number(def.portionSize||1);
    if(!Number.isSafeInteger(portion)||portion<1)throw Error('Invalid SDE reprocessing portion size');
    const ammo=portion>1;
    const meltQty=Math.floor(item.qty/portion)*portion;
    const remainder=item.qty-meltQty;
    const sell=await price(def.id,item.qty,context);
    const leftoverValue=remainder?await price(def.id,remainder,context):0;
    let meltValue=0,failure=null;
    const recoveredMaterials=[];
    if(meltQty===0){
     if(sell!==null)return {...item,ammo,meltQty,remainder,meltValue:0,meltValuationComplete:true,sell,best:sell,action:'SELL',reason:`Fewer than ${portion} units required for a reprocessing batch; remaining ${remainder} must be sold.`};
     else return {...item,ammo,meltQty,remainder,meltValue:0,meltValuationComplete:true,action:'NO_BUY',buyStatus:await buyOrderStatus(def.id,item.qty,context)};
    }
    // Build the recipe first; independent material market lookups can run together.
    // Preserve recipe order when applying values and reporting the first failure.
    for(const[materialId,amount]of def.materials){
     if(!Number.isSafeInteger(amount)||amount<=0){failure='Invalid material quantity';break}
     const units=Math.floor(amount*(meltQty/portion)*y*(1-t)+1e-9);if(units===0)continue;
     recoveredMaterials.push({id:materialId,qty:units});
    }
    if(!failure){
     const materialValues=await Promise.all(recoveredMaterials.map(m=>price(m.id,m.qty,context).then(value=>({value}),error=>({error}))));
     for(let j=0;j<recoveredMaterials.length;j++){
      const outcome=materialValues[j];
      if(outcome.error)throw outcome.error;
      if(outcome.value===null){failure=`Insufficient ${context.hub.label} buy orders for material type ${recoveredMaterials[j].id}`;break}
      meltValue+=outcome.value;
     }
    }
    const meltValuationComplete=failure===null;
    if(remainder&&leftoverValue===null)failure=failure||`Insufficient ${context.hub.label} buy orders for remaining units`;
    const rep=failure?null:meltValue+leftoverValue;
    const details={ammo,meltQty,remainder,meltValue,leftoverValue,meltValuationComplete,recoveredMaterials};
    if(failure){
     if(sell!==null)return {...item,...details,sell,best:sell,action:'SELL',reason:`Reprocessing comparison unavailable: ${failure}`};
     else return {...item,...details,action:'NO_BUY',sell:null,buyStatus:await buyOrderStatus(def.id,item.qty,context),reason:`Reprocessing valuation incomplete: ${failure}`};
    }else if(sell===null)return {...item,...details,sell:null,rep,action:'NO_BUY',buyStatus:await buyOrderStatus(def.id,item.qty,context)};
    else return {...item,...details,sell,rep,best:Math.max(sell,rep),action:rep>sell?'REPROCESS':'SELL'};
   }catch(e){return {...item,action:'REVIEW',reason:'Market lookup failed: '+e.message}}

}
let loadPromise=null;
function loadData(){
 if(!loadPromise)loadPromise=(async()=>{
  try{
   const r=await fetch('./eve-data.json',{cache:'no-cache'});
   if(!r.ok)throw Error('HTTP '+r.status);
   const data=await r.json();
   if(!data.items||Object.keys(data.items).length<1000)throw Error('Incomplete dataset');
   dataset=data.items;marketInfo.recipeGenerated=data.generated||null;
   updateMarketInfo();return true;
  }catch(e){dataset=null;marketInfo.recipeGenerated=null;updateMarketInfo();throw e;}
 })().catch(e=>{loadPromise=null;throw e;});
 return loadPromise;
}
function setHub(key){if(!isMarketHub(key))throw Error('Unknown trade hub');activeMarketHubKey=key;resetMarketActivity();updateMarketInfo();}
function reset(){resetMarketActivity();updateMarketInfo();}
function setListener(fn){onMarketInfo=fn;updateMarketInfo();}
async function calculate(text,y,t,{onProgress=()=>{},cancelled=()=>false}={}){
 await loadData();
 const {items,bad}=parseInventory(text);
 if(!items.length)throw Error('Paste valid EVE item rows first.');
 if(!Number.isFinite(y)||!Number.isFinite(t)||y<0||y>1||t<0||t>1)throw Error('Invalid yield or tax.');
 if(cancelled())return {cancelled:true};
 reset();const context=marketContext();const completed=new Array(items.length);
 let next=0,done=0;
 onProgress([],0,items.length);
 async function check(){
  while(next<items.length&&!cancelled()&&isCurrentMarket(context)){
   const i=next++;
   completed[i]=await evaluateItem(items[i],y,t,context);
   if(cancelled()||!isCurrentMarket(context))return;
   onProgress(completed.filter(Boolean),++done,items.length);
  }
 }
 await Promise.all(Array.from({length:Math.min(ITEM_CONCURRENCY,items.length)},check));
 if(cancelled()||!isCurrentMarket(context))return {cancelled:true};
 updateMarketInfo();
 return {results:completed.filter(Boolean),bad};
}
function summarize(results){
 const sum=(xs,f)=>xs.reduce((s,x)=>s+(f(x)||0),0);
 const valued=results.filter(x=>x.action==='SELL'||x.action==='REPROCESS');
 const comparable=valued.filter(x=>Number.isFinite(x.sell));
 const sellRows=valued.filter(x=>x.action==='SELL'),meltRows=valued.filter(x=>x.action==='REPROCESS');
 const totalSell=sum(comparable,x=>x.sell);
 const extra=sum(comparable,x=>Math.max(0,x.best-x.sell));
 const sellBest=sum(sellRows,x=>x.best)+sum(meltRows,x=>x.leftoverValue);
 const meltBest=sum(meltRows,x=>x.meltValue);
 const meltKnown=results.filter(x=>x.meltValuationComplete===true&&Number.isFinite(x.meltValue));
 return {sellRows,meltRows,totalSell,extra,sellBest,meltBest,best:sellBest+meltBest,totalMelt:sum(meltKnown,x=>x.meltValue),meltKnown:meltKnown.length,sellOnly:results.filter(x=>x.sellOnly).length,missingMelt:results.filter(x=>!x.sellOnly&&!meltKnown.includes(x)).length,missingSell:results.length-comparable.length,gain:totalSell?100*extra/totalSell:null};
}
return {loadData,setHub,reset,setListener,parseInventory,calculate,summarize,marketTime,hubs:MARKET_HUBS,fillValue};
})();
