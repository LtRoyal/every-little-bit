'use strict';
const $=id=>document.getElementById(id);
// Public ESI region, hub system and exact station IDs. Only buy orders
// that can be filled from the chosen station are eligible.
const MARKET_HUBS=Object.freeze({
 jita:Object.freeze({key:'jita',label:'Jita 4-4',stationName:'Jita IV - Moon 4 - Caldari Navy Assembly Plant',stationId:60003760,systemId:30000142,regionId:10000002,regionName:'The Forge',corporation:'Caldari Navy',faction:'Caldari Faction'}),
 amarr:Object.freeze({key:'amarr',label:'Amarr VIII (Oris)',stationName:'Amarr VIII (Oris) - Emperor Family Academy',stationId:60008494,systemId:30002187,regionId:10000043,regionName:'Domain',corporation:'Emperor Family',faction:'Amarr Faction'}),
 dodixie:Object.freeze({key:'dodixie',label:'Dodixie IX-20',stationName:'Dodixie IX - Moon 20 - Federation Navy Assembly Plant',stationId:60011866,systemId:30002659,regionId:10000032,regionName:'Sinq Laison',corporation:'Federation Navy',faction:'Gallente Faction'}),
 hek:Object.freeze({key:'hek',label:'Hek VIII-12',stationName:'Hek VIII - Moon 12 - Boundless Creation Factory',stationId:60005686,systemId:30002053,regionId:10000042,regionName:'Metropolis',corporation:'Boundless Creation',faction:'Minmatar Faction'})
});
let activeMarketHubKey='jita',marketEpoch=0;
const isMarketHub=key=>typeof key==='string'&&Object.prototype.hasOwnProperty.call(MARKET_HUBS,key);
const marketHub=()=>MARKET_HUBS[activeMarketHubKey];
const marketContext=()=>({hub:marketHub(),epoch:marketEpoch});
const isCurrentMarket=context=>context.epoch===marketEpoch&&context.hub.key===activeMarketHubKey;
const MARKET_CACHE_TTL=300_000;
const isk=n=>Number(n).toLocaleString('en-GB',{maximumFractionDigits:0})+' ISK';
const sort=(a,b)=>a.name.localeCompare(b.name,'en',{sensitivity:'base'});
let dataset=null,results=[],valuingItems=false;
const ordersCache=new Map(),ammoCache=new Map();
let breakdownVersion=0,breakdownLoaded=-1,snapshotBuildingBreakdown=false;
const materialNameCache=new Map();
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
function updateMarketLabels(){
 const hub=marketHub();
 $('hub-preview-note').textContent='Market data: '+hub.label+' — buy orders fillable from this station.';
 $('tax-station').textContent=hub.label;
 $('tax-corporation').textContent=hub.corporation;
 $('standing-corporation').textContent=hub.corporation;
 $('tax-faction').textContent=hub.faction;
 $('standing-faction').textContent=hub.faction;
}
function activateMarketHub(key){
 if(!isMarketHub(key))throw Error('Unknown trade hub');
 activeMarketHubKey=key;
 if(typeof window.ELBSetHubTheme==='function')window.ELBSetHubTheme(key);
 updateMarketLabels();
}
function lockMarketControls(locked){
 $('go').disabled=locked;
 $('hub-theme-select').disabled=locked;
}
function removeFrozenSnapshotNotice(){
 const notice=$('snapshot-notice');if(notice)notice.remove();
}
function selectMarketHub(key){
 if(!isMarketHub(key)||$('go').disabled||$('hub-theme-select').disabled){
  activateMarketHub(activeMarketHubKey);
  return false;
 }
 if(key===activeMarketHubKey){activateMarketHub(key);return true}
 const hadResults=results.length>0;
 // Never leave another station's results displayed beneath the selected hub.
 activateMarketHub(key);
 resetMarketActivity();
 results=[];breakdownVersion++;breakdownLoaded=-1;
 $('breakdown-details').open=false;
 resetBreakdown();hideCalculationProgress();clearSnapshotAddress();removeFrozenSnapshotNotice();
 $('share-status').hidden=true;
 $('navy-standing').value='';$('standing-message').textContent='';
 if(hadResults)render();
 $('status').textContent='Market changed to '+marketHub().label+'. Review your reprocessing tax, then click Calculate.';
 updateMarketInfo();
 return true;
}
function setupMarketHubs(){
 activateMarketHub('jita');
 $('hub-theme-select').addEventListener('change',()=>selectMarketHub($('hub-theme-select').value));
}
function marketTime(date){if(!date)return 'Not yet retrieved';const d=new Date(date);if(Number.isNaN(d.getTime()))return 'Unknown';return d.toLocaleString('en-GB',{year:'numeric',month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit',timeZoneName:'short'});}
function updateMarketInfo(){
 let el=$('marketDataInfo');
 if(!el){el=document.createElement('p');el.id='marketDataInfo';el.className='hint note';el.style.cssText='line-height:1.6;margin:10px 0;white-space:pre-line';$('dataStatus').insertAdjacentElement('afterend',el)}
 const cache=marketInfo.frozen?'No live market orders requested while viewing this snapshot.':(marketInfo.requests||marketInfo.reused)?`${marketInfo.requests} market API request(s); ${marketInfo.reused} cached result(s) reused in this calculation.`:'No market orders requested yet.';
 el.textContent=`Market source: Fenris Creations (formerly CCP Games) EVE ESI — ${marketHub().regionName}, ${marketHub().stationName} — buy orders fillable from this station.\nLast market request: ${marketTime(marketInfo.lastFetched)}.\nReprocessing recipe file generated: ${marketInfo.recipeGenerated||'Unknown'}.\n${cache} Retrieval time is not the time Fenris Creations last changed prices; ESI data may be cached.`;
 if(marketInfo.frozen)el.textContent+='\nFrozen snapshot — prices have not been refreshed.';
}
updateMarketInfo();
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
// Identify ammunition using ESI type/group metadata, not a name substring.
async function isAmmo(typeId){
 if(ammoCache.has(typeId))return ammoCache.get(typeId);
 const job=(async()=>{
  const {response:typeResponse,data:type}=await fetchEsi(`https://esi.evetech.net/latest/universe/types/${typeId}/`);
  if(!typeResponse.ok)throw Error(`Cannot identify item group (${typeResponse.status})`);
  const {response:groupResponse,data:group}=await fetchEsi(`https://esi.evetech.net/latest/universe/groups/${type.group_id}/`);
  if(!groupResponse.ok)throw Error(`Cannot identify item group (${groupResponse.status})`);
  // Only charge groups with an ammunition-related group name qualify.
  return group.category_id===8 && /ammo|ammunition|missile|rocket|torpedo|bomb|hybrid charge|frequency crystal|advanced pulse laser crystal|advanced beam laser crystal|projectile|autocannon|artillery|blaster|railgun|citadel.*(cruise|torpedo)|defender/i.test(group.name||'');
 })();ammoCache.set(typeId,job);try{return await job}catch(e){ammoCache.delete(typeId);throw e}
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
  map.set(key,{name:old?.name||name,qty:(old?.qty||0)+qty});
 });return{items:[...map.values()].sort(sort),bad};
}
async function loadData(){
 try{const r=await fetch('./eve-data.json',{cache:'no-cache'});if(!r.ok)throw Error(`HTTP ${r.status}`);
  const data=await r.json();if(!data.items||Object.keys(data.items).length<1000)throw Error('Incomplete dataset');
  dataset=data.items;marketInfo.recipeGenerated=data.generated||null;updateMarketInfo();$('dataStatus').textContent=`✓ Automatic EVE material data loaded (${Object.keys(dataset).length.toLocaleString()} recipes; ${data.generated?.slice(0,10)||'date unknown'}).`;
 }catch(err){dataset=null;$('dataStatus').textContent='⚠ Automatic EVE material data not yet available. Run the GitHub Actions “Update EVE reprocessing data” workflow. Details: '+err.message}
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
// A buy order may be placed in another station/system yet still be
// executable at our selected NPC station. Each order has its own range.
// Cache route distances for the session, shared across all items/materials.
// The API supplies a shortest system-to-system route (number of gates).
const jumpDistanceCache=new Map();
async function jumpDistance(from,to){
 if(from===to)return 0;
 const key=[from,to].sort((a,b)=>a-b).join(':');
 if(jumpDistanceCache.has(key))return jumpDistanceCache.get(key);
 const job=(async()=>{
  const {response,data}=await fetchEsi(`https://esi.evetech.net/latest/route/${from}/${to}/?flag=shortest`);
  if(!response.ok)throw Error('Unable to verify buy-order range (ESI route '+response.status+')');
  if(!Array.isArray(data)||data.length<2||data[0]!==from||data[data.length-1]!==to||!data.every(Number.isSafeInteger))throw Error('Invalid ESI route; buy-order range unverified');
  return data.length-1;
 })();
 jumpDistanceCache.set(key,job);
 try{return await job}catch(e){jumpDistanceCache.delete(key);throw e}
}
async function orderReachable(o,hub){
 if(o.location_id===hub.stationId)return true;
 const range=String(o.range??'').toLowerCase();
 if(range==='station')return false;
 // All origins came from this hub's regional ESI endpoint.
 if(range==='region')return true;
 if(!Number.isSafeInteger(o.system_id)||o.system_id<=0)throw Error('Buy-order system missing; range unverified');
 if(range==='solarsystem')return o.system_id===hub.systemId;
 if(!/^(1|2|3|4|5|10|20|30|40)$/.test(range))throw Error('Unknown buy-order range; valuation unverified');
 return await jumpDistance(hub.systemId,o.system_id)<=Number(range);
}
async function eligibleOrders(data,hub){
 const candidates=data.filter(o=>o.is_buy_order===true&&o.volume_remain>0);
 const eligible=await Promise.all(candidates.map(o=>orderReachable(o,hub)));
 return candidates.filter((o,i)=>eligible[i]);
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
   all.push(...data);
   const pages=Number(response.headers.get('x-pages')||1);if(page>=pages)break;
   if(page===100)throw Error('Too many market pages; cannot verify full buy-order depth');
  }
  // Filter after fetching all pages; route checks use the same bounded ESI queue.
  return (await eligibleOrders(all,hub)).sort((a,b)=>b.price-a.price);
 })();
 entry.promise=job;ordersCache.set(key,entry);
 try{return await job}catch(e){if(ordersCache.get(key)===entry)ordersCache.delete(key);throw e}
 finally{entry.pending=false}
}
function fillValue(orders,qty){let left=qty,total=0;for(const o of orders){if(left<=0)break;const take=Math.min(left,o.volume_remain);if(take<Math.min(o.min_volume||1,o.volume_remain))continue;total+=take*o.price;left-=take}return left===0?total:null}
async function price(typeId,qty,context=marketContext()){return fillValue(await getOrders(typeId,context),qty)}
async function buyOrderStatus(typeId,qty,context=marketContext()){const orders=await getOrders(typeId,context);const available=orders.reduce((sum,o)=>sum+o.volume_remain,0);return available===0?`No ${context.hub.label} buy orders available`:`Insufficient ${context.hub.label} buy-order volume (${available.toLocaleString('en-GB')} available for ${qty.toLocaleString('en-GB')} units)`;}
function makeRow(item){
 const wrap=document.createElement('div'),d=document.createElement('div');d.className='item';
 const left=document.createElement('div');
 const name=document.createElement('button');name.textContent=item.name;name.title='Copy item name';
 name.onclick=async()=>{try{await navigator.clipboard.writeText(item.name);name.textContent='✓ Copied: '+item.name;setTimeout(()=>name.textContent=item.name,1200)}catch(e){$('status').textContent='Clipboard permission denied. Please allow clipboard access.'}};
 const label=document.createElement('span');label.className='item-label';
 const quantity=document.createElement('span');quantity.className='item-quantity';quantity.textContent='×'+item.qty.toLocaleString('en-GB');
 label.append(name,quantity);left.append(label);
 if(item.action==='REVIEW'){
  d.className='review-row';
  const reason=document.createElement('div');reason.className='review-reason';
  reason.textContent=item.reason||'Unable to establish a verified value.';
  d.append(left,reason);wrap.append(d);return wrap;
 }
 if(item.ammo&&item.action==='REPROCESS'){const detail=document.createElement('div');detail.className='hint note';detail.textContent=`Reprocess ${item.meltQty.toLocaleString('en-GB')} · Remaining ${item.remainder.toLocaleString('en-GB')} (sell)`;left.append(detail)}
 const right=document.createElement('span');right.className='number';right.textContent=item.best==null?'':isk(item.best);d.append(left,right);wrap.append(d);
 if(item.action==='NO_BUY'){const note=document.createElement('div');note.className='hint note';note.textContent=item.buyStatus||'No valid buy orders for the full quantity';wrap.append(note);if(item.meltValuationComplete&&item.meltValue!=null){const value=document.createElement('div');value.className='hint note';value.textContent=`Potential reprocessing value: ${isk(item.meltValue)} (not a verified gain over selling)`;wrap.append(value)}}
 if(item.sellOnly){const note=document.createElement('div');note.className='hint note';note.textContent=item.action==='NO_BUY'?`No reprocessing recipe available; cannot currently sell the full quantity to ${marketHub().label} buy orders.`:'No reprocessing recipe available; better to sell to buy orders';wrap.append(note)}
 if(item.reason||item.action==='REVIEW'){const note=document.createElement('div');note.className='hint bad';note.textContent=item.reason||'A reliable market or reprocessing value could not be established.';wrap.append(note)}
 if(item.action==='SELL' && !item.sellOnly){
  const note=document.createElement('div');note.className='hint note';
  if(item.meltValuationComplete===true && item.meltValue!=null && item.leftoverValue!=null && item.sell!=null){
   note.textContent=`Sell all: ${isk(item.sell)} · Melt: ${isk(item.meltValue)}`;
  }else{
   note.textContent=`Sell all: ${isk(item.sell)} · Melt: unavailable (comparison could not be verified)`;
  }
  wrap.append(note);
 }
 if(item.action==='REPROCESS'){
  const note=document.createElement('div');note.className='hint note';
  note.textContent=item.sell==null?`Sell: unavailable (insufficient ${marketHub().label} buy-order volume) · Melt: ${isk(item.meltValue)}`:`Sell all: ${isk(item.sell)} · Melt: ${isk(item.meltValue)} · Extra: ${isk(item.rep-item.sell)}`;
  wrap.append(note);
 }return wrap;
}
function render(){
 const query=$('search').value.trim().toLocaleLowerCase();
 for(const [id,action] of [['sell','SELL'],['rep','REPROCESS'],['nobuy','NO_BUY']]){
  const all=results.filter(x=>x.action===action).sort(sort),list=all.filter(x=>x.name.toLocaleLowerCase().includes(query)),el=$(id);el.replaceChildren();
  if(!list.length)el.textContent=all.length?'No matching items':'No items';else list.forEach(x=>el.append(makeRow(x)));
  const countId=action==='SELL'?'sellcount':action==='REPROCESS'?'repcount':'nobuycount';
  $(countId).textContent=`(${all.length}${query?' · '+list.length+' shown':''})`;
 }
 const valued=results.filter(x=>x.action==='SELL'||x.action==='REPROCESS');
 const comparable=valued.filter(x=>x.sell!=null);
 const total=comparable.reduce((s,x)=>s+x.sell,0); // All-sold scenario: direct selected-station buy-order proceeds, never recommended melt values.
 const extra=comparable.reduce((s,x)=>s+x.best-x.sell,0);
 const leftoverTotal=valued.filter(x=>x.action==='REPROCESS').reduce((s,x)=>s+(x.leftoverValue||0),0);
 const sellTotal=valued.filter(x=>x.action==='SELL').reduce((s,x)=>s+x.best,0)+leftoverTotal;
 const meltTotal=valued.filter(x=>x.action==='REPROCESS').reduce((s,x)=>s+x.meltValue,0);
 const recommendedTotal=sellTotal+meltTotal;
 // Compare verified extra ISK with the same items' direct-sale baseline.
 // Missing/insufficient buy orders cannot establish a percentage gain.
 const gainPercent=total>0&&Number.isFinite(extra/total*100)?extra/total*100:null;
 const meltVerified=results.filter(x=>x.meltValue!=null && x.meltValuationComplete===true);
 const sellOnlyCount=results.filter(x=>x.sellOnly).length;
 const meltMissing=results.filter(x=>!x.sellOnly && (x.meltValue==null || x.meltValuationComplete!==true));
 const allMeltKnown=results.length>0 && meltMissing.length===0;
 const allMeltTotal=meltVerified.reduce((s,x)=>s+x.meltValue,0);
 const reviewCount=results.filter(x=>x.action==='REVIEW').length;
 const noBuyCount=results.filter(x=>x.action==='NO_BUY').length;
  $('noBuyPanel').hidden=noBuyCount===0;
 const reviewWasOpen=$('review-details')?.open===true;
 const summary=$('summary');summary.replaceChildren();
 const cards=[
  {role:'sell-return',label:'ISK made from selling (incl. leftovers)',value:isk(sellTotal),icon:'sell-icon.png'},
  {role:'melt-return',label:'ISK made from melting',value:isk(meltTotal),icon:'reprocess-icon.png'},
  {role:'all-melt',label:allMeltKnown?(sellOnlyCount?'Total ISK if all meltable items were melted':'Total ISK if everything was melted'):'Verified partial all-melt ISK',value:meltVerified.length?isk(allMeltTotal):'Unavailable',icon:'reprocess-icon.png'},
  {role:'all-sold',label:'Total potential ISK if everything was sold',value:isk(total),icon:'sell-icon.png'},
  {role:'gain-return',label:'Extra ISK made using Every Little Bit',value:isk(extra),kind:'gain'},
  {role:'recommended-total',label:'Combined selling and reprocessing returns'+(valued.length<results.length?' (valued items only)':''),value:valued.length?isk(recommendedTotal):'Unavailable',kind:'recommended-total'}
 ];
 const stack=document.createElement('div');stack.className='summary-stack';
 const cardByRole={};
 for(const {role,label,value,kind,icon} of cards){
  const card=document.createElement('div');card.className='summary-card '+role;
  const title=document.createElement('div');title.className='summary-label'+(icon?' with-icon':'');
  if(icon){const img=document.createElement('img');img.src=icon;img.alt='';img.setAttribute('aria-hidden','true');title.append(img)}
  const headingText=kind==='recommended-total'?'TOTAL RECOMMENDED RETURN':kind==='gain'?'EXTRA POTENTIAL ISK':label==='ISK made from selling (incl. leftovers)'?'Better to SELL':label==='ISK made from melting'?'Better to REPROCESS':null;
  if(headingText){
   const heading=document.createElement('span');heading.className='summary-card-heading '+(kind==='recommended-total'?'recommended-total-heading':kind==='gain'?'bonus-heading':label.includes('selling')?'sell-heading':'reprocess-heading');heading.textContent=headingText;title.append(heading);
   const subtitle=document.createElement('span');subtitle.className='summary-card-subtitle';subtitle.textContent=label;title.append(subtitle);
  }else{const titleText=document.createElement('span');titleText.textContent=label;title.append(titleText);}
  const amount=document.createElement('div');amount.className='summary-value'+(kind?' '+kind:'');amount.textContent=value;
  card.append(title,amount);
  if(kind==='gain'){
   const percent=document.createElement('div');percent.className='summary-gain-percent';
   percent.textContent=gainPercent===null?'Percentage unavailable — no verified sell value':(gainPercent>0?'+':'')+gainPercent.toLocaleString('en-GB',{minimumFractionDigits:2,maximumFractionDigits:2})+'% compared to selling '+(comparable.length===results.length?'everything':'items with verified buy prices');
   card.append(percent);
  }
  cardByRole[role]=card;
 }
 // Use actual full-width blocks and independent two-card rows; the order
 // does not rely on CSS grid placement or a later mutation observer.
 function heading(kind,text,logo=false){
  const el=document.createElement('div');el.className='summary-heading '+kind;
  if(logo){const img=document.createElement('img');img.src='every-little-bit-logo.png';img.alt='';img.setAttribute('aria-hidden','true');el.append(img)}
  const span=document.createElement('span');span.textContent=text;el.append(span);return el;
 }
 function pair(first,second){
  const row=document.createElement('div');row.className='summary-grid summary-pair';
  row.append(cardByRole[first],cardByRole[second]);return row;
 }
 stack.append(heading('recommended',"Every Little Bit's Recommendation",true),cardByRole['recommended-total'],pair('sell-return','melt-return'),cardByRole['gain-return'],heading('alternatives','Alternative Scenarios'),pair('all-sold','all-melt'));
 summary.append(stack);
 const meltNote=document.createElement('p');meltNote.className='hint note';
 meltNote.textContent=allMeltKnown?`All-melt total includes verified recoverable materials. ${sellOnlyCount?sellOnlyCount+' item(s) have no recipe in the current data and are treated as sell-only; their sell value is excluded from the all-melt total. ':''}Items below their minimum reprocessing batch contribute zero; leftovers are excluded.`:`Full all-melt total unavailable: ${meltMissing.length} of ${results.length} item(s) lack verified melt values. ${meltVerified.length?'The figure above is a verified partial total, NOT the value of melting everything.':'No verified melting values are available.'} Missing: ${meltMissing.slice(0,8).map(x=>x.name).join(', ')}${meltMissing.length>8?', …':''}. Leftover units are excluded.`;
 summary.append(meltNote);
 if(noBuyCount){const note=document.createElement('p');note.className='hint note';note.textContent=`${noBuyCount} item(s) lack sufficient ${marketHub().label} buy orders and are excluded from verified selling comparisons and total potential ISK. Any displayed melt values are informational only.`;summary.append(note)}
 if(reviewCount){
  const warning=document.createElement('details');warning.id='review-details';warning.className='summary-review-warning';warning.open=reviewWasOpen;
  const toggle=document.createElement('summary');toggle.className='review-toggle';
  const title=document.createElement('span');title.textContent=`⚠ ${reviewCount} item(s) could not be valued and are excluded from the totals.`;
  const arrow=document.createElement('span');arrow.className='breakdown-chevron';arrow.setAttribute('aria-hidden','true');toggle.append(title,arrow);
  const list=document.createElement('div');list.id='review';list.className='result-list review-list';
  const matching=results.filter(x=>x.action==='REVIEW'&&x.name.toLocaleLowerCase().includes(query)).sort(sort);
  if(!matching.length){const note=document.createElement('p');note.className='hint note';note.textContent='No matching items';list.append(note)}
  else matching.forEach(item=>list.append(makeRow(item)));
  if(query){const count=document.createElement('p');count.className='hint note';count.textContent=`${matching.length} of ${reviewCount} shown`;list.append(count)}
  warning.append(toggle,list);summary.append(warning);
 }
 $('export').disabled=!results.length;$('copysell').disabled=!results.some(x=>x.action==='SELL');$('copyrep').disabled=!results.some(x=>x.action==='REPROCESS');
}
// Lightweight, accessible calculation progress indicator. No pricing logic is changed.
function ensureCalculationProgress(){
 let panel=$('elb-progress');if(panel)return panel;
 const style=document.createElement('style');style.textContent=`
 #elb-progress{margin:12px 0;padding:15px 17px;border:1px solid #287EB7;border-radius:12px;background:#1B2635;color:#F2F3F4}
 #elb-progress[hidden]{display:none!important}
 #elb-progress .elb-progress-title{font-weight:700;color:#32C9E6;margin-bottom:6px}
 #elb-progress .elb-progress-description{font-size:.92em;line-height:1.5;color:#D1D6DD;margin-bottom:12px}
 #elb-progress .elb-progress-track{height:11px;border-radius:99px;background:#3C5065;overflow:hidden}
 #elb-progress .elb-progress-fill{height:100%;width:0%;background:linear-gradient(90deg,#176BBC,#32C9E6);border-radius:99px;transition:width .2s ease}
 #elb-progress .elb-progress-count{margin-top:8px;text-align:right;font-variant-numeric:tabular-nums;font-size:.86em;color:#D1D6DD}
 #elb-nobuy-toggle{display:flex;align-items:center;justify-content:space-between;gap:12px;width:100%;padding:0;border:0;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer}
 #noBuyPanel h2{font-size:1.25rem;line-height:1.35}
 #elb-nobuy-toggle .elb-chevron{display:inline-block;width:9px;height:9px;flex:none;margin-right:4px;border-right:2px solid currentColor;border-bottom:2px solid currentColor;transform:rotate(45deg);transition:transform .15s ease}
 #elb-nobuy-toggle[aria-expanded=true] .elb-chevron{transform:rotate(225deg)}
 #elb-nobuy-toggle:focus-visible{outline:2px solid #FFAB68;outline-offset:5px;border-radius:4px}
 `;document.head.append(style);
 panel=document.createElement('div');panel.id='elb-progress';panel.hidden=true;panel.setAttribute('role','group');panel.setAttribute('aria-label','Calculation progress');
 panel.innerHTML='<div class="elb-progress-title">Calculating your loot’s value…</div><div class="elb-progress-description">Larger inventories may take a little longer to process. Every Little Bit is checking buy orders fillable at the selected station and reprocessing values to help you get the most ISK from your loot.</div><div class="elb-progress-track" role="progressbar" aria-label="Items checked" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><div class="elb-progress-fill"></div></div><div class="elb-progress-count">0 / 0 items checked</div>';
 $('status').insertAdjacentElement('beforebegin',panel);return panel;
}
function setCalculationProgress(done,total){
 const panel=ensureCalculationProgress();panel.hidden=false;
 panel.querySelector('.elb-progress-description').textContent='Larger inventories may take a little longer to process. Every Little Bit is checking '+marketHub().label+' buy orders and reprocessing values.';
 const percent=total?Math.floor(100*done/total):0;
 panel.querySelector('.elb-progress-fill').style.width=percent+'%';
 const track=panel.querySelector('[role="progressbar"]');track.setAttribute('aria-valuenow',String(percent));
 panel.querySelector('.elb-progress-count').textContent=`${done.toLocaleString('en-GB')} / ${total.toLocaleString('en-GB')} items checked`;
}
function hideCalculationProgress(){const panel=$('elb-progress');if(panel)panel.hidden=true;}
function ensureNoBuyToggle(){
 const panel=$('noBuyPanel');if(!panel||panel.querySelector('#elb-nobuy-toggle'))return;
 const heading=panel.querySelector('h2');if(!heading)return;
 const content=document.createElement('div');content.id='elb-nobuy-content';
 while(heading.nextSibling)content.append(heading.nextSibling);
 panel.append(content);
 const button=document.createElement('button');button.type='button';button.id='elb-nobuy-toggle';button.setAttribute('aria-expanded','false');button.setAttribute('aria-controls',content.id);
 while(heading.firstChild)button.append(heading.firstChild);
 const chevron=document.createElement('span');chevron.className='elb-chevron';chevron.textContent='';chevron.setAttribute('aria-hidden','true');button.append(chevron);
 heading.append(button);content.hidden=true;
 button.addEventListener('click',()=>{const open=button.getAttribute('aria-expanded')!=='true';button.setAttribute('aria-expanded',String(open));content.hidden=!open;});
}
ensureNoBuyToggle();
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
     const units=Math.floor(amount*(meltQty/portion)*y*(1-t));if(units===0)continue;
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
async function calculate(){
 const btn=$('go');if(btn.disabled)return;lockMarketControls(true);hideCalculationProgress();clearSnapshotAddress();removeFrozenSnapshotNotice();$('share-status').hidden=true;results=[];if($('review-details'))$('review-details').open=false;breakdownVersion++;breakdownLoaded=-1;resetBreakdown();resetMarketActivity();const context=marketContext();updateMarketInfo();
 try{
  const{items,bad}=parseInventory($('inventory').value);if(!items.length)throw Error('Paste valid EVE item rows first.');
  const y=Number($('yield').value)/100,t=Number($('tax').value)/100;
  if(!Number.isFinite(y)||!Number.isFinite(t)||y<0||y>1||t<0||t>1)throw Error('Yield and tax must be 0–100%.');
  setCalculationProgress(0,items.length);
  if(!dataset){results=items.map(x=>({...x,action:'REVIEW',reason:'Automatic reprocessing dataset missing; no reliable recommendation possible.'}));render();$('status').textContent='Item import succeeded, but the EVE material dataset is not loaded.';return}
  valuingItems=true;
  const completed=new Array(items.length);
  let next=0,done=0,lastRender=0;
  $('status').textContent=`Checking 0/${items.length} items…`;
  async function checkItems(){
   while(next<items.length){
    const i=next++,item=items[i];
    try{completed[i]=await evaluateItem(item,y,t,context)}
    catch(e){completed[i]={...item,action:'REVIEW',reason:'Item valuation failed: '+e.message}}
    done++;
    // Reflect actual completions, not the number of started jobs.
    setCalculationProgress(done,items.length);
    $('status').textContent=`Checked ${done}/${items.length}: ${item.name}`;
    // Preserve original alphabetical input order even if requests finish out of order.
    results=completed.filter(Boolean);
    const now=Date.now();
    if(done===items.length||(done%8===0&&now-lastRender>=200)){
     render();lastRender=now;
    }
   }
  }
  const workers=await Promise.allSettled(Array.from({length:Math.min(ITEM_CONCURRENCY,items.length)},()=>checkItems()));
  const workerFailure=workers.find(worker=>worker.status==='rejected');
  if(workerFailure)throw workerFailure.reason;
  valuingItems=false;
  updateMarketInfo();
  $('status').textContent=`Finished: ${results.filter(x=>x.action==='SELL'||x.action==='REPROCESS').length} valued, ${results.filter(x=>x.action==='NO_BUY').length} without sufficient buy orders, ${results.filter(x=>x.action==='REVIEW').length} need review at ${context.hub.label}.${bad.length?' Invalid inventory lines: '+bad.join(', '):''}`;
   trackCompletedCalculation();
  await createShareSnapshot({automatic:true});
 }catch(e){$('status').textContent='Unable to calculate: '+e.message;render()}finally{valuingItems=false;lockMarketControls(false);hideCalculationProgress();updateMarketInfo()}
}

