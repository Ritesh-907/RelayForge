import {
  Prisma,
  type ApiKey,
  type MembershipRole,
  type PrismaClient,
  type Tenant,
  type User
} from "@prisma/client";
import { generateApiKey } from "../../services/signature.js";
import { conflict } from "../../shared/errors.js";
import { generateId } from "../../shared/ids.js";

export interface UserWithMemberships extends User {
  memberships: Array<{
    id: string;
    role: MembershipRole;
    tenant: Tenant;
  }>;
}

export type RefreshRotationResult =
  | { kind: "invalid" }
  | { kind: "reused"; userId: string }
  | { kind: "expired" }
  | { kind: "no_membership" }
  | {
      kind: "rotated";
      user: User;
      tenant: Tenant;
      role: MembershipRole;
    };

function isUniqueError(err: unknown): boolean {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002"
  );
}

export class AuthRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async createUserWithTenant(params: {
    email: string;
    name: string;
    passwordHash: string;
    tenantName: string;
    refreshTokenHash: string;
    refreshExpiresAt: Date;
  }): Promise<{
    user: User;
    tenant: Tenant;
    role: MembershipRole;
  }> {
    const userId = generateId("usr");
    const tenantId = generateId("ten");
    const membershipId = generateId("mem");
    const refreshId = generateId("rtk");

    try {
      return await this.prisma.$transaction(async (tx) => {
        const user = await tx.user.create({
          data: {
            id: userId,
            email: params.email,
            name: params.name,
            passwordHash: params.passwordHash
          }
        });

        const tenant = await tx.tenant.create({
          data: {
            id: tenantId,
            name: params.tenantName
          }
        });

        const membership = await tx.tenantMembership.create({
          data: {
            id: membershipId,
            userId: user.id,
            tenantId: tenant.id,
            role: "OWNER"
          }
        });

        await tx.refreshToken.create({
          data: {
            id: refreshId,
            userId: user.id,
            tokenHash: params.refreshTokenHash,
            expiresAt: params.refreshExpiresAt
          }
        });

        return { user, tenant, role: membership.role };
      });
    } catch (err) {
      if (isUniqueError(err)) {
        throw conflict("An account with this email already exists");
      }
      throw err;
    }
  }

  async findUserByEmailWithMemberships(
    email: string
  ): Promise<UserWithMemberships | null> {
    return this.prisma.user.findUnique({
      where: { email },
      include: {
        memberships: {
          include: { tenant: true },
          orderBy: { createdAt: "asc" }
        }
      }
    });
  }

  async findUserByIdWithMemberships(
    userId: string
  ): Promise<UserWithMemberships | null> {
    return this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        memberships: {
          include: { tenant: true },
          orderBy: { createdAt: "asc" }
        }
      }
    });
  }

  async createRefreshToken(params: {
    userId: string;
    tokenHash: string;
    expiresAt: Date;
  }): Promise<void> {
    await this.prisma.refreshToken.create({
      data: {
        id: generateId("rtk"),
        userId: params.userId,
        tokenHash: params.tokenHash,
        expiresAt: params.expiresAt
      }
    });
  }

  async rotateRefreshToken(params: {
    oldTokenHash: string;
    newTokenHash: string;
    newExpiresAt: Date;
    now?: Date;
  }): Promise<RefreshRotationResult> {
    const now = params.now ?? new Date();

    return this.prisma.$transaction(async (tx) => {
      const existing = await tx.refreshToken.findUnique({
        where: { tokenHash: params.oldTokenHash },
        include: {
          user: {
            include: {
              memberships: {
                include: { tenant: true },
                orderBy: { createdAt: "asc" }
              }
            }
          }
        }
      });

      if (!existing) {
        return { kind: "invalid" };
      }

      if (existing.revokedAt !== null) {
        // Refresh token reuse detected -> revoke all active tokens for user
        await tx.refreshToken.updateMany({
          where: { userId: existing.userId, revokedAt: null },
          data: { revokedAt: now }
        });
        return { kind: "reused", userId: existing.userId };
      }

      if (existing.expiresAt <= now) {
        await tx.refreshToken.update({
          where: { id: existing.id },
          data: { revokedAt: now }
        });
        return { kind: "expired" };
      }

      const primaryMembership = existing.user.memberships[0];
      if (!primaryMembership) {
        return { kind: "no_membership" };
      }

      // Atomic conditional revoke so concurrent refresh races cannot mint twice
      const revoked = await tx.refreshToken.updateMany({
        where: { id: existing.id, revokedAt: null },
        data: { revokedAt: now }
      });
      if (revoked.count === 0) {
        return { kind: "reused", userId: existing.userId };
      }

      await tx.refreshToken.create({
        data: {
          id: generateId("rtk"),
          userId: existing.userId,
          tokenHash: params.newTokenHash,
          expiresAt: params.newExpiresAt
        }
      });

      return {
        kind: "rotated",
        user: existing.user,
        tenant: primaryMembership.tenant,
        role: primaryMembership.role
      };
    });
  }

  async revokeRefreshToken(tokenHash: string): Promise<void> {
    await this.prisma.refreshToken.updateMany({
      where: { tokenHash, revokedAt: null },
      data: { revokedAt: new Date() }
    });
  }

  async createTenantApiKey(
    tenantId: string,
    name: string
  ): Promise<{ apiKey: ApiKey; rawKey: string }> {
    const { rawKey, keyPrefix, keyHash } = generateApiKey();
    const apiKey = await this.prisma.apiKey.create({
      data: {
        id: generateId("key"),
        tenantId,
        name,
        keyPrefix,
        keyHash
      }
    });
    return { apiKey, rawKey };
  }

  async listTenantApiKeys(tenantId: string): Promise<ApiKey[]> {
    return this.prisma.apiKey.findMany({
      where: { tenantId },
      orderBy: { createdAt: "desc" }
    });
  }

  async revokeTenantApiKey(
    tenantId: string,
    apiKeyId: string
  ): Promise<ApiKey | null> {
    const updated = await this.prisma.apiKey.updateMany({
      where: { id: apiKeyId, tenantId, revokedAt: null },
      data: { revokedAt: new Date() }
    });
    if (updated.count === 0) {
      const existing = await this.prisma.apiKey.findFirst({
        where: { id: apiKeyId, tenantId }
      });
      return existing;
    }
    return this.prisma.apiKey.findFirst({
      where: { id: apiKeyId, tenantId }
    });
  }
}
