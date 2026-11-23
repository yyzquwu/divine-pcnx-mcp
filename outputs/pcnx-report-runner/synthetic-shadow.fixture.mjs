// These object-only fixtures model documents with no shadow hosts. Native browser
// tests cover the protocol's response for actual open and closed author roots.
export const shadowFreeContext = {
  async newCDPSession() {
    return {
      async send(method) {
        switch (method) {
          case 'Page.getFrameTree': return {frameTree:{frame:{id:'synthetic-main',loaderId:'synthetic-loader'}}};
          case 'Page.createIsolatedWorld': return {executionContextId:1};
          case 'Runtime.evaluate': {
            const node=(nodeType,props)=>({type:'node',value:{nodeType,loaderId:'synthetic-loader',...props}});
            const calibration=node(1,{shadowRoot:node(11,{mode:'closed'})});
            return {result:{deepSerializedValue:{type:'array',value:[calibration,node(1,{shadowRoot:null})]}}};
          }
          default: throw new Error('Unexpected synthetic Chromium command: '+method);
        }
      },
      async detach() {}
    };
  }
};