// The expandable material table is informational and never changes recommendations.
function resetBreakdown(){
 const body=$('breakdown-body');if(body)body.replaceChildren();
 const status=$('breakdown-status');if(status)status.textContent='Expand to view the combined materials from recommended REPROCESS items.';
}
async function materialName(typeId){
 if(materialNameCache.has(typeId))return materialNameCache.get(typeId);
 const job=(async()=>{
  const {response,data}=await fetchEsi(`https://esi.evetech.net/latest/universe/types/${typeId}/`);
  if(!response.ok)throw Error(`ESI name lookup ${response.status}`);return data.name||`Material type ${typeId}`;
 })();materialNameCache.set(typeId,job);
 try{return await job}catch(e){materialNameCache.delete(typeId);return `Material type ${typeId}`}
}
async function showBreakdown(){
 if(valuingItems){$('breakdown-status').textContent='The material breakdown will be available when the calculation finishes.';return}
 const version=breakdownVersion,context=marketContext();
 if(breakdownLoaded===version)return;
 const body=$('breakdown-body'),status=$('breakdown-status');
 body.replaceChildren();status.textContent='Loading recovered materials and '+context.hub.label+' buy-order values…';
 const materials=new Map();
 for(const item of results.filter(x=>x.action==='REPROCESS')){
  for(const m of item.recoveredMaterials||[]){materials.set(m.id,(materials.get(m.id)||0)+m.qty)}
 }
 if(!materials.size){status.textContent='No items are currently recommended for REPROCESS.';breakdownLoaded=version;return}
 const entries=[];
 for(const [id,qty] of materials){
  try{
   const [name,value]=await Promise.all([materialName(id),price(id,qty,context)]);
   if(version!==breakdownVersion||!$('breakdown-details').open)return;
   entries.push({name,qty,value,reason:value===null?`Insufficient ${context.hub.label} buy-order volume`:null});
  }catch(e){
   if(version!==breakdownVersion||!$('breakdown-details').open)return;
   entries.push({name:await materialName(id),qty,value:null,reason:'Market lookup failed: '+e.message});
  }
 }
 if(version!==breakdownVersion||!$('breakdown-details').open)return;
 entries.sort((a,b)=>a.name.localeCompare(b.name,'en',{sensitivity:'base'}));
 if(version!==breakdownVersion||!$('breakdown-details').open)return;
 const table=document.createElement('table');table.className='breakdown-table';
 const head=document.createElement('thead'),header=document.createElement('tr');
 for(const title of ['Material','Quantity',context.hub.label+' buy value']){const th=document.createElement('th');th.textContent=title;header.append(th)}
 head.append(header);table.append(head);
 const tbody=document.createElement('tbody');
 for(const entry of entries){
  const tr=document.createElement('tr');
  for(const value of [entry.name,entry.qty.toLocaleString('en-GB'),entry.value===null?'Unavailable':isk(entry.value)]){
   const td=document.createElement('td');td.textContent=value;tr.append(td)
  }
  if(entry.reason){tr.title=entry.reason;tr.className='breakdown-unavailable'}
  tbody.append(tr);
 }
 table.append(tbody);
 const missing=entries.filter(x=>x.value===null).length;
 const sum=entries.reduce((total,x)=>total+(x.value||0),0);
 const total=document.createElement('div');total.className='breakdown-total';
 total.textContent=(missing?'Verified partial material value: ':'Total material buy-order value: ')+isk(sum);

 const note=document.createElement('p');note.className='hint note';
 note.textContent=`Combined quantities are valued against ${context.hub.label} buy-order depth. This informational total can differ from the Summary, which values items individually. Leftover unreprocessed units are excluded.`;
 body.replaceChildren(table,total,note);
 status.textContent=missing?`${entries.length} material types · ${missing} unavailable; total is partial.`:`${entries.length} material types · all combined quantities valued.`;
 breakdownLoaded=version;
}
$('breakdown-details').addEventListener('toggle',()=>{
 if($('breakdown-details').open&&!snapshotBuildingBreakdown)showBreakdown();
});

