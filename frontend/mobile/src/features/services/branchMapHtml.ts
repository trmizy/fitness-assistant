/* Lucian UX/UI Prompt #262 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#262 */

/**
 * The HTML that runs inside the branch-map WebView: a REAL Leaflet map (tiles from mapTiles.ts) wearing
 * the pins, info bubble and "me" dot of Lucian #262 "Store locator map synced with a list".
 *
 * Ported from the element: the pin SVG (30x38, anchored at its tip), its is-off / is-hl / is-on / is-bop
 * states and keyframes, the .u262-bb bubble (open after 380 ms) and the .u262-me dot — all CSS values,
 * curves and delays unchanged. Adapted: the fake SVG street map is replaced by Leaflet; pins/bubble are
 * Leaflet divIcons so they follow pan/zoom; the list is native React Native (not in this HTML); there is no
 * hover on a phone, so pointerenter/leave is dropped; "Chỉ đường" is a real <button> that posts to React
 * Native instead of being a label. Colours come from the --ux-* tokens resolved by branchMapTheme.ts.
 *
 * Messages: web → native `ReactNativeWebView.postMessage(JSON)` = {type:"ready"|"error"|"pick"|"directions"}.
 * native → web: `window.__sel(id,{fly,silent})` and `window.__me(lat,lng)` through injectJavaScript.
 * Pure (no React), so it is unit-tested under `tsx --test`.
 */
import type { MapPin } from "./branchMapModel";
import { tokensCss, type UxTokens } from "./branchMapTheme";
import { baseTilesScript } from "./mapTiles";

export const LEAFLET_CSS = "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css";
export const LEAFLET_JS = "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js";

export interface BranchMapHtmlOptions {
  pins: MapPin[];
  currentId: string;
  /** false = the inline preview: no bubble, no interaction. */
  interactive: boolean;
  tokens: UxTokens;
  /** OS "reduce motion": no fly / bop / flash; final states are identical. */
  reduceMotion: boolean;
}

/**
 * JSON for embedding in a <script>: every "<" becomes < so a branch name containing "</script>"
 * (or "<!--") cannot break out of the tag; U+2028/2029 are escaped too.
 */
export function safeJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

const CSS = `
html,body,#m{height:100%;margin:0;background:var(--ux-surface-2)}
.ux,.ux *,.ux *::before,.ux *::after{box-sizing:border-box}
.ux{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:var(--ux-ink);-webkit-font-smoothing:antialiased;letter-spacing:-.01em;-webkit-tap-highlight-color:transparent}
.ux :focus-visible{outline:2px solid var(--ux-accent);outline-offset:3px}
.u262-ic{background:none;border:0}
.u262-pn{display:block;position:relative;width:30px;height:38px;padding:0;border:0;background:none;cursor:pointer;transform-origin:50% 100%;transition:transform .3s cubic-bezier(.3,1.7,.5,1)}
.u262-pn::after{content:"";position:absolute;top:-6px;right:-6px;bottom:-6px;left:-6px}
.u262-pn svg{width:30px;height:38px;filter:drop-shadow(0 4px 4px rgba(0,0,0,.25))}
.u262-pn path{fill:var(--ux-ink-2);transition:fill .2s}
.u262-pn.is-off path{fill:var(--ux-ink-3)}
.u262-pn circle{fill:var(--ux-surface)}
.u262-pn.is-hl{transform:scale(1.25) translateY(-3px)}
.u262-pn.is-on{transform:scale(1.3)}
.u262-pn.is-on path{fill:var(--ux-accent)}
.u262-pn.is-bop{animation:u262-bop .5s cubic-bezier(.3,1.7,.5,1)}
@keyframes u262-bop{30%{transform:scale(1.3) translateY(-8px)}}
.u262-pn:focus-visible{outline:2px solid var(--ux-accent);outline-offset:2px;border-radius:6px}
.u262-bb{position:absolute;left:0;top:0;z-index:4;min-width:150px;max-width:210px;width:max-content;padding:9px 10px;border-radius:12px;background:var(--ux-surface);box-shadow:0 12px 26px -10px var(--ux-shadow-strong);transform:translate(-50%,calc(-100% - 48px)) scale(.9);transform-origin:50% 100%;opacity:0;pointer-events:none;transition:transform .3s cubic-bezier(.3,1.5,.5,1),opacity .2s}
.u262-bb.is-on{opacity:1;transform:translate(-50%,calc(-100% - 48px));pointer-events:auto}
.u262-bb::after{content:"";position:absolute;left:50%;bottom:-5px;width:10px;height:10px;margin-left:-5px;background:var(--ux-surface);transform:rotate(45deg)}
.u262-bb b{display:block;font-size:12.5px;font-weight:900;line-height:1.25;overflow-wrap:anywhere}
.u262-bb small{display:flex;align-items:center;gap:4px;margin-top:2px;font-size:10.5px;font-weight:800;color:var(--ux-open)}
.u262-bb small::before{content:"";flex:none;width:6px;height:6px;border-radius:50%;background:currentColor}
.u262-bb small.is-off{color:var(--ux-ink-3)}
.u262-bb button{display:inline-block;margin-top:6px;padding:7px 12px;border:0;border-radius:7px;background:var(--ux-ink);color:var(--ux-surface);font-size:11px;font-weight:850}
.u262-me{display:block;width:14px;height:14px;border-radius:50%;background:var(--ux-me);box-shadow:0 0 0 3px var(--ux-me-ring),0 0 0 8px rgba(37,99,235,.2)}
.leaflet-control-attribution{font-size:9px!important}
.rm .u262-pn,.rm .u262-bb{transition:none}
.rm .u262-pn.is-bop{animation:none}
`;

