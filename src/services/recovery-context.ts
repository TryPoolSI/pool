export type RecoveryIdentity = {
  userId: string;
  accessToken?: string;
  refreshToken?: string;
};

let pendingRecovery: RecoveryIdentity | null = null;

export function setPendingRecoveryIdentity(identity: RecoveryIdentity): void {
  pendingRecovery = { ...identity };
}

export function getPendingRecoveryIdentity(): RecoveryIdentity | null {
  return pendingRecovery ? { ...pendingRecovery } : null;
}

export function clearPendingRecoveryIdentity(): void {
  pendingRecovery = null;
}
