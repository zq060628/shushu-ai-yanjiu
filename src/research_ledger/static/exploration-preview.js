
const state={actorId:"preview",project:"preview",token:"preview",view:"exploration",candidates:[],explorationPreview:true};
let sessionRevision=0;
function el(tag,value,cls){const e=document.createElement(tag);if(value!==undefined)e.textContent=value;if(cls)e.className=cls;return e;}
function action(label,fn){const b=el("button",label);b.type="button";b.onclick=async()=>{b.disabled=true;try{await fn();}catch(e){document.querySelector('.ex-status').textContent=e.message;}finally{b.disabled=false;}};return b;}
async function api(){return [];}
function root(){return "/api/projects/preview";}
function isProjectReadOnly(){return true;}
function requireProjectWrite(){return false;}

document.addEventListener("DOMContentLoaded", () => Exploration.onView("exploration"));
