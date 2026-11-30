import type { SupabaseClient } from '@supabase/supabase-js';

/** Verifies Supabase access tokens and deletes auth users. Server-only (service role). */
export interface AuthGateway {
  /** The user id for a valid, unexpired access token, or null. Never throws for a bad token. */
  verify(accessToken: string): Promise<string | null>;
  deleteUser(userId: string): Promise<void>;
}

export class AuthGatewayError extends Error {
  override name = 'RepositoryError'; // logged with its message (see SAFE_CAUSES)
}

/**
 * Uses Supabase Auth's own check (`auth.getUser(token)`), which validates signature, expiry
 * and that the user still exists, so a deleted account's tokens stop working immediately.
 */
export class SupabaseAuthGateway implements AuthGateway {
  constructor(private readonly db: SupabaseClient) {}

  async verify(accessToken: string): Promise<string | null> {
    const { data, error } = await this.db.auth.getUser(accessToken);
    if (error || !data.user) return null;
    return data.user.id;
  }

  async deleteUser(userId: string): Promise<void> {
    const { error } = await this.db.auth.admin.deleteUser(userId);
    if (error) throw new AuthGatewayError(`deleteUser failed: ${error.status ?? 'unknown'}`);
  }
}

/** Test gateway: maps fixed tokens to user ids. */
export class MemoryAuthGateway implements AuthGateway {
  readonly deleted: string[] = [];
  constructor(private readonly tokens: Record<string, string> = {}) {}

  verify(accessToken: string): Promise<string | null> {
    const userId = this.tokens[accessToken];
    return Promise.resolve(userId && !this.deleted.includes(userId) ? userId : null);
  }

  deleteUser(userId: string): Promise<void> {
    this.deleted.push(userId);
    return Promise.resolve();
  }
}
