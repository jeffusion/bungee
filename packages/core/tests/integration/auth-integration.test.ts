import { afterAll as afterDataPlaneTests } from 'bun:test';
import { createDataPlaneRuntime } from '../helpers/data-plane-runtime';
const dataPlaneRuntime = await createDataPlaneRuntime();
import {expect,test} from 'bun:test';
const { handleRequest } = await import('../../src/worker/request/handler');
const { createRuntimeStateStore } = await import('../../src/worker/state/runtime-state');
const runtimeState = createRuntimeStateStore();
import type {AppConfig} from '@jeffusion/bungee-types';

test('base proxy remains public and forwards upstream credentials without an authentication plugin',async()=>{
  const upstream=Bun.serve({hostname:'127.0.0.1',port:0,fetch:request=>Response.json({authorization:request.headers.get('authorization')})});
  const config:AppConfig={routes:[{path:'/api',endpoints:[{target:`http://127.0.0.1:${upstream.port}`}]}]};
  runtimeState.initialize(config);
  try {
    for(const authorization of [null,'Bearer upstream-owned-token']){
      const response=await handleRequest(new Request('http://localhost/api',{headers:authorization?{authorization}:{}}),config, { runtimeState });
      expect(response.status).toBe(200);expect(await response.json()).toEqual({authorization});
    }
  }finally{runtimeState.cleanup();await upstream.stop(true);}
});

afterDataPlaneTests(() => dataPlaneRuntime.close());
