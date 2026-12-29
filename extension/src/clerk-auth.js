export function findActiveClientSession(clerk) {
  const client = clerk?.client;
  const sessions = Array.isArray(client?.sessions) ? client.sessions : [];
  const preferredId = client?.lastActiveSessionId;
  if (preferredId) {
    const preferred = sessions.find((session) => session?.id === preferredId && session?.status === 'active');
    if (preferred) return preferred;
  }
  return sessions.find((session) => session?.status === 'active') || null;
}

export async function reloadClerkSession(clerk) {
  if (!clerk?.client?.reload) return clerk;
  await clerk.client.reload();
  // @clerk/clerk-js updateClient() only assigns clerk.session/user when
  // clerk.client was previously empty or clerk.session was already active.
  // After an out-of-band OAuth sign-in it stays null unless activated.
  if (!clerk.session || !clerk.user) {
    const active = findActiveClientSession(clerk);
    if (active && typeof clerk.setActive === 'function') {
      await clerk.setActive({ session: active });
    }
  }
  return clerk;
}
