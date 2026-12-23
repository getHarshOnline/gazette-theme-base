// Film tests need controllable geometry, input and decode order. Browser checks cover the rendered page.
export function environment({hash='',defer=false,overflow=false,authoredTitle=false,tokens={},imageSize=[10,10],frameCount=3,portraitFrames=frameCount,compact=false,connection,failed=[]}={}) {
  const originals=new Map(), rafs=new Map(), bitmaps=[], requests=[], deferred=[],drawnURLs=[],paintOperations=[],contextOptions=[],resizeObservers=[];
  let serial=0, closes=0, draws=0;
  const install=(key,value)=>{originals.set(key,Object.getOwnPropertyDescriptor(globalThis,key));Object.defineProperty(globalThis,key,{value,writable:true,configurable:true});};
  const listeners=new Set();
  class TrackedTarget extends EventTarget {
    removeEventListener(type,fn,options){super.removeEventListener(type,fn,options);for(const entry of listeners)if(entry.target===this&&entry.type===type&&entry.callback===fn)listeners.delete(entry);}
    addEventListener(type,callback,options){
      super.addEventListener(type,callback,options);
      const entry={target:this,type,callback};listeners.add(entry);
      options?.signal?.addEventListener('abort',()=>listeners.delete(entry),{once:true});
    }
  }
  class Node extends TrackedTarget {
    constructor(id=''){super();this.nodeType=1;this.tagName='DIV';this.id=id;this.attrs=new Map();this.children=[];this.inert=false;this.scrollHeight=100;this.style={setProperty(k,v){this[k]=v;},getPropertyValue(k){return this[k]??'';},removeProperty(k){delete this[k];}};}
    setAttribute(k,v){this.attrs.set(k,String(v));}getAttribute(k){return this.attrs.has(k)?this.attrs.get(k):null;}
    removeAttribute(k){this.attrs.delete(k);}hasAttribute(k){return this.attrs.has(k);}
    append(node){if(node.parent)node.parent.children=node.parent.children.filter(child=>child!==node);this.children.push(node);node.parent=this;}
    get childNodes(){return this.children;}
    insertBefore(node,before){const i=this.children.indexOf(before);this.children.splice(i,0,node);node.parent=this;}
    replaceWith(node){const parent=this.parent;if(node.parent)node.parent.children=node.parent.children.filter(child=>child!==node);const i=parent.children.indexOf(this);parent.children.splice(i,1,node);node.parent=parent;}
    remove(){this.removed=true;}
    contains(node){return this===node||this.children.some(child=>child===node||child.contains?.(node));}
    closest(){return wrapper;}
    querySelector(selector){return this.querySelectorAll(selector)[0]??null;}
    querySelectorAll(selector){return this.queries?.[selector]??[];}
    getBoundingClientRect(){return {top:0,bottom:100,left:0,right:800,width:800,height:100};}
    scrollIntoView(){window.scrollTo({top:Math.max(0,beats.findIndex(b=>b.contains(this)))*600});}
    focus(){document.activeElement=this;}
  }
  const wrapper=new Node(), story=new Node(), stage=new Node(), copyStage=new Node(), masthead=new Node(), main=new Node('main');main.tagName='MAIN';
  wrapper.setAttribute('data-gazette-component-address','content:neutral-home#component-1');
  wrapper.dataset={};wrapper.queries={'.cinematic-story':[story]};wrapper.append(story);wrapper.append(stage);
  wrapper.getBoundingClientRect=()=>({top:-scrollY,bottom:(['drawn','preparing'].includes(wrapper.dataset.islandState)?2400:1800)-scrollY,left:0,right:800,width:800,height:2400});
  stage.getBoundingClientRect=()=>({top:0,bottom:600,left:0,right:800,width:800,height:600});
  copyStage.getBoundingClientRect=()=>({top:Math.min(0,1800-scrollY),bottom:Math.min(0,1800-scrollY)+600});
  masthead.getBoundingClientRect=()=>({top:0,bottom:60});
  const beats=Array.from({length:3},(_,i)=>new Node(`beat-${i}`));
  const lines=beats.map(beat=>{const line=new Node();beat.append(line);return line;});
  lines.forEach(line=>{line.getBoundingClientRect=()=>({top:400,bottom:500,left:0,right:800,width:800,height:100});});
  const cards=[new Node('card-a'),new Node('card-b')];
  cards.forEach((card,i)=>{card.getBoundingClientRect=()=>({top:100+i*150,bottom:200+i*150,left:0,right:300,width:300,height:100});});cards.forEach(card=>beats[2].append(card));
  beats.forEach((beat,i)=>{story.append(beat);beat.queries={'[data-film-line]':[lines[i]],'.cinematic-title, .cinematic-premise, .cinematic-card':[lines[i],...(i===2?cards:[])]};});
  let heading=null,titleText=null,titleEm=null;
  if(authoredTitle){
    heading=new Node('authored-heading');heading.tagName='H1';titleText={nodeType:3,textContent:'An open question, '};titleEm=new Node();titleEm.tagName='EM';titleEm.setAttribute('data-film-line','authored');
    heading.append(titleText);heading.append(titleEm);beats[0].append(heading);
    Object.defineProperty(beats[0].queries,'[data-film-line]',{get:()=>heading.children.filter(node=>node.hasAttribute?.('data-film-line'))});
  }
  if(overflow){lines[2].scrollHeight=900;lines[2].overflowY='hidden';}
  const still=new Node();
  story.queries={'.cinematic-still img':[still],'.cinematic-stage':[copyStage],'.cinematic-beat':beats,'.cinematic-card':cards,'.cinematic-title h1, .cinematic-title h2':heading?[heading]:[]};
  for(const variant of ['landscape','portrait']){
    if(variant==='portrait'&&portraitFrames===null)continue;
    const frameData = Array.from(
      {length: variant === 'portrait' ? portraitFrames : frameCount},
      (_, i) => `https://example.test/${variant}/${compact?`f${i}.webp`:i}`,
    );
    story.queries[`script[data-cinematic-frames="${variant}"]`] = [
      {textContent: JSON.stringify(frameData),hasAttribute:name=>compact&&name==='data-cinematic-compact'},
    ];
  }
  const doc=new TrackedTarget();doc.documentElement={dataset:{motion:'allow'}};doc.body=new Node();doc.activeElement=null;doc.hidden=false;
  doc.baseURI='https://example.test/';
  doc.querySelector=selector=>selector==='.frame__header'?masthead:null;
  doc.getElementById=id=>[main,heading,...beats,...cards].filter(Boolean).find(e=>e.id===id)??null;
  doc.createElement=tag=>{const node=new Node();node.tagName=tag.toUpperCase();if(tag==='canvas')node.getContext=(_kind,options)=>{contextOptions.push(options);return{
    clearRect(...rect){paintOperations.push({kind:'clear',rect});},
    drawImage(image,...rect){draws++;drawnURLs.push(image.url);paintOperations.push({kind:'draw',url:image.url,rect,alpha:this.globalAlpha});}
  };};return node;};
  const win=new TrackedTarget();win.scrollTo=({top})=>{globalThis.scrollY=top;};
  const media=new TrackedTarget();media.matches=false;
  install('window',win);install('document',doc);install('innerWidth',800);install('innerHeight',600);install('scrollY',0);install('devicePixelRatio',1);
  if(connection)install('navigator',{connection});
  install('location',{origin:'https://example.test',pathname:'/',search:'',hash});install('history',{state:null,replaceState(state){this.state=state;},pushState(state,_title,value){this.state=state;location.hash=value;}});
  install('matchMedia',()=>media);
  install('getComputedStyle',node=>({overflowY:node.overflowY??'visible',overflowX:'visible',getPropertyValue(name){return ({'--film-minimum-rate':1,'--film-catchup-rate':3,'--film-step-limit':'50ms','--film-line-gain':1.25,'--film-line-stagger':.12,'--film-line-blur':14,'--film-line-lift':18,'--film-persistence':.28,'--film-navigation-duration':'1000ms','--film-navigation-easing':'linear(0, 0.5, 1)',...tokens})[name];}}));
  install('requestAnimationFrame',fn=>{rafs.set(++serial,fn);return serial;});install('cancelAnimationFrame',id=>rafs.delete(id));
  Object.assign(window, { requestAnimationFrame, cancelAnimationFrame });
  install('ResizeObserver',class{constructor(callback){this.callback=callback;resizeObservers.push(this);}observe(){}disconnect(){this.disconnected=true;}});
  install('fetch',async url=>{requests.push(url);return{ok:!failed.includes(url),blob:async()=>url};});
  install('createImageBitmap',async url=>{
    const bitmap={width:imageSize[0],height:imageSize[1],url,close(){if(this.closed)throw new Error('double close');this.closed=true;closes++;}};bitmaps.push(bitmap);
    if(defer)await new Promise(resolve=>deferred.push({url,resolve}));return bitmap;
  });
  const film={edit:[[0,0],[1,frameCount-1]],windows:[[-1,-1,.1,.2],[.3,.4,1.1,1.2],[1.5,1.8]],cards:[[.7,.8],[.9,1]],rests:[0,.5,1],frames:frameCount,fps:1,variants:{landscape:{},portrait:{}},focus:[.5,.5],viewportSpan:4,pixelRatio:1,concurrency:2,decodedByteLimit:800};
  const drain=async()=>{for(let i=0;i<30;i++)await Promise.resolve();};
  return {wrapper,stage,story,still,beats,cards,lines,heading,titleText,titleEm,film,requests,bitmaps,rafs,media,drain,main,drawnURLs,paintOperations,contextOptions,
    resizeObserved(){resizeObservers.filter(observer=>!observer.disconnected).forEach(observer=>observer.callback());},
    get listenerCount(){return listeners.size;},get closes(){return closes;},get draws(){return draws;},
    resolveLast(url){const i=deferred.findLastIndex(item=>item.url===url);if(i>=0)deferred.splice(i,1)[0].resolve();},
    resolveFirst(url){const i=deferred.findIndex(item=>item.url===url);if(i>=0)deferred.splice(i,1)[0].resolve();},
    resolve(url){for(let i=deferred.length-1;i>=0;i--)if(url===undefined||deferred[i].url===url)deferred.splice(i,1)[0].resolve();},
    tick(now){const pending=[...rafs.values()];rafs.clear();pending.forEach(fn=>fn(now));},
    restore(){for(const [key,descriptor]of originals)descriptor?Object.defineProperty(globalThis,key,descriptor):delete globalThis[key];}
  };
}

export const choreographyTokens={
 '--scene-intro-duration':2600,'--scene-intro-share':.12,'--scene-intro-exponent':3,
 '--scene-title-lift':.06,'--scene-caption-lift':24,'--scene-caption-blur':6,
 '--scene-letter-blur':8,'--scene-ghost-travel':.14,
 '--material-scroll-scene-veil-start':.25,'--material-scroll-scene-veil-gain':.6,
 '--material-scroll-scene-ghost-opacity':.1
};
