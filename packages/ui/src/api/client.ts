import { get } from 'svelte/store';
import { csrfToken } from '$stores/auth';
import { getToken, logout, authenticationRequestGuard } from '$stores/auth';

const API_BASE = '/api';

export class ApiError extends Error {
  readonly name = 'ApiError';

  constructor(
    readonly status: number,
    readonly body: unknown,
    message: string,
  ) {
    super(message);
  }
}

function errorMessage(body: unknown, status: number): string {
  if (typeof body === 'object' && body !== null && 'error' in body && typeof body.error === 'string') {
    return body.error;
  }
  return `Request failed with status ${status}`;
}

export type ApiRequestOptions = RequestInit & { preserveSessionOnUnauthorized?: boolean };
type ManagementAuthPolicy = { readonly provider?: string; readonly cookieOnly?: boolean };
async function send(path: string, options: ApiRequestOptions = {}, base = API_BASE, managementAuth?: ManagementAuthPolicy): Promise<Response> {
  const url = `${base}${path}`;
  const mayInvalidateSession = authenticationRequestGuard();
  const token = getToken();
  const headers = new Headers(options.headers);
  headers.set('Content-Type', 'application/json');
  if (managementAuth?.provider !== undefined) headers.set('X-Bungee-Auth-Provider', managementAuth.provider);
  if (managementAuth?.cookieOnly || managementAuth?.provider !== undefined) {
    headers.delete('Authorization');
    headers.delete('X-CSRF-Token');
  } else if (!headers.has('Authorization') && token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  const csrf = managementAuth?.provider !== undefined ? null : get(csrfToken);
  if (csrf && !['GET', 'HEAD'].includes(options.method ?? 'GET')) headers.set('X-CSRF-Token', csrf);

  const { preserveSessionOnUnauthorized, ...requestOptions } = options;
  const response = await fetch(url, {
    ...requestOptions,
    credentials: 'same-origin',
    headers
  });

  if (response.status === 401 && !preserveSessionOnUnauthorized && mayInvalidateSession()) {
    logout();
    if (typeof window !== 'undefined') window.location.hash = '#/login';
  }

  return response;
}

async function request<T>(path: string, options: ApiRequestOptions = {}, base = API_BASE, managementAuth?: ManagementAuthPolicy): Promise<T> {
  const response = await send(path, options, base, managementAuth);
  if (response.status === 204) return undefined as T;
  let data: unknown;
  try { data = await response.json(); }
  catch (error) {
    if (response.ok) throw error;
    throw new ApiError(response.status, null, errorMessage(null, response.status));
  }
  if (!response.ok) {
    throw new ApiError(response.status, data, errorMessage(data, response.status));
  }

  return data as T;
}

export const api = {
  get: <T>(path: string, options?: ApiRequestOptions) => request<T>(path, options),
  post: <T>(path: string, data: unknown, options?: ApiRequestOptions) => request<T>(path, {
    ...options,
    method: 'POST',
    body: JSON.stringify(data)
  }),
  put: <T>(path: string, data: unknown, options?: ApiRequestOptions) => request<T>(path, {
    ...options,
    method: 'PUT',
    body: JSON.stringify(data)
  }),
  delete: <T>(path: string) => request<T>(path, { method: 'DELETE' })
};

/** Server-sent events on the same credential and session policy as other reads; the caller owns reading and cancellation. */
export async function openEventStream(path: string, signal?: AbortSignal): Promise<ReadableStreamDefaultReader<Uint8Array>> {
  const response = await send(path, { signal, headers: { Accept: 'text/event-stream' } });
  if (!response.body || !response.ok || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
    void response.body?.cancel();
    throw new ApiError(response.status, null, errorMessage(null, response.status));
  }
  return response.body.getReader();
}

/** Fixed cookie-only login transport for a selected management provider. */
export function managementLogin<T = unknown>(provider: string, input: unknown): Promise<T> {
  if (!provider.trim()) throw new Error('management_login_provider_invalid');
  return request<T>('/auth/login', {
    method: 'POST',
    body: JSON.stringify(input),
    preserveSessionOnUnauthorized: true,
  }, API_BASE, { provider });
}

/** Cookie-only host auth reads; plugin input cannot select an endpoint or transport. */
export function readManagementAuth<T>(endpoint: 'mode' | 'verify' | 'setup'): Promise<T> {
  return request<T>(`/auth/${endpoint}`, { preserveSessionOnUnauthorized: true }, API_BASE, { cookieOnly: true });
}

/** Host-owned logout always revokes the browser cookie session, never a legacy bearer. */
export function managementLogout(): Promise<unknown> {
  return request('/auth/logout', {
    method: 'POST', body: '{}', preserveSessionOnUnauthorized: true,
  }, API_BASE, { cookieOnly: true });
}

/** Control requests use the same optional dashboard credential policy as the SDK. */
export function requestPluginControl<T>(plugin: string, path: string, method: 'GET' | 'POST' | 'PUT' | 'DELETE', body?: unknown, signal?: AbortSignal, options?: Pick<ApiRequestOptions, 'preserveSessionOnUnauthorized'>): Promise<T> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(plugin)
    || !/^\/[a-zA-Z0-9/_-]*(?:\?[^#\\]*)?$/.test(path)
    || path.includes('//') || path.includes('/../')) throw new Error('插件接口路径无效');
  return request<T>(`/plugins/${encodeURIComponent(plugin)}/control${path}`, {
    ...options, method, signal, ...(method === 'GET' ? {} : { body: JSON.stringify(body === undefined ? {} : body) }),
  }, '/api');
}

/** Initialization is pinned to the selected provider at the fixed same-origin host endpoint. */
export function managementSetup(provider: string, input: unknown): Promise<unknown> {
  if (!provider.trim()) throw new Error('management_setup_provider_invalid');
  return request('/auth/setup', {
    method: 'POST', body: JSON.stringify(input), preserveSessionOnUnauthorized: true,
  }, API_BASE, { provider });
}
