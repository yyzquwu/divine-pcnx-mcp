import {shadowFreeContext} from './synthetic-shadow.fixture.mjs';
export const discoveryHome={context:()=>shadowFreeContext,evaluate:async()=>({home:true,logout:true,divine:true,clear:true})};
// Minimal search-field fixture for the object-only discovery suites.
export function discoverySearch(onFill=()=>{}){
  let onInput;
  const element={isConnected:true,value:'',addEventListener:(_type,fn)=>{onInput=fn;},removeEventListener:(_type,fn)=>{if(fn===onInput)onInput=null;}};
  const input={
    evaluate:(fn,receipt)=>fn(element,receipt?.model),
    evaluateHandle:(fn,arg)=>{
      const model=fn(element,arg);
      return {model,evaluate:async callback=>callback(model),dispose:async()=>{}};
    },
    fill:async value=>{element.value=value;onInput?.();onFill(value);},
    dispose:async()=>{}
  };
  return {elementHandle:async()=>input,evaluate:input.evaluate,fill:input.fill};
}