function copyList(action){const list=results.filter(x=>x.action===action).sort(sort).map(x=>`${x.name}\t${action==='REPROCESS'?(x.meltQty??x.qty):x.qty}`).join('\n');navigator.clipboard.writeText(list).then(()=>$('status').textContent=`${action} list copied.`).catch(()=>$('status').textContent='Clipboard permission denied.')}
$('start-fresh').addEventListener('click',()=>{
  trackUsage('start_fresh');
 $('inventory').value='';$('yield').value='55';$('tax').value='0';
 // Navigate to the clean page without the frozen snapshot ID or legacy fragment.
 location.replace(location.origin+location.pathname);
});
// These optional guides set the existing percentages; they do not alter valuation or make API requests.
function standingTaxRate(standing){
 return Math.max(0,5-0.75*standing);
}
function setupReprocessingGuides(){
 const level=$('scrapmetal-level'),standing=$('navy-standing'),message=$('standing-message');
 if(!level||!standing||!message)return;
 level.addEventListener('change',()=>{
  if($('go').disabled){level.value='';return}
  if(level.value!=='')$('yield').value=String(50+Number(level.value));
 });
 $('yield').addEventListener('input',()=>{level.value=''});
 $('apply-standing').addEventListener('click',()=>{
  if($('go').disabled){message.textContent='Please wait for the calculation to finish.';return}
  const raw=standing.value.trim(),value=Number(raw);
  if(!raw||!Number.isFinite(value)||value< -10||value>10){message.textContent='Enter an effective standing between −10 and 10.';return}
  const rate=Number(standingTaxRate(value).toFixed(6));
  $('tax').value=String(rate);
  message.textContent='Tax rate set to '+rate+'%.';
 });
 $('tax').addEventListener('input',()=>{message.textContent='';standing.value=''});
}
setupReprocessingGuides();
setupMarketHubs();
$('go').addEventListener('click',calculate);$('search').addEventListener('input',render);
$('copysell').addEventListener('click',()=>copyList('SELL'));$('copyrep').addEventListener('click',()=>copyList('REPROCESS'));
$('export').addEventListener('click',()=>{
 const q=s=>'"'+String(s??'').replaceAll('"','""')+'"';const lines=['Item,Quantity,Action,Sell ISK,Reprocess + Leftovers ISK,Best ISK,Reprocess Quantity,Remaining Quantity,Reason,Market Station'];
 for(const r of [...results].sort(sort))lines.push([q(r.name),r.qty,r.action,r.sell??'',r.rep??'',r.best??'',r.meltQty??'',r.remainder??'',q(r.reason||r.buyStatus),q(marketHub().stationName)].join(','));
 const url=URL.createObjectURL(new Blob([lines.join('\r\n')],{type:'text/csv'})),a=document.createElement('a');a.href=url;a.download='eve-sell-reprocess-'+activeMarketHubKey+'.csv';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  trackUsage('csv_export');
});loadData();


