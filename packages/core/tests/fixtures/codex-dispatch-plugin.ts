import { MODEL_IDENTITY_ANNOTATION_KEY } from '../../../../plugins/models-dev/contract';
import {CodexRouterPlugin} from '../../../../plugins/codex-router/server/index';
import {conversionService} from '../../../../plugins/llm-protocol-adapter/server/service';
export default class extends CodexRouterPlugin {
  constructor(private readonly fixtureOptions?:any){super(fixtureOptions);}
  async init(context:any){
    const knownModels=new Set(['glm-5.3','glm-5.3-flash','GLM-5.3','GLM-5.3-Flash']);
    const history=this.fixtureOptions?.sharedHistory ? new Map<string,string[]>() : null;
    const catalog={status:()=>({version:1}),model:(input:any)=>this.fixtureOptions?.unavailable==='missing' || input.provider==='missing' || input.provider==='zai'&&!knownModels.has(input.model)?null:({provider:input.provider,model:input.model,name:input.model,catalogVersion:1,reasoningOptionsStatus:input.provider==='zai'?'known':'missing',reasoningOptions:input.provider==='zai'?[{type:'effort',values:['low','high','max']}]:null,contextWindow:this.fixtureOptions?.unavailable==='context'?null:32000,outputLimit:4096,toolCall:true,reasoning:input.provider==='zai',inputModalities:this.fixtureOptions?.unavailable==='text'?['audio']:['text']})};
    await super.init({...context,services:{consume:(provider:string)=>provider==='llm-protocol-adapter'?conversionService(catalog as any,true):catalog,rpc:{consume:()=>({
      get:async(input:{scope:string;id:string;index:number})=>{
        const chunks=history?.get(`${input.scope}\0${input.id}`);
        if(!chunks || input.index<0 || input.index>=chunks.length)return null;
        return {data:chunks[input.index]!,done:input.index===chunks.length-1};
      },
      put:async(input:{scope:string;id:string;index:number;total:number;data:string})=>{
        if(!history)return null;
        const key=`${input.scope}\0${input.id}`;
        const chunks=input.index===0 ? [] : (history.get(key) ?? []);
        chunks[input.index]=input.data;
        history.set(key,chunks);
        return null;
      },
    })}}});
  }
  register(hooks:any){
    super.register(hooks);
    if(this.fixtureOptions?.outboundMutation)hooks.onBeforeRequest.tap('fixture.outbound-mutation',(ctx:any)=>{
      const mutation=this.fixtureOptions.outboundMutation;
      if('identity' in mutation)ctx.annotations={...ctx.annotations,[MODEL_IDENTITY_ANNOTATION_KEY]:mutation.identity};
      if(mutation.model!==undefined)ctx.body.model=mutation.model;
      return ctx;
    });
  }
}
