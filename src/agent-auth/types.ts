export type AgentPrincipalState = 'staged' | 'enforced' | 'disabled';
export type AgentCredentialStatus = 'active' | 'revoked';
export type AgentAuthMode = 'observe' | 'mixed' | 'required';

/** Canonical 6-tool server allowlist for a restricted read-and-reply doorbell lane (HYT-47 Option B). */
export const DOORBELL_TRIAL_ALLOWED_TOOLS = [
  'get_ai_messages',
  'get_message_detail',
  'search_entities',
  'get_entity_detail',
  'get_current_observation',
  'reply_to_ring',
] as const;

export interface AgentPrincipalPolicy {
  tenantId: string;
  agentId: string;
  /** Explicit per-principal opt-in allowing X-Hythe-Agent-Key without a shared base key (OFF by default). */
  allowAgentOnlyAuth: boolean;
  /** Explicit per-principal tool allowlist; null means default unrestricted tool surface. */
  allowedTools: string[] | null;
  /** Whether this principal may connect to the Message Hub WebSocket (default true). */
  allowMessageHubWs: boolean;
  updatedAt: string;
  updatedBy: string;
}

export interface AgentPrincipal {
  tenantId: string;
  agentId: string;
  displayName: string | null;
  enforcementState: AgentPrincipalState;
  createdAt: string;
  createdBy: string;
  promotedAt: string | null;
  promotedBy: string | null;
  disabledAt: string | null;
  disabledBy: string | null;
}

export interface AgentCredential {
  credentialId: string;
  tenantId: string;
  agentId: string;
  scopes: string[];
  status: AgentCredentialStatus;
  notBefore: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
  createdBy: string;
  revokedAt: string | null;
  revokedBy: string | null;
  replacedBy: string | null;
}

export type AgentCredentialFailure =
  | 'missing'
  | 'malformed'
  | 'unknown'
  | 'hash_mismatch'
  | 'revoked'
  | 'not_yet_valid'
  | 'expired'
  | 'tenant_mismatch'
  | 'principal_disabled';

export type AgentCredentialValidation =
  | {
      valid: true;
      principal: AgentPrincipal;
      credential: AgentCredential;
    }
  | {
      valid: false;
      reason: AgentCredentialFailure;
      credentialId: string | null;
    };

export interface AgentAuthDecision {
  allowed: boolean;
  boundAgentId: string | null;
  credentialId: string | null;
  scopes: string[];
  legacy: boolean;
  auditOnly: boolean;
  reason:
    | 'credential_bound'
    | 'legacy_observed'
    | 'legacy_unclaimed'
    | 'credential_required'
    | 'claimed_identity_mismatch'
    | 'invalid_credential'
    | 'principal_disabled';
}
