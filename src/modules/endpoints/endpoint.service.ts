import type { CircuitState, Endpoint, EndpointStatus } from "@prisma/client";
import { getEnv } from "../../config/env.js";
import { validateDestinationUrl } from "../../services/destination-validator.js";
import {
  encryptSecret,
  generateEndpointSecret
} from "../../services/signature.js";
import { conflict, notFound } from "../../shared/errors.js";
import type {
  EndpointRepository,
  EndpointWithPrimaryVersion
} from "./endpoint.repository.js";
import type {
  CreateEndpointInput,
  ListEndpointsQuery,
  RotateSecretInput,
  UpdateEndpointInput
} from "./endpoint.schema.js";

export interface PublicEndpointDto {
  id: string;
  url: string;
  description: string | null;
  status: EndpointStatus;
  eventTypes: string[];
  maxAttempts: number;
  timeoutMs: number;
  rateLimitPerSec: number | null;
  autoDisableThreshold: number | null;
  circuitState: CircuitState;
  consecutiveFailures: number;
  circuitOpenUntil: string | null;
  activeSecretVersion: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreatedEndpointDto extends PublicEndpointDto {
  secret: string;
  secretVersion: number;
}

export interface ArchivedEndpointDto {
  id: string;
  status: EndpointStatus;
  cancelledDeliveries: number;
  archivedAt: string;
}

export interface RotatedSecretDto {
  endpointId: string;
  secret: string;
  secretVersion: number;
  previousSecretExpiresAt: string;
}

function toPublicDto(
  endpoint: EndpointWithPrimaryVersion,
  defaultMaxAttempts: number,
  defaultTimeoutMs: number
): PublicEndpointDto {
  return {
    id: endpoint.id,
    url: endpoint.url,
    description: endpoint.description,
    status: endpoint.status,
    eventTypes: endpoint.eventTypes,
    maxAttempts: endpoint.maxAttempts ?? defaultMaxAttempts,
    timeoutMs: endpoint.timeoutMs ?? defaultTimeoutMs,
    rateLimitPerSec: endpoint.rateLimitPerSec,
    autoDisableThreshold: endpoint.autoDisableThreshold,
    circuitState: endpoint.circuitState,
    consecutiveFailures: endpoint.consecutiveFailures,
    circuitOpenUntil: endpoint.circuitOpenUntil
      ? endpoint.circuitOpenUntil.toISOString()
      : null,
    activeSecretVersion: endpoint.activeSecretVersion,
    createdAt: endpoint.createdAt.toISOString(),
    updatedAt: endpoint.updatedAt.toISOString()
  };
}

export class EndpointService {
  constructor(private readonly repository: EndpointRepository) {}

  async registerEndpoint(
    tenantId: string,
    input: CreateEndpointInput
  ): Promise<CreatedEndpointDto> {
    const env = getEnv();
    const validatedUrl = await validateDestinationUrl(input.url, {
      allowPrivateTargets: env.ALLOW_PRIVATE_WEBHOOK_TARGETS
    });

    const plaintextSecret = generateEndpointSecret();
    const encryptedSecret = encryptSecret(plaintextSecret, env.ENCRYPTION_KEY);

    const created = await this.repository.create({
      tenantId,
      url: validatedUrl.toString(),
      description: input.description,
      eventTypes: input.eventTypes,
      maxAttempts: input.maxAttempts,
      timeoutMs: input.timeoutMs,
      rateLimitPerSec: input.rateLimitPerSec,
      autoDisableThreshold: input.autoDisableThreshold,
      encryptedSecret
    });

    const base = toPublicDto(
      created,
      env.DEFAULT_MAX_ATTEMPTS,
      env.DEFAULT_TIMEOUT_MS
    );

    return {
      ...base,
      secret: plaintextSecret,
      secretVersion: created.activeSecretVersion
    };
  }

