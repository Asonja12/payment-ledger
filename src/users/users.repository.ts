import { Injectable } from '@nestjs/common';

import type { SqlExecutor } from '../database/sql-executor';

export type UserRole = 'USER' | 'ADMIN';

export interface UserRecord {
  id: string;
  email: string;
  fullName: string;
  status: 'ACTIVE' | 'SUSPENDED';
  role: UserRole;
  createdAt: Date;
}

interface UserRow {
  id: string;
  email: string;
  full_name: string;
  status: UserRecord['status'];
  role: UserRole;
  created_at: Date;
  password_hash?: string;
}

const USER_COLUMNS = 'id, email, full_name, status, role, created_at';

@Injectable()
export class UsersRepository {
  /**
   * Role is not settable here, and that is the point: it is a column with a
   * safe default, never a field a registration payload can reach. Accepting it
   * as input would be the textbook mass-assignment privilege escalation.
   */
  async create(
    tx: SqlExecutor,
    input: { email: string; passwordHash: string; fullName: string },
  ): Promise<UserRecord> {
    const { rows } = await tx.query<UserRow>(
      `INSERT INTO users (email, password_hash, full_name)
       VALUES ($1, $2, $3)
       RETURNING ${USER_COLUMNS}`,
      [input.email, input.passwordHash, input.fullName],
    );
    return mapUser(rows[0]);
  }

  async findById(tx: SqlExecutor, id: string): Promise<UserRecord | undefined> {
    const { rows } = await tx.query<UserRow>(
      `SELECT ${USER_COLUMNS} FROM users WHERE id = $1`,
      [id],
    );
    return rows[0] ? mapUser(rows[0]) : undefined;
  }

  /** Case-insensitive, matching the `lower(email)` unique index. */
  async findByEmail(
    tx: SqlExecutor,
    email: string,
  ): Promise<(UserRecord & { passwordHash: string }) | undefined> {
    const { rows } = await tx.query<Required<UserRow>>(
      `SELECT ${USER_COLUMNS}, password_hash
         FROM users
        WHERE lower(email) = lower($1)`,
      [email],
    );

    if (!rows[0]) return undefined;
    return { ...mapUser(rows[0]), passwordHash: rows[0].password_hash };
  }

  /**
   * Grants or revokes the admin role.
   *
   * Exposed for a deliberate operator action — the seed script or a migration —
   * rather than over the API. There is no self-service path to becoming an
   * admin, which is the only arrangement worth defending.
   */
  async setRole(
    tx: SqlExecutor,
    userId: string,
    role: UserRole,
  ): Promise<UserRecord | undefined> {
    const { rows } = await tx.query<UserRow>(
      `UPDATE users SET role = $2, updated_at = now()
        WHERE id = $1
       RETURNING ${USER_COLUMNS}`,
      [userId, role],
    );
    return rows[0] ? mapUser(rows[0]) : undefined;
  }
}

function mapUser(row: UserRow): UserRecord {
  return {
    id: row.id,
    email: row.email,
    fullName: row.full_name,
    status: row.status,
    role: row.role,
    createdAt: new Date(row.created_at),
  };
}
