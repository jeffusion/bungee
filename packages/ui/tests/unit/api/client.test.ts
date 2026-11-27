import {afterEach,expect,test} from 'bun:test';
import {get} from 'svelte/store';
import {api,ApiError} from '../../../src/api/client';
import {isAuthenticated,logout,restoreSession} from '../../../src/stores/auth';

function mockFetch(handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>): typeof fetch {
  return Object.assign(handler, { preconnect() {} });
}

const originalFetch=globalThis.fetch;
afterEach(()=>{globalThis.fetch=originalFetch;logout();});

test.each([500,503,401])('non-JSON HTTP %s preserves its status instead of a JSON parser error',async(status)=>{
  restoreSession({success:true});
  globalThis.fetch=mockFetch(async()=>new Response('Something went wrong!',{status}));
  const error=await api.get('/logs').catch(error=>error);
  expect(error).toBeInstanceOf(ApiError);
  expect(error.status).toBe(status);
  expect(error.message).toContain(String(status));
  expect(error.body).toBeNull();
  expect(get(isAuthenticated)).toBe(status!==401);
});

test('JSON errors and successful values retain their contracts',async()=>{
  globalThis.fetch=mockFetch(async()=>Response.json({error:'observability_unavailable'},{status:503}));
  expect(await api.get('/stats').catch(error=>error)).toMatchObject({
    status:503,body:{error:'observability_unavailable'},message:'observability_unavailable',
  });
  globalThis.fetch=mockFetch(async()=>Response.json({value:1}));
  expect(await api.get('/stats')).toEqual({value:1});
  globalThis.fetch=mockFetch(async()=>new Response(null,{status:204}));
  expect(await api.delete('/logs')).toBeUndefined();
  globalThis.fetch=mockFetch(async()=>new Response('not JSON'));
  expect(await api.get('/stats').catch(error=>error)).toBeInstanceOf(SyntaxError);
});