// Short frozen snapshots are stored in Cloudflare KV by the public Worker.
// Legacy self-contained snapshot URLs remain readable for older shared links.
// Remove incoming marketing/tracking parameters from the visible address bar.
// Preserve functional snapshot IDs, other query parameters and legacy snapshot fragments.
(function cleanTrackingParameters(){
 try{
  const url=new URL(location.href);
  let changed=false;
  for(const key of [...url.searchParams.keys()]){
   if(/^utm_/i.test(key)||/^(fbclid|gclid|dclid|gbraid|wbraid|msclkid|mc_cid|mc_eid)$/i.test(key)){
    url.searchParams.delete(key);changed=true;
   }
  }
  if(changed)history.replaceState(history.state,'',url.pathname+url.search+url.hash);
 }catch(e){/* URL cleanup should never interfere with the calculator. */}
})();
const SNAPSHOT_API='https://dry-lake-db71every-little-bit-snapshots.armarlio2nd.workers.dev';
const snapshotPrefix='elb-snapshot-v1=';
// Anonymous private usage analytics: only event names and rounded ISK totals.
// Values are sent in millions of ISK, not as exact ISK amounts.
function trackUsage(type, fields={}){
 try{
  const payload=JSON.stringify({type,...fields});
  fetch(SNAPSHOT_API+'/analytics',{
   method:'POST',headers:{'Content-Type':'application/json'},
   body:payload,keepalive:true
  }).catch(()=>{}); // Analytics failures must never affect the calculator.
 }catch(e){/* Optional telemetry only. */}
}
function roundedIskMillions(value){
 return Number.isFinite(value)&&value>=0?Math.round(value/1_000_000):0;
}
function trackCompletedCalculation(){
 if(!results.length)return;
 const valued=results.filter(x=>x.action==='SELL'||x.action==='REPROCESS');
 const comparable=valued.filter(x=>Number.isFinite(x.sell)&&Number.isFinite(x.best));
 const sell=comparable.reduce((sum,x)=>sum+x.sell,0);
 const recommended=comparable.reduce((sum,x)=>sum+x.best,0);
 const extra=Math.max(0,recommended-sell);
 const sellComponent=valued.filter(x=>x.action==='SELL').reduce((sum,x)=>sum+(Number.isFinite(x.best)?x.best:0),0)
  +valued.filter(x=>x.action==='REPROCESS').reduce((sum,x)=>sum+(Number.isFinite(x.leftoverValue)?x.leftoverValue:0),0);
 const meltComponent=valued.filter(x=>x.action==='REPROCESS').reduce((sum,x)=>sum+(Number.isFinite(x.meltValue)?x.meltValue:0),0);
 trackUsage('calculation_completed',{
  sell_isk_m:roundedIskMillions(sell),
  recommended_isk_m:roundedIskMillions(recommended),
  extra_isk_m:roundedIskMillions(extra),
  sell_component_isk_m:roundedIskMillions(sellComponent),
  melt_component_isk_m:roundedIskMillions(meltComponent),
  item_count:results.length,
  valued_count:comparable.length,
  unavailable_count:results.length-comparable.length
 });
}

