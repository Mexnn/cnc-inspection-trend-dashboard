import type { FormNotice } from '../../../../backend/src/modules/form-monitor/store';
import { ApiError } from '../../lib/account-service';

async function request<T>(url: string, options: RequestInit) {
  const response = await fetch(url, { ...options, credentials: 'same-origin', cache: 'no-store' });
  const payload = await response.json().catch(() => null);
  if (!response.ok) throw new ApiError(response.status, payload?.error?.code ?? 'FORM_NOTICE_UNAVAILABLE');
  return payload as T;
}

async function post<T>(action: string, input: Record<string, string>, cancellation: AbortSignal) {
  const signal = AbortSignal.any([cancellation, AbortSignal.timeout(8_000)]);
  const { csrfToken } = await request<{ csrfToken: string }>('/api/v1/auth/csrf', { signal });
  const result = await request<{ data: T }>('/api/v1/admin/form-notices/' + action, {
    signal, method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken },
    body: JSON.stringify(input),
  });
  return result.data;
}

export const formNoticeService = {
  claim(signal: AbortSignal) { return post<FormNotice | null>('claim', {}, signal); },
  shown(notice: FormNotice, signal: AbortSignal) {
    return post<boolean>('shown', { eventId: notice.id, token: notice.token }, signal);
  },
  acknowledge(id: string, signal: AbortSignal, claimToken?: string) {
    return post<boolean>('acknowledge', { eventId: id, ...(claimToken && { claimToken }) }, signal);
  },
};
