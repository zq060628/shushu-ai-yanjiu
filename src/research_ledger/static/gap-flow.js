"use strict";
// UI decisions only. Task success and action permissions come from the server.
const GapFlow = (() => {
  const initial=()=>({step:"directions",hypotheses:{},savedCandidate:null});
  function transition(state,event){
    switch(event.type){
      case "SELECT_DIRECTION":return {...state,step:"directions",savedCandidate:null};
      case "CONFIRM_DIRECTION":return {...state,step:"confirm"};
      case "SELECT_HYPOTHESIS":return {...state,hypotheses:{...state.hypotheses,[event.version]:event.index}};
      case "SAVED":return {...state,step:"result",savedCandidate:event.id};
      case "BACK":return {...state,step:"directions"};
      default:return state;
    }
  }
  function restore(value){
    const base=initial();
    if(!value||!["directions","confirm","result"].includes(value.step))return base;
    const hypotheses={};
    for(const [key,index] of Object.entries(value.hypotheses||{}))if(Number.isInteger(index)&&index>=0&&index<3)hypotheses[key]=index;
    return {...base,step:value.step,hypotheses,savedCandidate:typeof value.savedCandidate==="string"?value.savedCandidate:null};
  }
  return {initial,transition,restore};
})();
if(typeof module!=="undefined")module.exports=GapFlow;