function base64urlToBytes(value){
 const raw=atob(value.replace(/-/g,'+').replace(/_/g,'/')+'='.repeat((4-value.length%4)%4));
 return Uint8Array.from(raw,c=>c.charCodeAt(0));
}
async function decodeSnapshot(payload){
 const bytes=base64urlToBytes(payload.slice(1));let decoded=bytes;
 if(payload[0]==='g'){
  if(typeof DecompressionStream==='undefined')throw Error('This browser cannot decompress older snapshot links.');
  decoded=new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
 }else if(payload[0]!=='p')throw Error('Unknown snapshot encoding');
 return JSON.parse(new TextDecoder().decode(decoded));
}
async function snapshotResponseError(response){
 let message=`HTTP ${response.status}`;
 try{const data=await response.json();if(data.error)message=data.error;}catch(e){}
 if(response.status===413)message+=' — this inventory exceeds the snapshot storage limit configured in Cloudflare.';
 return new Error(message);
}
function snapshotMessage(message){const el=$('share-status');el.hidden=false;el.textContent=message;}
function snapshotNotice(when){
 let el=$('snapshot-notice');if(!el){el=document.createElement('div');el.id='snapshot-notice';el.className='snapshot-notice';
 const inventory=$('inventory').closest('.panel');inventory.parentNode.insertBefore(el,inventory);}
 el.textContent=`FROZEN RESULTS SNAPSHOT · ${marketHub().label} · Created ${new Date(when).toLocaleString('en-GB')}. Prices and recommendations are saved from the original calculation; they are not refreshed. Saved values may predate the buy-order range correction. Click Calculate before selling or reprocessing.`;
}
function clearSnapshotAddress(){
 const url=new URL(location.href);
 if(url.searchParams.has('s')||url.hash.startsWith('#'+snapshotPrefix)){
  url.searchParams.delete('s');if(url.hash.startsWith('#'+snapshotPrefix))url.hash='';
  history.replaceState(history.state,'',url.pathname+url.search+url.hash);
 }
 const input=$('snapshot-link');if(input)input.remove();
}
async function createShareSnapshot({automatic=false}={}){
 if(!results.length){snapshotMessage('Run a calculation before sharing a results snapshot.');return}
 snapshotMessage(automatic?'Calculation finished. Creating shareable address…':'Saving frozen snapshot to Cloudflare…');
 try{
  const details=$('breakdown-details');const wasOpen=details.open;snapshotBuildingBreakdown=true;details.open=true;
  try{await showBreakdown()}finally{if(automatic)details.open=wasOpen;snapshotBuildingBreakdown=false}
  if(breakdownLoaded!==breakdownVersion)throw Error('The material breakdown could not finish loading. Please try again.');
  const data={v:1,marketHub:activeMarketHubKey,created:new Date().toISOString(),inventory:$('inventory').value,
   yield:$('yield').value,tax:$('tax').value,results,
   status:$('status').textContent,breakdownStatus:$('breakdown-status').textContent,
   breakdownHTML:$('breakdown-body').innerHTML,
   recipeGenerated:marketInfo.recipeGenerated,marketFetched:marketInfo.lastFetched};
  const response=await fetch(SNAPSHOT_API+'/snapshots',{
   method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)
  });
  if(!response.ok)throw await snapshotResponseError(response);
  const saved=await response.json();
  if(!/^[a-f0-9]{24}$/.test(saved.id||''))throw Error('Snapshot service returned an invalid ID.');
  const url=new URL(location.pathname,location.origin);url.searchParams.set('s',saved.id);
  const link=url.href;
  history.replaceState(history.state,'',url.pathname+url.search);
  if(automatic){snapshotMessage('Shareable snapshot link added to the address bar! Copy the browser address to share these frozen results. Expires in 7 days.')}
  else try{await navigator.clipboard.writeText(link);
   snapshotMessage('Short frozen snapshot link copied! It expires in 7 days. Anyone with the link can see the inventory and saved results.');
  }catch(e){snapshotMessage('Snapshot saved! Copy the link from your browser address bar.');}
 }catch(e){snapshotMessage((automatic?'Calculation completed, but automatic sharing failed: ':'Unable to save snapshot: ')+e.message)}
}
function applyShareSnapshot(data){
 hideCalculationProgress();
 if(data.v!==1||!Array.isArray(data.results)||typeof data.inventory!=='string'||!data.created)throw Error('Invalid snapshot format');
  // Every older snapshot was valued at Jita; only absent hub metadata falls back to Jita.
  const savedHub=data.marketHub===undefined?'jita':data.marketHub;
  if(!isMarketHub(savedHub))throw Error('Unknown trade hub in snapshot');
  activateMarketHub(savedHub);resetMarketActivity();
  marketInfo.frozen=true;marketInfo.lastFetched=data.marketFetched||null;
  $('navy-standing').value='';$('standing-message').textContent='';updateMarketInfo();
  $('inventory').value=data.inventory;$('yield').value=data.yield;$('tax').value=data.tax;
  results=data.results;render();
  const savedStatus=data.status||'Frozen calculation restored.';
  $('status').textContent=savedStatus.replace(/^Finished: \d+ valued,/, 'Finished: '+results.filter(x=>x.action==='SELL'||x.action==='REPROCESS').length+' valued,');
  breakdownVersion++;breakdownLoaded=breakdownVersion;
  // The HTML originates from our own generated table; sanitize by reconstructing text-only table nodes.
  const source=new DOMParser().parseFromString(data.breakdownHTML||'','text/html');
  const target=$('breakdown-body');target.replaceChildren();
  const table=source.querySelector('table');
  if(table){const clean=document.createElement('table');clean.className='breakdown-table';
   for(const row of table.querySelectorAll('tr')){const tr=document.createElement('tr');
    for(const cell of row.children){if(!['TD','TH'].includes(cell.tagName))continue;
     const td=document.createElement(cell.tagName.toLowerCase());td.textContent=cell.textContent;tr.append(td)}
    clean.append(tr)}target.append(clean)}
  const restoredExtras=new Set();
  for(const node of source.body.children){if(node.matches('.breakdown-total,.hint.note')){
   const kind=node.matches('.breakdown-total')?'total':'note';
   if(restoredExtras.has(kind))continue;restoredExtras.add(kind);
   const div=document.createElement(node.tagName.toLowerCase());div.className=node.className;div.textContent=node.textContent;target.append(div)}}
  $('breakdown-status').textContent=data.breakdownStatus||'Saved breakdown';
  $('breakdown-details').open=false;
  snapshotNotice(data.created);
  snapshotMessage('Viewing a frozen snapshot. The figures will not change until you click Calculate.');
 }