  async listEndpoints(tenantId: string, query: ListEndpointsQuery) {
    const env = getEnv();
    const result = await this.repository.listForTenant(tenantId, query);

    return {
      data: result.items.map((ep) =>
        toPublicDto(ep, env.DEFAULT_MAX_ATTEMPTS, env.DEFAULT_TIMEOUT_MS)
      ),
      pagination: {
        limit: query.limit,
        hasMore: result.hasMore,
        nextCursor: result.nextCursor
      }
    };
  }

  async getEndpoint(
    tenantId: string,
    endpointId: string
  ): Promise<PublicEndpointDto> {
    const env = getEnv();
    const endpoint = await this.repository.findByIdForTenant(tenantId, endpointId);
    if (!endpoint) {
      throw notFound("Endpoint");
    }
    return toPublicDto(
      endpoint,
      env.DEFAULT_MAX_ATTEMPTS,
      env.DEFAULT_TIMEOUT_MS
    );
  }

  async updateEndpoint(
    tenantId: string,
    endpointId: string,
    input: UpdateEndpointInput
  ): Promise<PublicEndpointDto> {
    const env = getEnv();

    let normalizedUrl: string | undefined;
    if (input.url !== undefined) {
      const validated = await validateDestinationUrl(input.url, {
        allowPrivateTargets: env.ALLOW_PRIVATE_WEBHOOK_TARGETS
      });
      normalizedUrl = validated.toString();
    }

    const existing = await this.repository.findByIdForTenant(tenantId, endpointId);
    if (!existing) {
      throw notFound("Endpoint");
    }
    if (existing.status === "ARCHIVED") {
      throw conflict("Archived endpoints cannot be updated");
    }

    const updated = await this.repository.updateForTenant(tenantId, endpointId, {
      ...(normalizedUrl !== undefined ? { url: normalizedUrl } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.eventTypes !== undefined ? { eventTypes: input.eventTypes } : {}),
      ...(input.maxAttempts !== undefined ? { maxAttempts: input.maxAttempts } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.rateLimitPerSec !== undefined
        ? { rateLimitPerSec: input.rateLimitPerSec }
        : {}),
      ...(input.autoDisableThreshold !== undefined
        ? { autoDisableThreshold: input.autoDisableThreshold }
        : {})
    });

    if (!updated) {
      throw notFound("Endpoint");
    }

    return toPublicDto(
      updated,
      env.DEFAULT_MAX_ATTEMPTS,
      env.DEFAULT_TIMEOUT_MS
    );
  }

  async archiveEndpoint(
    tenantId: string,
    endpointId: string
  ): Promise<ArchivedEndpointDto> {
    const result = await this.repository.archiveForTenant(tenantId, endpointId);
    if (!result) {
      throw notFound("Endpoint");
    }
    const ep: Endpoint = result.endpoint;
    return {
      id: ep.id,
      status: ep.status,
      cancelledDeliveries: result.cancelledDeliveries,
      archivedAt: (ep.archivedAt ?? new Date()).toISOString()
    };
  }

  async rotateSecret(
    tenantId: string,
    endpointId: string,
    input: RotateSecretInput
  ): Promise<RotatedSecretDto> {
    const env = getEnv();
    const gracePeriodHours =
      input.gracePeriodHours ?? env.SECRET_ROTATION_GRACE_HOURS;
    const plaintextSecret = generateEndpointSecret();
    const encryptedSecret = encryptSecret(plaintextSecret, env.ENCRYPTION_KEY);

    const outcome = await this.repository.rotateSecretForTenant(
      tenantId,
      endpointId,
      { encryptedSecret, gracePeriodHours }
    );

    switch (outcome.kind) {
      case "not_found":
        throw notFound("Endpoint");
      case "archived":
        throw conflict("Cannot rotate secret for an archived endpoint");
      case "rotated":
        return {
          endpointId: outcome.endpointId,
          secret: plaintextSecret,
          secretVersion: outcome.secretVersion,
          previousSecretExpiresAt: outcome.previousSecretExpiresAt.toISOString()
        };
    }
  }
}
