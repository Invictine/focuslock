import { useCallback, useEffect } from "react";
import { ConvexHttpClient } from "convex/browser";
import { getFunctionName, type FunctionReference, type FunctionArgs, type FunctionReturnType } from "convex/server";
import { useFocusAuth } from "./auth";
import { persistStrictUninstallGuard } from "./strictUninstall";
import { acknowledgeMutation, enqueueMutation, pendingMutations } from "./offlineQueue";
import { createMutationReplayer, notifyMutationRetry, subscribeMutationRetry } from "./mutationReplay";

const replayAccount = createMutationReplayer(pendingMutations, acknowledgeMutation);

export function accountClient(account: string, token: string) {
  const payload = token.split('.')[1];
  const claims = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')));
  if (claims.sub !== account) throw new Error('Account changed; saved changes remain with their original account.');
  const client = new ConvexHttpClient(import.meta.env.VITE_CONVEX_URL);
  client.setAuth(token); // This request stays bound to this account even if the UI signs out.
  return client;
}

export async function flushMutations(account: string, token: string, requestedId?: string) {
  const client = accountClient(account, token);
  return replayAccount(account, item => client.mutation(item.path as any, item.args), requestedId);
}

export function useDurableMutation<F extends FunctionReference<"mutation">>(reference: F) {
  const auth = useFocusAuth();
  const path = getFunctionName(reference);
  return useCallback(async (args: FunctionArgs<F>): Promise<FunctionReturnType<F>> => {
    const account = auth.user?.id;
    if (!account) throw new Error('Sign in before saving shared data.');
    const id = crypto.randomUUID();
    enqueueMutation(account, { id, path, args });
    try {
      const token = await auth.getSyncToken();
      if (!token) throw new Error('Sign in again to sync.');
      const results = await flushMutations(account, token, id);
      const result = results.get(id);
      if (!result) throw new Error('This change is waiting for sync.');
      if (!result.ok) throw result.error;
      if (path === "focus:savePrefs" && (args as any).strictMode === true) {
        // Persist before reporting success. The realtime snapshot adopts the
        // server's session ID so guardian approval can release this lock.
        await persistStrictUninstallGuard(account, args as any);
      }
      return result.value as FunctionReturnType<F>;
    } catch (error) {
      notifyMutationRetry(account);
      const detail = error instanceof Error ? error.message : 'The server did not confirm this change.';
      throw new Error(`${detail} Saved on this device for retry when your account is connected.`);
    }
  }, [auth.user?.id, auth.getSyncToken, path]);
}

export function useMutationReplay() {
  const auth = useFocusAuth();
  useEffect(() => {
    const account = auth.user?.id;
    if (!account) return;
    let active = true;
    let running = false;
    let retryRequested = false;
    let retryTimer: number | undefined;
    let retryDelay = 5_000;
    const scheduleRetry = () => {
      if (!active || retryTimer !== undefined) return;
      retryTimer = window.setTimeout(() => { retryTimer = undefined; void retry(); }, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 5 * 60_000);
    };
    const retry = async () => {
      if (!active || running) return;
      if (retryTimer !== undefined) { window.clearTimeout(retryTimer); retryTimer = undefined; }
      running = true;
      try {
        if (!pendingMutations(account).length) { retryDelay = 5_000; return; }
        const token = await auth.getSyncToken();
        if (!active) return;
        if (!token) { scheduleRetry(); return; }
        const results = await flushMutations(account, token);
        if (!active) return;
        if ([...results.values()].some(result => !result.ok) || pendingMutations(account).length) scheduleRetry();
        else retryDelay = 5_000;
      } catch { scheduleRetry(); }
      finally {
        running = false;
        if (active && retryRequested) { retryRequested = false; void retry(); }
      }
    };
    const requestRetry = () => {
      if (running) { retryRequested = true; return; }
      void retry();
    };
    const onOnline = () => { retryDelay = 5_000; requestRetry(); };
    const unsubscribe = subscribeMutationRetry(account, requestRetry);
    void retry();
    const safetyTimer = window.setInterval(() => { void retry(); }, 4 * 60 * 60_000);
    window.addEventListener('online', onOnline);
    return () => {
      active = false;
      unsubscribe();
      window.clearInterval(safetyTimer);
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
      window.removeEventListener('online', onOnline);
    };
  }, [auth.user?.id, auth.getSyncToken]);
}