async function restoreShareSnapshot(){
 const id=new URL(location.href).searchParams.get('s');
 const fragment=location.hash.slice(1);
 if(!id&&!fragment.startsWith(snapshotPrefix)){lockMarketControls(false);return}
 lockMarketControls(true);
 snapshotMessage('Loading frozen snapshot…');
 try{
  let data;
  if(id){
   if(!/^[a-f0-9]{24}$/.test(id))throw Error('Invalid snapshot ID');
   const response=await fetch(SNAPSHOT_API+'/snapshots/'+id);
   if(!response.ok)throw await snapshotResponseError(response);
   data=await response.json();
  }else data=await decodeSnapshot(fragment.slice(snapshotPrefix.length));
  applyShareSnapshot(data);
 }catch(e){snapshotMessage('This snapshot link could not be opened: '+e.message)}finally{lockMarketControls(false)}
}
restoreShareSnapshot();




// Optional screenshot-based bug reports. The Cloudflare /bugs endpoint must be deployed separately.
(function initBugReporter(){
 const open=$('bug-open'),dialog=$('bug-dialog'),form=$('bug-form');
 if(!open||!dialog||!form)return;
 const preview=$('bug-preview'),captureStatus=$('bug-capture-status'),status=$('bug-status');
 let screenshot=null,previewUrl=null,capturing=false;
 function setPreview(file){
  screenshot=file;
  if(previewUrl)URL.revokeObjectURL(previewUrl);
  previewUrl=file?URL.createObjectURL(file):null;
  if(file){preview.src=previewUrl;preview.hidden=false;}else{preview.removeAttribute('src');preview.hidden=true;}
 }
 function message(text){status.hidden=false;status.textContent=text;}
 function loadCaptureLibrary(){
  if(window.html2canvas)return Promise.resolve(window.html2canvas);
  return new Promise((resolve,reject)=>{
   const script=document.createElement('script');
   script.src='https://cdn.jsdelivr.net/npm/html2canvas@1.4.1/dist/html2canvas.min.js';
   script.onload=()=>window.html2canvas?resolve(window.html2canvas):reject(Error('Screenshot library unavailable'));
   script.onerror=()=>reject(Error('Screenshot library could not load'));
   document.head.append(script);
  });
 }
 async function capturePage(){
  if(capturing)return;
  capturing=true;$('bug-capture').disabled=true;
  captureStatus.textContent='Capturing page…';
  try{
   const html2canvas=await loadCaptureLibrary();
   // Temporarily hide the modal to capture the actual page rather than the report form.
   dialog.close();
   try{
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    const canvas=await html2canvas(document.body,{
     backgroundColor:'#0C1118',useCORS:true,scale:Math.min(1.25,window.devicePixelRatio||1),
     windowWidth:document.documentElement.scrollWidth,windowHeight:document.documentElement.scrollHeight,scrollY:0,logging:false,
     onclone:clonedDocument=>{
      // html2canvas can paint the contents of native closed <details> controls.
      // Remove those contents only from its private capture document; keep each title.
      clonedDocument.querySelectorAll('details:not([open])').forEach(details=>{
       const summary=Array.from(details.children).find(child=>child.tagName==='SUMMARY');
       Array.from(details.childNodes).forEach(child=>{if(child!==summary)child.remove();});
      });
     }
    });
    const blob=await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',.78));
    if(!blob)throw Error('Could not encode screenshot');
    if(blob.size>3_000_000)throw Error('Screenshot is over 3 MB; please attach a smaller image instead');
    setPreview(new File([blob],'every-little-bit-bug.jpg',{type:'image/jpeg'}));
    $('bug-screenshot').checked=true;
    captureStatus.textContent='Screenshot ready. Review the preview before sending.';
   }finally{dialog.showModal();}
  }catch(e){captureStatus.textContent='Automatic screenshot unavailable: '+e.message+'. You can attach one manually or send without a screenshot.';}
  finally{capturing=false;$('bug-capture').disabled=false;}
 }
 open.addEventListener('click',()=>{status.hidden=true;dialog.showModal();if($('bug-screenshot').checked&&!screenshot)capturePage();});
 $('bug-close').addEventListener('click',()=>dialog.close());
 $('bug-capture').addEventListener('click',capturePage);
 $('bug-screenshot').addEventListener('change',e=>{if(e.target.checked&&!screenshot)capturePage();});
 $('bug-upload').addEventListener('change',()=>{
  const file=$('bug-upload').files[0];if(!file)return;
  if(!['image/png','image/jpeg','image/webp'].includes(file.type)||file.size>3_000_000){captureStatus.textContent='Please choose a PNG, JPEG or WebP image under 3 MB.';return;}
  setPreview(file);$('bug-screenshot').checked=true;captureStatus.textContent='Attached screenshot ready for review.';
 });
 form.addEventListener('submit',async event=>{
  event.preventDefault();
  const description=$('bug-description').value.trim();
  if(description.length<10){message('Please describe the problem in at least 10 characters.');return;}
  if(!$('bug-consent').checked){message('Please confirm you have reviewed what will be sent.');return;}
  const button=$('bug-send');button.disabled=true;message('Sending bug report…');
  try{
   const data=new FormData();data.set('description',description);
   data.set('page',location.origin+location.pathname+location.search);
   data.set('browser',navigator.userAgent.slice(0,350));
   if($('bug-screenshot').checked&&screenshot)data.set('screenshot',screenshot,screenshot.name);
   const response=await fetch(SNAPSHOT_API+'/bugs',{method:'POST',body:data});
   if(!response.ok){let detail='HTTP '+response.status;try{const j=await response.json();if(j.error)detail=j.error;}catch(e){}throw Error(detail);}
   message('Bug report sent. Thank you! o7');
    trackUsage('bug_report_sent');
   form.reset();setPreview(null);captureStatus.textContent='';
  }catch(e){message('Could not send the report: '+e.message+'. Please try again later.');}
  finally{button.disabled=false;}
 });
})();

