import type { AccountLibrary, AccountProgress } from '../../contracts/v1.js';
import { AppError } from '../../lib/errors.js';
import type { Logger } from '../../lib/logger.js';
import type { AuthGateway } from './auth.js';
import { AccountLimitError, type AccountRepository } from './repository.js';

export const unauthenticated = () =>
  new AppError(401, 'UNAUTHENTICATED', 'Please sign in again.');
export const accountsUnavailable = () =>
  new AppError(503, 'ACCOUNTS_UNAVAILABLE', 'Accounts are not available right now. Stories still work.');
const accountLimit = () => new AppError(409, 'ACCOUNT_LIMIT', 'This account has reached its storage limit.');

/** Optional parent accounts: synced progress and bookmarks, and account deletion. */
export class AccountService {
  constructor(
    private readonly repo: AccountRepository,
    private readonly auth: AuthGateway,
    private readonly log: Logger,
  ) {}

  /** The verified user id for an `Authorization` header value, or throws 401. */
  async authenticate(header: string | undefined): Promise<string> {
    const match = /^Bearer ([A-Za-z0-9._~+/=-]{20,4096})$/.exec(header ?? '');
    if (!match) throw unauthenticated();
    let userId: string | null;
    try {
      userId = await this.auth.verify(match[1]!);
    } catch (err) {
      throw new AppError(503, 'ACCOUNTS_UNAVAILABLE', 'Accounts are not available right now. Stories still work.', { cause: err });
    }
    if (!userId) throw unauthenticated();
    return userId;
  }

  async library(userId: string): Promise<AccountLibrary> {
    return this.repo.getLibrary(userId);
  }

  async saveProgress(userId: string, progress: AccountProgress): Promise<{ saved: boolean }> {
    return { saved: await this.limited(() => this.repo.upsertProgress(userId, progress)) };
  }

  async addBookmark(userId: string, storyId: string): Promise<void> {
    await this.limited(() => this.repo.setBookmark(userId, storyId));
  }

  async removeBookmark(userId: string, storyId: string): Promise<void> {
    await this.repo.deleteBookmark(userId, storyId);
  }

  /** Synced rows first, then the auth user, so a retry after a partial failure is safe. */
  async deleteAccount(userId: string): Promise<void> {
    await this.repo.deleteAccountData(userId);
    await this.auth.deleteUser(userId);
    this.log.info('account deleted'); // never the id or email
  }

  private async limited<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof AccountLimitError) throw accountLimit();
      throw err;
    }
  }
}
