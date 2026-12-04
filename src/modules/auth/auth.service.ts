import type { MembershipRole } from "@prisma/client";
import { getEnv } from "../../config/env.js";
import {
  generateRefreshToken,
  hashRefreshToken,
  signAccessToken
} from "../../services/jwt.js";
import {
  hashPassword,
  runDummyPasswordCheck,
  verifyPassword
} from "../../services/password.js";
import { AppError, notFound, unauthorized } from "../../shared/errors.js";
import type { AuthRepository } from "./auth.repository.js";
import type {
  CreateApiKeyInput,
  LoginInput,
  SignupInput
} from "./auth.schema.js";

export interface AuthSessionResponse {
  user: {
    id: string;
    email: string;
    name: string;
    createdAt: string;
  };
  tenant: {
    id: string;
    name: string;
    role: MembershipRole;
  };
  accessToken: string;
  refreshToken: string;
  expiresInSeconds: number;
}

export class AuthService {
  constructor(private readonly repository: AuthRepository) {}

  async signup(input: SignupInput): Promise<AuthSessionResponse> {
    const env = getEnv();
    const passwordHash = await hashPassword(input.password);
    const refresh = generateRefreshToken();
    const refreshExpiresAt = new Date(
      Date.now() + env.JWT_REFRESH_TTL_DAYS * 24 * 60 * 60 * 1000
    );

    const tenantName = input.tenantName ?? `${input.name}'s Workspace`;
    const created = await this.repository.createUserWithTenant({
      email: input.email,
      name: input.name,
      passwordHash,
      tenantName,
      refreshTokenHash: refresh.tokenHash,
      refreshExpiresAt
    });

    const accessToken = signAccessToken({
      userId: created.user.id,
      tenantId: created.tenant.id,
      role: created.role,
      secret: env.JWT_SECRET,
      ttlSeconds: env.JWT_ACCESS_TTL_SECONDS
    });

    return {
      user: {
        id: created.user.id,
        email: created.user.email,
        name: created.user.name,
        createdAt: created.user.createdAt.toISOString()
      },
      tenant: {
        id: created.tenant.id,
        name: created.tenant.name,
        role: created.role
      },
      accessToken,
      refreshToken: refresh.rawToken,
      expiresInSeconds: env.JWT_ACCESS_TTL_SECONDS
    };
  }

  async login(input: LoginInput): Promise<AuthSessionResponse> {
    const env = getEnv();
    const user = await this.repository.findUserByEmailWithMemberships(
      input.email
    );

    if (!user) {
      await runDummyPasswordCheck(input.password);
      throw unauthorized("Invalid email or password");
    }

    const valid = await verifyPassword(input.password, user.passwordHash);
    if (!valid) {
      throw unauthorized("Invalid email or password");
    }

    const membership = input.tenantId
      ? user.memberships.find((m) => m.tenant.id === input.tenantId)
      : user.memberships[0];

    if (!membership) {
      throw unauthorized("User has no active membership for the requested tenant");
    }

    const refresh = generateRefreshToken();
    const refreshExpiresAt = new Date(
      Date.now() + env.JWT_REFRESH_TTL_DAYS * 24 * 60 * 60 * 1000
    );
    await this.repository.createRefreshToken({
      userId: user.id,
      tokenHash: refresh.tokenHash,
      expiresAt: refreshExpiresAt
    });

    const accessToken = signAccessToken({
      userId: user.id,
      tenantId: membership.tenant.id,
      role: membership.role,
      secret: env.JWT_SECRET,
      ttlSeconds: env.JWT_ACCESS_TTL_SECONDS
    });

    return {
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        createdAt: user.createdAt.toISOString()
      },
      tenant: {
        id: membership.tenant.id,
        name: membership.tenant.name,
        role: membership.role
      },
      accessToken,
      refreshToken: refresh.rawToken,
      expiresInSeconds: env.JWT_ACCESS_TTL_SECONDS
    };
  }

  async refresh(rawRefreshToken: string): Promise<{
    accessToken: string;
    refreshToken: string;
    expiresInSeconds: number;
  }> {
    const env = getEnv();
    const oldTokenHash = hashRefreshToken(rawRefreshToken);
    const nextRefresh = generateRefreshToken();
    const newExpiresAt = new Date(
      Date.now() + env.JWT_REFRESH_TTL_DAYS * 24 * 60 * 60 * 1000
    );

    const outcome = await this.repository.rotateRefreshToken({
      oldTokenHash,
      newTokenHash: nextRefresh.tokenHash,
      newExpiresAt
    });

    if (outcome.kind !== "rotated") {
      throw unauthorized("Invalid, expired, or revoked refresh token");
    }

    const accessToken = signAccessToken({
      userId: outcome.user.id,
      tenantId: outcome.tenant.id,
      role: outcome.role,
      secret: env.JWT_SECRET,
      ttlSeconds: env.JWT_ACCESS_TTL_SECONDS
    });

    return {
      accessToken,
      refreshToken: nextRefresh.rawToken,
      expiresInSeconds: env.JWT_ACCESS_TTL_SECONDS
    };
  }

  async logout(rawRefreshToken: string): Promise<void> {
    await this.repository.revokeRefreshToken(hashRefreshToken(rawRefreshToken));
  }

  async getMe(userId: string, activeTenantId: string) {
    const user = await this.repository.findUserByIdWithMemberships(userId);
    if (!user) {
      throw unauthorized("User not found");
    }

    return {
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        createdAt: user.createdAt.toISOString()
      },
      activeTenantId,
      memberships: user.memberships.map((m) => ({
        tenantId: m.tenant.id,
        tenantName: m.tenant.name,
        role: m.role
      }))
    };
  }

  async createApiKey(
    tenantId: string,
    role: MembershipRole | undefined,
    input: CreateApiKeyInput
  ) {
    this.requireAdminRole(role);
    const { apiKey, rawKey } = await this.repository.createTenantApiKey(
      tenantId,
      input.name
    );
    return {
      id: apiKey.id,
      name: apiKey.name,
      keyPrefix: apiKey.keyPrefix,
      apiKey: rawKey,
      createdAt: apiKey.createdAt.toISOString()
    };
  }

  async listApiKeys(tenantId: string) {
    const keys = await this.repository.listTenantApiKeys(tenantId);
    return keys.map((k) => ({
      id: k.id,
      name: k.name,
      keyPrefix: k.keyPrefix,
      lastUsedAt: k.lastUsedAt ? k.lastUsedAt.toISOString() : null,
      revokedAt: k.revokedAt ? k.revokedAt.toISOString() : null,
      createdAt: k.createdAt.toISOString()
    }));
  }

  async revokeApiKey(
    tenantId: string,
    role: MembershipRole | undefined,
    apiKeyId: string
  ) {
    this.requireAdminRole(role);
    const revoked = await this.repository.revokeTenantApiKey(tenantId, apiKeyId);
    if (!revoked) {
      throw notFound("API key");
    }
    return {
      id: revoked.id,
      revokedAt: (revoked.revokedAt ?? new Date()).toISOString()
    };
  }

  private requireAdminRole(role: MembershipRole | undefined): void {
    if (role !== "OWNER" && role !== "ADMIN") {
      throw new AppError({
        statusCode: 403,
        code: "FORBIDDEN",
        message: "Only OWNER or ADMIN members can manage API keys"
      });
    }
  }
}