// Community Spotlight applications: a separate Worker route, never a public webhook.
(function initSpotlightApplications(){
 const dialog=$('spotlight-dialog'),form=$('spotlight-form');
 if(!dialog||!form)return;
 const status=$('spotlight-status'),send=$('spotlight-send'),close=$('spotlight-close');
 const image=$('spotlight-image'),preview=$('spotlight-image-preview'),imageStatus=$('spotlight-image-status'),remove=$('spotlight-image-remove');
 const links=['youtube','twitch','website'].map(key=>$('spotlight-'+key));
 const category=$('spotlight-category'),website=$('spotlight-website');
 function syncCategory(){
  const isWebsite=category.value==='Useful Websites';
  website.required=isWebsite;
  $('spotlight-title').textContent=isWebsite?'Tools & Resources Application':'Community Spotlight Application';
  $('spotlight-name-label').textContent=isWebsite?'Website name':'Creator / business name';
  $('spotlight-website-label').textContent=isWebsite?'Website URL':'Website / store';
  $('spotlight-website-required').textContent=isWebsite?'(required)':'(optional)';
  $('spotlight-link-hint').textContent=isWebsite?'Please include the website you want featured.':'Please include at least one link.';
 }
 category.addEventListener('change',()=>{links.forEach(input=>input.setCustomValidity(''));syncCategory();});
 let previewUrl=null,sending=false,submitted=false,openedBy=null;
 function message(text,kind=''){
  status.hidden=false;status.textContent=text;status.classList.toggle('good',kind==='good');status.classList.toggle('bad',kind==='bad');
 }
 function clearImage(){
  image.value='';image.setCustomValidity('');
  if(previewUrl)URL.revokeObjectURL(previewUrl);
  previewUrl=null;preview.removeAttribute('src');preview.hidden=true;remove.hidden=true;
  imageStatus.textContent='PNG, JPEG or WebP, up to 3 MB.';
 }
 function resetForm(){
  form.reset();links.forEach(input=>input.setCustomValidity(''));clearImage();syncCategory();
  status.hidden=true;status.textContent='';status.classList.remove('good','bad');
  submitted=false;send.disabled=false;close.textContent='Cancel';
 }
 function validLink(value){
  if(!/^https?:\/\//i.test(value)||/[\s\u0000-\u001f\u007f<>\[\]\\]/u.test(value))return false;
  try{const url=new URL(value);return ['https:','http:'].includes(url.protocol)&&!!url.hostname&&!url.username&&!url.password;}
  catch{return false;}
 }
 function validateLinks(){
  links.forEach(input=>input.setCustomValidity(''));
  if(category.value==='Useful Websites'&&!website.value.trim()){website.setCustomValidity('Please enter the website you want featured.');return false;}
  if(!links.some(input=>input.value.trim())){links[0].setCustomValidity('Please include at least one creator link.');return false;}
  for(const input of links)if(input.value.trim()&&!validLink(input.value.trim())){input.setCustomValidity('Please enter a valid HTTP or HTTPS website link.');return false;}
  return true;
 }
 links.forEach(input=>input.addEventListener('input',()=>links.forEach(link=>link.setCustomValidity(''))));
 document.querySelectorAll('.spotlight-apply-button').forEach(button=>button.addEventListener('click',()=>{
  if(dialog.open)return;
  if(submitted)resetForm();
  if(button.dataset.spotlightCategory)category.value=button.dataset.spotlightCategory;
  else if(openedBy?.dataset.spotlightCategory&&category.value==='Useful Websites')category.value='';
  links.forEach(input=>input.setCustomValidity(''));syncCategory();
  openedBy=button;dialog.showModal();
 }));
 close.addEventListener('click',()=>{if(!sending)dialog.close();});
 dialog.addEventListener('cancel',event=>{if(sending)event.preventDefault();});
 dialog.addEventListener('close',()=>{if(openedBy?.getClientRects().length)openedBy.focus();});
 image.addEventListener('change',()=>{
  if(previewUrl)URL.revokeObjectURL(previewUrl);
  previewUrl=null;preview.hidden=true;preview.removeAttribute('src');remove.hidden=true;
  image.setCustomValidity('');
  const file=image.files[0];
  if(!file){clearImage();return;}
  if(!['image/png','image/jpeg','image/webp'].includes(file.type)||file.size<1||file.size>3_000_000){
   clearImage();imageStatus.textContent='Image not attached. Please choose a PNG, JPEG or WebP image up to 3 MB.';return;
  }
  previewUrl=URL.createObjectURL(file);preview.src=previewUrl;preview.hidden=false;remove.hidden=false;
  imageStatus.textContent='Image attached. Review the preview before submitting.';
 });
 remove.addEventListener('click',clearImage);
 form.addEventListener('submit',async event=>{
  event.preventDefault();
  if(sending||submitted)return;
  if(!validateLinks()){form.reportValidity();return;}
  const data=new FormData(form);
  for(const key of ['name','description','contact','youtube','twitch','website'])data.set(key,String(data.get(key)||'').trim());
  if(!data.get('name')||data.get('description').length<10||!data.get('contact')){
   message('Please provide your name, a short description of at least 10 characters, and contact details.','bad');return;
  }
  if(!image.files.length)data.delete('image');
  sending=true;send.disabled=true;close.disabled=true;
  message('Sending your application…');
  const fields=Array.from(form.elements).filter(el=>el!==send&&el!==close);
  fields.forEach(el=>el.disabled=true);
  try{
   const response=await fetch(SNAPSHOT_API+'/spotlight-applications',{method:'POST',body:data,signal:AbortSignal.timeout(30000)});
   let result=null;try{result=await response.json();}catch{}
   if(!response.ok||result?.ok!==true){
    const reason=typeof result?.error==='string'?result.error:'The application service is unavailable.';
    throw Error(reason);
   }
   submitted=true;form.reset();clearImage();syncCategory();close.textContent='Close';
   message('Application sent successfully. Thank you! Your application will be reviewed before being featured. o7','good');
  }catch(error){
   const detail=error.name==='TimeoutError'?'The request timed out; delivery could not be confirmed.':error.message;
   message('Could not confirm your application: '+detail+' Please try again later.','bad');
  }finally{
   sending=false;send.disabled=submitted;close.disabled=false;fields.forEach(el=>el.disabled=false);
  }
 });
})();