function script(o: BranchMapHtmlOptions): string {
  const data = safeJson({
    pins: o.pins.map((p) => ({ id: p.id, name: p.name, lat: p.lat, lng: p.lng, off: p.off, badge: p.badge })),
    currentId: o.currentId,
    full: o.interactive,
    rm: o.reduceMotion,
  });
  return `(function(){
  var d = ${data};
  function post(m){try{window.ReactNativeWebView&&window.ReactNativeWebView.postMessage(JSON.stringify(m));}catch(e){}}
  if(!window.L){post({type:"error"});return;}
  function esc(s){return String(s).replace(/[&<>"']/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c];});}
  var full=!!d.full, rm=!!d.rm;
  var map = L.map("m",{zoomControl:full,attributionControl:true,dragging:full,touchZoom:full,doubleClickZoom:full,scrollWheelZoom:false,boxZoom:false,keyboard:false});
  ${baseTilesScript()}
  var PIN='<svg viewBox="0 0 30 38" aria-hidden="true"><path d="M15 37C15 37 3 23 3 14a12 12 0 0 1 24 0c0 9-12 23-12 23z"/><circle cx="15" cy="14" r="4.5"/></svg>';
  var byId={}, cur=null, bbm=null, bbEl=null, timer=0, meM=null;
  var ll=d.pins.map(function(b){return [b.lat,b.lng];});
  if(!ll.length){post({type:"ready"});return;}
  /* The view must exist before any marker: Leaflet only builds a marker's element once the map is loaded. */
  if(ll.length>1) map.fitBounds(ll,full?{paddingTopLeft:[28,120],paddingBottomRight:[28,48],maxZoom:16}:{padding:[28,28],maxZoom:16}); else map.setView(ll[0],16);
  d.pins.forEach(function(b){
    var p=[b.lat,b.lng];
    var icon=L.divIcon({className:"u262-ic",html:'<button type="button" class="u262-pn'+(b.off?' is-off':'')+'" aria-label="'+esc(b.name)+'" aria-pressed="false">'+PIN+'</button>',iconSize:[30,38],iconAnchor:[15,38]});
    var m=L.marker(p,{icon:icon,keyboard:false,interactive:full}).addTo(map);
    var e={m:m,p:p,b:b,el:m.getElement().firstChild};
    byId[b.id]=e;
    if(full) m.on("click",function(){ sel(b.id,{fromMap:true}); post({type:"pick",id:b.id}); });
  });
  if(full && ll.length){
    bbm=L.marker(ll[0],{icon:L.divIcon({className:"u262-ic",html:'<div class="u262-bb" role="status"></div>',iconSize:[0,0],iconAnchor:[0,0]}),keyboard:false,zIndexOffset:2000}).addTo(map);
    bbEl=bbm.getElement().firstChild;
    L.DomEvent.disableClickPropagation(bbEl);
    bbEl.addEventListener("click",function(ev){
      var t=ev.target; if(t&&t.closest&&t.closest("button")&&cur) post({type:"directions",id:cur});
    });
  }
  function sel(id,o){
    o=o||{}; var e=byId[id]; if(!e) return;
    cur=id;
    Object.keys(byId).forEach(function(k){
      var x=byId[k], on=k===id;
      x.el.classList.toggle("is-on",on); x.el.setAttribute("aria-pressed",on?"true":"false"); x.m.setZIndexOffset(on?1000:0);
    });
    if(!full) return;
    if(!rm && !o.silent){ e.el.classList.remove("is-bop"); void e.el.offsetWidth; e.el.classList.add("is-bop"); }
    clearTimeout(timer);
    bbEl.classList.remove("is-on"); bbm.setLatLng(e.p);
    bbEl.innerHTML='<b>'+esc(e.b.name)+'</b>'+(e.b.badge?'<small class="'+(e.b.badge.state==="open"?'':'is-off')+'">'+esc(e.b.badge.text)+'</small>':'')+'<button type="button">Chỉ đường</button>';
    timer=setTimeout(function(){ if(cur===id) bbEl.classList.add("is-on"); }, (rm||o.silent)?0:380);
    if(o.fly){
      /* The bubble opens ABOVE the pin (~150 px tall), so the pin sits below the view's centre: shift the
         centre up by a share of the map's height (never more than the bubble needs, never so much the pin
         drops onto the attribution line). */
      var z=Math.max(map.getZoom(),15), pt=map.project(e.p,z); pt.y-=Math.min(70,Math.round(map.getSize().y*.18));
      var c=map.unproject(pt,z);
      if(rm||o.silent) map.setView(c,z,{animate:false}); else map.flyTo(c,z,{duration:.7});
    } else if(o.fromMap && map.panInside){
      map.panInside(e.p,{paddingTopLeft:[24,150],paddingBottomRight:[24,48],animate:!rm});
    }
  }
  window.__sel=function(id,o){ sel(String(id),o); };
  window.__me=function(lat,lng){
    lat=Number(lat); lng=Number(lng); if(!isFinite(lat)||!isFinite(lng)) return;
    if(meM){ meM.setLatLng([lat,lng]); return; }
    meM=L.marker([lat,lng],{icon:L.divIcon({className:"u262-ic",html:'<span class="u262-me"></span>',iconSize:[14,14],iconAnchor:[7,7]}),interactive:false,keyboard:false,zIndexOffset:-500}).addTo(map);
  };
  /* First open: land ON the selected branch (pin + bubble in view), not on the all-branches fit — and do it again
     if the WebView reports its real size late (it can start at 0 px or at the full-screen height, which put the
     first view on an unrelated street with the bubble off the screen, seen 22/12). */
  var settled=false;
  function land(){ if(full && byId[d.currentId]) sel(d.currentId,{silent:true,fly:true}); else if(byId[d.currentId]) sel(d.currentId,{silent:true}); }
  land();
  function relayout(){ map.invalidateSize({pan:false}); if(!settled) land(); }
  window.addEventListener("resize",relayout);
  window.addEventListener("load",relayout);
  setTimeout(relayout,200); setTimeout(relayout,700);
  setTimeout(function(){ settled=true; },1500);
  if(full){ document.getElementById("m").addEventListener("touchstart",function(){ settled=true; },{passive:true}); }
  post({type:"ready"});
})();`;
}

export function buildBranchMapHtml(o: BranchMapHtmlOptions): string {
  return `<!doctype html><html><head>
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1">
<link rel="stylesheet" href="${LEAFLET_CSS}">
<style>${tokensCss(o.tokens)}${CSS}</style>
</head><body class="ux u262${o.reduceMotion ? " rm" : ""}"><div id="m"></div>
<script src="${LEAFLET_JS}"></script>
<script>${script(o)}</script></body></html>`;
}
