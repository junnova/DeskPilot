import type { ProviderStatus } from '@deskpilot/protocol';

export function canCreateOn(provider: ProviderStatus | undefined, host?: string): boolean {
  if (!provider?.available || !provider.capabilities.createSession) return false;
  if (host === undefined) return provider.capabilities.createLocalSession !== false;
  return !!host && !!provider.sshHosts?.some(
    (h) => h.alias === host && h.connected && h.writable === true,
  );
}

export function getSessionTarget(provider: ProviderStatus | undefined, host: string | undefined, cwd: string) {
  return provider && canCreateOn(provider, host) && cwd.trim()
    ? { provider: provider.id, remoteHost: host, cwd: cwd.trim() }
    : undefined;
}
