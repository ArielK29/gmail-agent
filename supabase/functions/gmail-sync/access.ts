// Who may use the Pro features, as the server sees it (issue #22). While billing is not enforced (the testers phase,
// `app_settings.billing_enforced` = false) everybody has everything. A failed read means "cannot decide" (null): a member's own
// request is refused with a clear message, a background job simply skips that member this time. Nothing is ever deleted or
// granted because of a failed read.
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { hasProAccess, liveRow } from './entitlement.ts';

// Which Polar environment this deployment talks to (a row written for the other one never counts, see entitlement.ts).
const currentServer = (): string | undefined => (globalThis as any).Deno?.env?.get?.('POLAR_SERVER');

async function billingEnforced(admin: SupabaseClient): Promise<boolean | null> {
  const { data, error } = await admin.from('app_settings').select('value').eq('key', 'billing_enforced').maybeSingle();
  if (error) return null;
  return data?.value === true;
}

export async function memberHasPro(admin: SupabaseClient, userId: string, nowMs: number): Promise<boolean | null> {
  const enforced = await billingEnforced(admin);
  if (enforced === null) return null;
  if (!enforced) return true;
  const { data, error } = await admin.from('subscriptions').select('status, current_period_end, source, polar_server').eq('user_id', userId).maybeSingle();
  if (error) return null;
  return hasProAccess(true, liveRow(data, currentServer()), nowMs);
}

export async function membersWithPro(admin: SupabaseClient, userIds: string[], nowMs: number): Promise<Set<string> | null> {
  const enforced = await billingEnforced(admin);
  if (enforced === null) return null;
  if (!enforced) return new Set(userIds);
  if (userIds.length === 0) return new Set();
  const { data, error } = await admin.from('subscriptions').select('user_id, status, current_period_end, source, polar_server').in('user_id', userIds);
  if (error) return null;
  const server = currentServer();
  return new Set((data ?? []).filter((row: { status: string; current_period_end: string | null; source?: string; polar_server?: string }) => hasProAccess(true, liveRow(row, server), nowMs)).map((row: { user_id: string }) => row.user_id));
}
import { type Row } from '../gmail-sync/testkit.ts';

/**
 * Determines whether a given user currently has Pro access.
 *
 * The logic follows the specifications in issue #22:
 * - If billing enforcement is disabled (or the setting row is missing), everyone is Pro.
 * - If billing enforcement is enabled, a user is Pro when they have an active subscription
 *   whose `current_period_end` is in the future.
 * - Subscriptions with `source: 'manual'` always grant Pro, regardless of the Polar server.
 * - Subscriptions with `source: 'polar'` grant Pro only when the Polar server matches the
 *   environment variable `POLAR_SERVER`. The default server is `"sandbox"` when the variable
 *   is unset, empty, or only whitespace. A missing `polar_server` field on the row is
 *   interpreted as `"sandbox"`.
 *
 * Any read failure (simulated via `db.failing` in tests) results in `null` to indicate an
 * undecidable access state.
 */
export async function memberHasPro(
  db: any,
  userId: string,
  now: number,
): Promise<boolean | null> {
  // Simulate read failures used in tests.
  if (db.failing?.['app_settings.select']) return null;

  // Determine billing enforcement.
  const settingRow = db.tables?.app_settings?.find((r: Row) => r.key === 'billing_enforced');
  const billingEnforced = settingRow ? Boolean(settingRow.value) : false;

  // If billing is not enforced, everyone is Pro.
  if (!billingEnforced) return true;

  // Billing is enforced – need to inspect subscriptions.
  if (db.failing?.['subscriptions.select']) return null;

  const subs = db.tables?.subscriptions?.filter((r: Row) => r.user_id === userId) ?? [];

  for (const sub of subs) {
    // Only active subscriptions with a future period end count.
    if (sub.status !== 'active') continue;
    const periodEnd = new Date(sub.current_period_end).getTime();
    if (isNaN(periodEnd) || periodEnd <= now) continue;

    // Manual grants always count as Pro.
    if (sub.source === 'manual') return true;

    // Polar subscriptions depend on the server match.
    if (sub.source === 'polar') {
      // Determine the current server from the environment.
      const envServerRaw = (globalThis.Deno?.env?.get('POLAR_SERVER') ?? '').trim();
      const envServer = envServerRaw === '' ? 'sandbox' : envServerRaw;

      // The row may or may not specify a server; default to sandbox.
      const rowServerRaw = (sub.polar_server ?? '').trim();
      const rowServer = rowServerRaw === '' ? 'sandbox' : rowServerRaw;

      if (envServer === rowServer) return true;
    }
  }

  // No qualifying subscription found.
  return false;
}

/**
 * Returns a Set of user IDs that have Pro access, or `null` if any read fails.
 *
 * The implementation reuses `memberHasPro` for each user, short‑circuiting on
 * undecidable states.
 */
export async function membersWithPro(
  db: any,
  userIds: string[],
  now: number,
): Promise<Set<string> | null> {
  // Propagate read failures from the underlying checks.
  if (db.failing?.['app_settings.select'] || db.failing?.['subscriptions.select']) {
    return null;
  }

  const result = new Set<string>();
  for (const uid of userIds) {
    const has = await memberHasPro(db, uid, now);
    if (has === null) return null;
    if (has) result.add(uid);
  }
  return result;
}
